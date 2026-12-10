import { ManagedBatches } from "../jobs/managed-batches.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { isMainModule } from "../../scripts/windows/entrypoint.mjs";
import path from "node:path";
import { ComfyClient } from "../comfyui/client.js";
import { selectBestComfyEndpoint } from "../comfyui/discovery.js";
import { ComfyWsMonitor } from "../comfyui/ws-monitor.js";
import { JobManager } from "../jobs/job-manager.js";
import { logger } from "../shared/logger.js";
import { PluginStore } from "../store/store.js";
import { Broker } from "../scoped/service/broker.js";
import { VERSION } from "../scoped/service/common.js";
import { combinedRegistry } from "./scoped-registry.js";
import { registerComfyTools } from "./tools.js";

export interface ComfyMcpRuntime {
  server: McpServer;
  store: PluginStore;
  client: ComfyClient;
  ws: ComfyWsMonitor;
  jobManager: JobManager;
  start: () => Promise<void>;
  shutdown: () => Promise<void>;
}

export function createComfyMcpRuntime(options: { dataDir?: string } = {}): ComfyMcpRuntime {
  const store = new PluginStore(options.dataDir);
  const settings = store.getSettings();

  const client = new ComfyClient(settings.comfyUrl, settings.allowRemote);
  client.setUploadReceiptsFile(path.join(store.paths.dataDir, "upload-receipts.json"));
  const ws = new ComfyWsMonitor({
    httpUrl: settings.comfyUrl,
    allowRemote: settings.allowRemote,
    maxReconnectDelayMs: settings.wsReconnectMaxDelayMs,
  });
  const jobManager = new JobManager(store, client, ws);

  const server = new McpServer(
    {
      name: "agy-comfyui",
      version: VERSION,
    },
    {
      instructions: "用 comfyui_connect 和 comfyui_list_workflows 选设备及工作流。将实际参数、媒体、输出分支和批次设置传给 comfyui_validate_workflow({includePlan:true})。原生计划通过后，运行时带 expectedPlanRevision、expectedComfyUrl、expectedWorkflowUpdatedAt 和稳定的 idempotencyKey。异步提交后用 comfyui_wait_job 等待原任务。回执不明时用 comfyui_find_submission 查原键。旧数据仅在用户明确提供既有密钥时恢复。",
      capabilities: {
        tools: {},
        resources: {},
        logging: {},
      },
    },
  );

  const endpointEpoch = { value: 0 };
  const broker = new Broker();
  const batches = new ManagedBatches(store, jobManager, client, ws);
  const context = {store,client,ws,jobManager,batches,endpointEpoch};
  const catalog = combinedRegistry(server,broker,context);
  registerComfyTools(catalog.view,context);
  catalog.finalize();

  let stopping = false;
  const start = async () => {
    const transport = new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 16 * 1024 * 1024 });
    await server.connect(transport);
    logger.info("mcp-server", "agy-comfyui MCP server initialized on stdio", {
      dataDir: store.paths.dataDir,
      configuredUrl: settings.comfyUrl,
    });

    if (process.env.AGY_COMFYUI_PREFLIGHT === "1") return;
    // Non-blocking auto-discovery + WS connect on startup
    const epoch = endpointEpoch.value;
    void (async () => {
      if (settings.autoDetect) {
        try {
          const discovered = await selectBestComfyEndpoint({
            preferredUrl: settings.comfyUrl,
            allowRemote: settings.allowRemote,
          });
          // A newer explicit selection supersedes only discovery, not the
          // rest of initialization. In particular batches still need a watcher.
          if (!stopping && epoch === endpointEpoch.value) {
            if (discovered.selected && discovered.selected.url !== settings.comfyUrl)
              store.applyDetectedEndpoint(settings, discovered.selected.url);
            store.syncIfModifiedExternally();
            const current = store.getSettings();
            client.setEndpoint(current.comfyUrl, current.allowRemote);
            ws.setEndpoint(current.comfyUrl, current.allowRemote);
          }
        } catch (err) {
          logger.warn("mcp-server", "Startup endpoint discovery failed; using the current endpoint", {
            error: String(err),
          });
        }
      }
      if (stopping) return;
      ws.start();
      try {
        batches.start();
      } catch (err) {
        logger.warn("mcp-server", "Could not start the batch directory watcher", { error: String(err) });
      }
      await jobManager.reconcileActiveJobs().catch(() => {});
    })().catch(err => logger.warn("mcp-server", "Background initialization failed", { error: String(err) }));
  };

  const shutdown = async () => {
    stopping = true;
    const batchShutdown = batches.stop();
    ws.stop();
    await batchShutdown;
    await broker.close().catch(() => {});
    await server.close().catch(() => {});
  };

  return { server, store, client, ws, jobManager, start, shutdown };
}

if (isMainModule(import.meta)) {
  const runtime = createComfyMcpRuntime();
  let exiting = false;
  const handleExit = () => {
    if (exiting) return;
    exiting = true;
    void runtime.shutdown().finally(() => process.exit(0));
  };
  process.on("SIGINT", handleExit);
  process.on("SIGTERM", handleExit);
  process.stdin.once("end", handleExit);
  process.stdin.once("close", handleExit);
  void runtime.start().catch((err) => {
    logger.error("mcp-server", `Fatal startup error: ${err?.stack || err}`);
    process.exit(1);
  });
}
