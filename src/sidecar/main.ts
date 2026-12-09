import { issueNativeReceipt } from "../merged/receipts.js";
import { runScopedWatcher } from "../scoped/service/watcher.js";
import { permittedShared } from "../scoped/service/classic-route.js";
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
  private lastRecovery = 0;
  private noticeCursor = 0;
  private observed = new Map<string, { hash: string; at: number }>();
  private recovering = false;
  private stopped = false;
  private readonly stopSignal = new AbortController();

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
    this.agentApiBin = options.agentApiBin || process.env.AGY_COMFYUI_AGENTAPI_BIN || "agentapi";
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? 5000;

    this.jobManager.on("job_completed", (job: ComfyJob) => {
      void this.handleTerminalJob(job).catch(() =>
        logger.warn("sidecar", "Could not record notification; no untracked delivery attempted."),
      );
    });
    this.jobManager.on("job_failed", (job: ComfyJob) => {
      void this.handleTerminalJob(job).catch(() =>
        logger.warn("sidecar", "Could not record notification; no untracked delivery attempted."),
      );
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
    let firstPass = true;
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
      }
      // A submitting stdio client may have exited; its WS clientId then receives no events.
      // Reconcile only stale, active foreign work, never poll ComfyUI while idle/healthy.
      const now = Date.now();
      let needsRecovery = false;
      const activeIds = new Set<string>();
      const jobs = changed || firstPass || this.observed.size ? this.store.listJobs() : [];
      firstPass = false;
      for (const j of jobs) {
        if (j.status !== "running" && j.status !== "queued") continue;
        activeIds.add(j.id);
        if (j.clientId === this.ws.getClientId()) continue;
        const hash = JSON.stringify([j.status, j.progress, j.preview?.updatedAt]),
          old = this.observed.get(j.id);
        if (!old || old.hash !== hash) this.observed.set(j.id, { hash, at: now });
        else if (now - old.at > 15_000) needsRecovery = true;
      }
      for (const id of this.observed.keys()) if (!activeIds.has(id)) this.observed.delete(id);
      if (!this.recovering && now - this.lastRecovery > 15_000 && needsRecovery) {
        this.recovering = true;
        this.lastRecovery = now;
        void this.jobManager
          .reconcileActiveJobs()
          .catch(() => {})
          .finally(() => {
            this.recovering = false;
          });
      }
      // The submitting MCP can persist a terminal event before the observer sees it.
      const pending = this.store.getSettings().notifyMode === "none" ? [] : this.store.listPendingWakeups();
      for (let i = 0; i < Math.min(pending.length, 32); i++) {
        const w = pending[(this.noticeCursor + i) % pending.length];
        const job = this.store.getJob(w.jobId);
        if (job && (job.status === "completed" || job.status === "failed") && !job.notifiedAgent)
          void this.handleTerminalJob(job).catch(() => {});
      }
      this.noticeCursor = pending.length ? (this.noticeCursor + 32) % pending.length : 0;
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
    this.stopSignal.abort();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.ws.stop();
    this.writeHeartbeat(false);
    logger.info("sidecar", "agy-comfyui Sidecar stopped gracefully");
  }

  async handleTerminalJob(
    job: ComfyJob,
  ): Promise<{ dispatched: boolean; method?: string; reason?: string }> {
    if (job.notifiedAgent || this.store.getJob(job.id)?.notifiedAgent) {
      return { dispatched: false, reason: "already_notified" };
    }
    const settings: PluginSettings = this.store.getSettings();
    // No prompt text, arbitrary workflow names, filenames, paths or errors in host messages.
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(job.id) || !["completed", "failed"].includes(job.status))
      return { dispatched: false, reason: "invalid_job" };

    if (settings.notifyMode === "none") {
      // Strictly never start or inject AI conversations unless user explicitly opts in
      return { dispatched: false, reason: "notify_mode_none" };
    }

    if (!(await permittedShared(settings.notifyMode, job.conversationId, job.createdAt))) {
      return { dispatched: false, reason: "local_route_required" };
    }
    if (settings.notifyMode === "sidecar_new_conversation" && !job.studioScope)
      return { dispatched: false, reason: "no_trusted_job_scope" };
    // Durably consume BEFORE dispatch: a crash after agentapi accepts must not send twice.
    if (!this.store.claimAgentNotice(job.id)) return { dispatched: false, reason: "already_notified" };
    // Receipt grants read-only access to this one terminal record, never a session, path or prompt.
    let promptText = `[ComfyUI Studio] 任务 ${job.id} 状态：${job.status}。请勿重复生成。`;
    try {
      const attestation = await issueNativeReceipt(this.store, job.id, {
        contextId: job.studioScope,
        conversationId: settings.notifyMode === "sidecar_send_message" ? job.conversationId : undefined,
      });
      promptText += ` 请用 comfyui_read_completion 读取此任务，只读回执：${attestation.receipt}。`;
    } catch {
      // A project hand-off without verified single-job scope must not disclose even a job ID.
      if (settings.notifyMode === "sidecar_new_conversation")
        return { dispatched: false, reason: "no_authorized_receipt" };
    }
    if (
      !(await permittedShared(settings.notifyMode, job.conversationId, job.createdAt)) ||
      this.stopSignal.signal.aborted
    )
      return { dispatched: false, reason: "revoked_or_stopped" };
    if (settings.notifyMode === "sidecar_send_message") {
      if (!job.conversationId) {
        return { dispatched: false, reason: "missing_conversation_id" };
      }
      try {
        await execFileAsync(this.agentApiBin, ["send-message", job.conversationId, promptText], {
          timeout: 15000,
          signal: this.stopSignal.signal,
          windowsHide: true,
        });

        this.store.consumeWakeup(job.id);
        return { dispatched: true, method: "send-message" };
      } catch (err: any) {
        logger.warn("sidecar", "agentapi send-message did not confirm delivery");
        return { dispatched: false, reason: "agentapi_failure_or_unknown" };
      }
    }

    if (settings.notifyMode === "sidecar_new_conversation") {
      try {
        await execFileAsync(this.agentApiBin, ["new-conversation", promptText], {
          timeout: 15000,
          signal: this.stopSignal.signal,
          windowsHide: true,
        });

        this.store.consumeWakeup(job.id);
        return { dispatched: true, method: "new-conversation" };
      } catch (err: any) {
        logger.warn("sidecar", "agentapi new-conversation did not confirm delivery");
        return { dispatched: false, reason: "agentapi_failure_or_unknown" };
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

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const daemon = new ComfySidecarDaemon();
  const exit = new AbortController();
  const handleExit = () => {
    exit.abort();
    daemon.stop();
  };
  process.once("SIGINT", handleExit);
  process.once("SIGTERM", handleExit);
  // Both monitors run within this one host-owned process. No detached process or OS service.
  void Promise.all([daemon.start(), runScopedWatcher(exit.signal)])
    .then(() => {
      if (exit.signal.aborted) process.exit(0);
    })
    .catch((err) => {
      logger.error("sidecar", `Combined watcher failed: ${err?.name || "error"}`);
      handleExit();
      process.exit(1);
    });
}
