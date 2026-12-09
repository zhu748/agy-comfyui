import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { ComfyClient } from "../comfyui/client.js";
import { selectBestComfyEndpoint } from "../comfyui/discovery.js";
import { ComfyWsMonitor } from "../comfyui/ws-monitor.js";
import { atomicWriteJson } from "../config/paths.js";
import { JobManager } from "../jobs/job-manager.js";
import { logger } from "../shared/logger.js";
import type { ComfyJob, PluginSettings } from "../shared/types.js";
import { PluginStore } from "../store/store.js";

const execFileAsync = promisify(execFile);

export interface SidecarRuntimeOptions {
  dataDir?: string;
  agentApiBin?: string;
  reconcileIntervalMs?: number;
}

export class ComfySidecarDaemon {
  readonly store: PluginStore;
  readonly client: ComfyClient;
  readonly ws: ComfyWsMonitor;
  readonly jobManager: JobManager;
  private readonly agentApiBin: string;
  private readonly reconcileIntervalMs: number;
  private pollTimer: NodeJS.Timeout | null = null;
  private notifiedJobIds = new Set<string>();
  private stopped = false;

  constructor(options: SidecarRuntimeOptions = {}) {
    this.store = new PluginStore(options.dataDir);
    const settings = this.store.getSettings();
    this.client = new ComfyClient(settings.comfyUrl, settings.allowRemote);
    this.ws = new ComfyWsMonitor({
      httpUrl: settings.comfyUrl,
      allowRemote: settings.allowRemote,
      maxReconnectDelayMs: settings.wsReconnectMaxDelayMs,
    });
    this.jobManager = new JobManager(this.store, this.client, this.ws);
    this.agentApiBin =
      options.agentApiBin || process.env.AGY_COMFYUI_AGENTAPI_BIN || "agentapi";
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? 5000;

    this.jobManager.on("job_completed", (job: ComfyJob) => {
      void this.handleTerminalJob(job);
    });
    this.jobManager.on("job_failed", (job: ComfyJob) => {
      void this.handleTerminalJob(job);
    });
  }

  async start(): Promise<void> {
    this.stopped = false;
    const settings = this.store.getSettings();
    if (settings.autoDetect) {
      const discovered = await selectBestComfyEndpoint({
        preferredUrl: settings.comfyUrl,
        allowRemote: settings.allowRemote,
      });
      if (discovered.selected) {
        this.client.setEndpoint(discovered.selected.url, settings.allowRemote);
        this.ws.setEndpoint(discovered.selected.url, settings.allowRemote);
      }
    }

    this.ws.start();
    await this.jobManager.reconcileActiveJobs().catch(() => {});
    this.writeHeartbeat();

    // Lightweight periodic store sync + state heartbeat (NOT ComfyUI 90s polling!)
    this.pollTimer = setInterval(() => {
      if (this.stopped) return;
      const changed = this.store.syncIfModifiedExternally();
      if (changed) {
        const nextSettings = this.store.getSettings();
        try {
          this.client.setEndpoint(nextSettings.comfyUrl, nextSettings.allowRemote);
          this.ws.setEndpoint(nextSettings.comfyUrl, nextSettings.allowRemote);
        } catch {
          // ignore invalid transitional settings
        }
        void this.jobManager.reconcileActiveJobs().catch(() => {});
      }
      this.writeHeartbeat();
    }, this.reconcileIntervalMs);

    logger.info("sidecar", "agy-comfyui background Sidecar started", {
      dataDir: this.store.paths.dataDir,
      url: this.client.getBaseUrl(),
      notifyMode: settings.notifyMode,
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.ws.stop();
    this.writeHeartbeat(false);
    logger.info("sidecar", "agy-comfyui Sidecar stopped gracefully");
  }

  async handleTerminalJob(job: ComfyJob): Promise<{ dispatched: boolean; method?: string; reason?: string }> {
    if (this.notifiedJobIds.has(job.id) || job.notifiedAgent) {
      return { dispatched: false, reason: "already_notified" };
    }
    this.notifiedJobIds.add(job.id);

    const settings: PluginSettings = this.store.getSettings();
    const outputsText = job.outputs
      .map((o) => `- ${o.filename}${o.localPath ? ` (${o.localPath})` : ""}`)
      .join("\n");

    const promptText =
      job.status === "completed"
        ? `[agy-comfyui 完成通知] 任务 ${job.id} (${job.workflowName}) 已生成完成，耗时 ${((job.durationMs || 0) / 1000).toFixed(1)} 秒。\n输出文件:\n${outputsText || "(无输出文件)"}\n请向用户展示并继续后续处理。`
        : `[agy-comfyui 异常通知] 任务 ${job.id} (${job.workflowName}) 执行失败: ${job.error?.message || "未知错误"}。请排查或提示用户。`;

    if (settings.notifyMode === "none") {
      // Strictly never start or inject AI conversations unless user explicitly opts in
      return { dispatched: false, reason: "notify_mode_none" };
    }

    if (settings.notifyMode === "sidecar_send_message") {
      if (!job.conversationId) {
        return { dispatched: false, reason: "missing_conversation_id" };
      }
      try {
        await execFileAsync(this.agentApiBin, ["send-message", job.conversationId, promptText], {
          timeout: 15000,
        });
        job.notifiedAgent = true;
        this.store.saveJob(job);
        this.store.consumeWakeup(job.id);
        return { dispatched: true, method: "send-message" };
      } catch (err: any) {
        logger.warn("sidecar", `agentapi send-message failed: ${err?.message || err}`);
        return { dispatched: false, reason: err?.message || "agentapi_error" };
      }
    }

    if (settings.notifyMode === "sidecar_new_conversation") {
      try {
        await execFileAsync(this.agentApiBin, ["new-conversation", promptText], {
          timeout: 15000,
        });
        job.notifiedAgent = true;
        this.store.saveJob(job);
        this.store.consumeWakeup(job.id);
        return { dispatched: true, method: "new-conversation" };
      } catch (err: any) {
        logger.warn("sidecar", `agentapi new-conversation failed: ${err?.message || err}`);
        return { dispatched: false, reason: err?.message || "agentapi_error" };
      }
    }

    return { dispatched: false, reason: "unsupported_notify_mode" };
  }

  private writeHeartbeat(running = true): void {
    try {
      const target = this.store.paths.sidecarStateFile;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      atomicWriteJson(target, {
        running,
        pid: process.pid,
        updatedAt: new Date().toISOString(),
        ws: this.ws.getStatus(),
      });
    } catch {
      // best effort
    }
  }
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const daemon = new ComfySidecarDaemon();
  const handleExit = () => {
    daemon.stop();
    process.exit(0);
  };
  process.on("SIGINT", handleExit);
  process.on("SIGTERM", handleExit);
  void daemon.start().catch((err) => {
    logger.error("sidecar", `Sidecar failed to start: ${err?.stack || err}`);
    process.exit(1);
  });
}
