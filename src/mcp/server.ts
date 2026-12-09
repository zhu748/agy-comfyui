import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { pathToFileURL } from "node:url";
import { ComfyClient } from "../comfyui/client.js";
import { selectBestComfyEndpoint } from "../comfyui/discovery.js";
import { ComfyWsMonitor } from "../comfyui/ws-monitor.js";
import { JobManager } from "../jobs/job-manager.js";
import { logger } from "../shared/logger.js";
import { PluginStore } from "../store/store.js";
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
  const ws = new ComfyWsMonitor({
    httpUrl: settings.comfyUrl,
    allowRemote: settings.allowRemote,
    maxReconnectDelayMs: settings.wsReconnectMaxDelayMs,
  });
  const jobManager = new JobManager(store, client, ws);

  const server = new McpServer(
    {
      name: "agy-comfyui",
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        logging: {},
      },
    },
  );

  registerComfyTools(server, { store, client, ws, jobManager });

  const start = async () => {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    logger.info("mcp-server", "agy-comfyui MCP server initialized on stdio", {
      dataDir: store.paths.dataDir,
      configuredUrl: settings.comfyUrl,
    });

    // Non-blocking auto-discovery + WS connect on startup
    void (async () => {
      if (settings.autoDetect) {
        const discovered = await selectBestComfyEndpoint({
          preferredUrl: settings.comfyUrl,
          allowRemote: settings.allowRemote,
        });
        if (discovered.selected) {
          client.setEndpoint(discovered.selected.url, settings.allowRemote);
          ws.setEndpoint(discovered.selected.url, settings.allowRemote);
          if (discovered.selected.url !== settings.comfyUrl) {
            store.updateSettings({ comfyUrl: discovered.selected.url });
          }
        }
      }
      ws.start();
      await jobManager.reconcileActiveJobs().catch(() => {});
    })();
  };

  const shutdown = async () => {
    ws.stop();
    await server.close().catch(() => {});
  };

  return { server, store, client, ws, jobManager, start, shutdown };
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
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
