import { ManagedBatches } from "../jobs/managed-batches.js";
import { issueNativeReceipt } from "../merged/receipts.js";
import { runScopedWatcher } from "../scoped/service/watcher.js";
import { captureNativeNoticePlan } from "../scoped/service/classic-route.js";
import { defaultAgentApi, invokeAgentApi } from "../scoped/service/agent-api.js";
import fs from "node:fs";
import path from "node:path";
import { isMainModule } from "../../scripts/windows/entrypoint.mjs";
import { ComfyClient } from "../comfyui/client.js";
import { selectBestComfyEndpoint } from "../comfyui/discovery.js";
import { ComfyWsMonitor } from "../comfyui/ws-monitor.js";
import { atomicWriteJson } from "../config/paths.js";
import { JobManager } from "../jobs/job-manager.js";
import { logger } from "../shared/logger.js";
import type { ComfyJob, PluginSettings } from "../shared/types.js";
import { PluginStore } from "../store/store.js";

export interface SidecarRuntimeOptions {
  dataDir?: string;
  agentApiBin?: string;
  reconcileIntervalMs?: number;
  staleRecoveryMs?: number;
}

export class ComfySidecarDaemon {
  readonly store: PluginStore;
  readonly client: ComfyClient;
  readonly ws: ComfyWsMonitor;
  readonly jobManager: JobManager;
  private batches: ManagedBatches;
  private readonly agentApiBin: string;
  private readonly reconcileIntervalMs: number;
  private readonly staleRecoveryMs: number;
  private pollTimer: NodeJS.Timeout | null = null;
  private lastRecovery = 0;
  private noticeCursor = 0;
  private observed = new Map<string, { hash: string; at: number }>();
  private recovering = false;
  private stopped = false;
  private readonly noticeDeliveries = new Set<Promise<unknown>>();
  private stopSignal = new AbortController();
  private watcher?: fs.FSWatcher;
  private wakeTimer?: NodeJS.Timeout;
  private started = false;
  private storeChanged = false;
  private appliedEndpoint = "";

  constructor(options: SidecarRuntimeOptions = {}) {
    this.store = new PluginStore(options.dataDir);
    const settings = this.store.getSettings();
    this.client = new ComfyClient(settings.comfyUrl, settings.allowRemote);
    this.client.setUploadReceiptsFile(path.join(this.store.paths.dataDir, "upload-receipts.json"));
    this.appliedEndpoint=JSON.stringify([settings.comfyUrl,settings.allowRemote]);
    this.ws = new ComfyWsMonitor({
      httpUrl: settings.comfyUrl,
      allowRemote: settings.allowRemote,
      maxReconnectDelayMs: settings.wsReconnectMaxDelayMs,
    });
    this.jobManager = new JobManager(this.store, this.client, this.ws);
    this.batches = new ManagedBatches(this.store, this.jobManager, this.client, this.ws);
    this.agentApiBin = options.agentApiBin || process.env.AGY_COMFYUI_AGENTAPI_BIN || defaultAgentApi;
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? 5000;
    this.staleRecoveryMs = options.staleRecoveryMs ?? 15_000;

    this.jobManager.on("job_completed", (job: ComfyJob) => {
      void this.handleTerminalJob(job).catch(() =>
        logger.warn("sidecar", "Could not record notification; no untracked delivery attempted."),
      );
    });
    for (const event of ["job_failed", "job_canceled"])
      this.jobManager.on(event, (job: ComfyJob) => {
        void this.handleTerminalJob(job).catch(() =>
          logger.warn("sidecar", "Could not record terminal delivery."),
        );
      });
  }
  private syncStore() {
    if (this.store.syncIfModifiedExternally()) this.storeChanged = true;
    // A shared JobManager or batch tick can already have loaded the same
    // snapshot. The socket still needs the latest settings in that case.
    this.applyCurrentEndpoint();
  }
  private applyCurrentEndpoint() {
    const cfg=this.store.getSettings(),key=JSON.stringify([cfg.comfyUrl,cfg.allowRemote]);
    if(key===this.appliedEndpoint) return;
    try {
      this.client.setEndpoint(cfg.comfyUrl, cfg.allowRemote);
      this.ws.setEndpoint(cfg.comfyUrl, cfg.allowRemote);
      this.appliedEndpoint=key;
      this.observed.clear();
      this.storeChanged = true;
    } catch {
      /* Invalid setting; preserve existing socket. */
    }
  }
  private deliverPending() {
    const { notifyMode } = this.store.getSettings();
    if (this.stopped || notifyMode === "none") return;
    const epoch = this.store.getNotificationEpoch();
    // The shared wakeup list also feeds passive host hooks. Old hook-only
    // records and revoked plans must not use up this active dispatch budget.
    // Leave those records intact for their original readers.
    const eligible: ComfyJob[] = [];
    for (const w of this.store.listPendingWakeups()) {
      const job = this.store.getJob(w.jobId);
      if (job?.noticePlan?.mode === notifyMode && job.noticePlan.epoch === epoch &&
          !job.notifiedAgent && ["completed", "failed", "canceled"].includes(job.status))
        eligible.push(job);
    }
    const count = Math.min(eligible.length, 32);
    for (let i = 0; i < count; i++)
      // The live route, epoch and claim still get checked at handoff.
      void this.handleTerminalJob(eligible[(this.noticeCursor + i) % eligible.length]).catch(() => {});
    this.noticeCursor = eligible.length ? (this.noticeCursor + count) % eligible.length : 0;
  }
  private watchStore() {
    // The prompt's WS events go to the submitting MCP clientId. Event-trigger on its atomic
    // terminal-store rename instead of waiting for the periodic reconciliation timer.
    const changed = (_: string, name: string | Buffer | null) => {
      if (
        this.stopped ||
        (name != null && String(name) !== path.basename(this.store.paths.storeFile))
      )
        return;
      // Record the event even if another consumer already refreshed the store.
      this.storeChanged = true;
      if (this.wakeTimer) return;
      this.wakeTimer = setTimeout(() => {
        this.wakeTimer = undefined;
        if (this.stopped) return;
        try {
          this.syncStore();
          this.jobManager.resumePendingAcknowledgements();
          this.deliverPending();
        } catch {
          /* the maintenance tick retries */
        }
      }, 30);
    };
    try {
      const w = fs.watch(this.store.paths.dataDir, changed);
      this.watcher = w;
      w.on("error", () => {
        w.close();
        if (this.watcher === w) this.watcher = undefined;
      });
    } catch {
      /* filesystems without notifications retain the bounded maintenance fallback */
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    if (this.stopSignal.signal.aborted) {
      this.stopSignal = new AbortController();
      // stop() permanently fences the old batch dispatcher (including any
      // in-flight preflight). Reopening the daemon needs a fresh dispatcher.
      this.batches = new ManagedBatches(this.store, this.jobManager, this.client, this.ws);
      this.observed.clear();
      this.lastRecovery = 0;
      this.recovering = false;
    }
    const run = this.stopSignal;
    // Construction and start can straddle a peer's settings change. Load its
    // choice before probing; keep the actual socket down until after discovery.
    this.store.syncIfModifiedExternally();
    const settings = this.store.getSettings();
    if (settings.autoDetect) {
      const discovered = await selectBestComfyEndpoint({
        preferredUrl: settings.comfyUrl,
        allowRemote: settings.allowRemote,
        signal: run.signal,
      });
      if (run.signal.aborted) return;
      if (discovered.selected && discovered.selected.url !== settings.comfyUrl)
        this.store.applyDetectedEndpoint(settings, discovered.selected.url);
    }

    if (run.signal.aborted) return;
    this.store.syncIfModifiedExternally();
    this.applyCurrentEndpoint();
    this.ws.start();
    this.batches.start();
    this.watchStore();
    // Recovery can be slow while an old device is unavailable. A blocked
    // history request must not delay the heartbeat or foreign-job observer.
    void this.jobManager.reconcileActiveJobs({ includeUnresolved: true }).catch(() => {});
    if (run.signal.aborted) return;
    this.syncStore();
    this.deliverPending();
    this.writeHeartbeat();

    // Lightweight periodic store sync + state heartbeat (NOT ComfyUI 90s polling!)
    let firstPass = true;
    this.pollTimer = setInterval(() => {
      if (this.stopped) return;
      this.syncStore();
      const changed = this.storeChanged;
      this.storeChanged = false;
      if (changed || firstPass) this.jobManager.resumePendingAcknowledgements();
      // A submitting stdio client may have exited. Our own managed batch can
      // also stall when a terminal frame is lost, even on a connected socket.
      // Keep the read-only fallback limited to stale active work; no idle polling.
      const now = Date.now();
      let needsRecovery = false;
      const activeIds = new Set<string>();
      const jobs = changed || firstPass || this.observed.size ? this.store.listJobs() : [];
      firstPass = false;
      const endpoint = this.client.getBaseUrl();
      const ownClient = this.ws.getClientId();
      for (const j of jobs) {
        if ((j.status !== "running" && j.status !== "queued") ||
            (j.comfyUrl && j.comfyUrl !== endpoint) ||
            (j.clientId === ownClient && !j.managedBatchId)) continue;
        activeIds.add(j.id);
        const hash = JSON.stringify([j.status, j.progress, j.preview?.updatedAt]),
          old = this.observed.get(j.id);
        if (!old || old.hash !== hash) this.observed.set(j.id, { hash, at: now });
        else if (now - old.at > this.staleRecoveryMs) needsRecovery = true;
      }
      for (const id of this.observed.keys()) if (!activeIds.has(id)) this.observed.delete(id);
      if (!this.recovering && now - this.lastRecovery > this.staleRecoveryMs && needsRecovery) {
        this.recovering = true;
        this.lastRecovery = now;
        void this.jobManager
          .reconcileActiveJobs()
          .catch(() => {})
          .finally(() => {
            if (this.stopSignal === run) this.recovering = false;
          });
      }
      this.deliverPending();
      this.writeHeartbeat();
    }, this.reconcileIntervalMs);

    logger.info("sidecar", "agy-comfyui background Sidecar started", {
      dataDir: this.store.paths.dataDir,
      url: this.client.getBaseUrl(),
      notifyMode: this.store.getSettings().notifyMode,
    });
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    this.watcher?.close();
    this.watcher = undefined;
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = undefined;
    this.stopSignal.abort();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    const batchShutdown = this.batches.stop();
    this.ws.stop();
    this.writeHeartbeat(false);
    return Promise.all([batchShutdown, Promise.allSettled(this.noticeDeliveries)]).then(() => {
      logger.info("sidecar", "agy-comfyui Sidecar stopped gracefully");
    });
  }

  async handleTerminalJob(job: ComfyJob): Promise<{ dispatched: boolean; method?: string; reason?: string }> {
    const delivery = this.dispatchTerminalJob(job);
    this.noticeDeliveries.add(delivery);
    try {
      return await delivery;
    } finally {
      this.noticeDeliveries.delete(delivery);
    }
  }

  private async dispatchTerminalJob(
    job: ComfyJob,
  ): Promise<{ dispatched: boolean; method?: string; reason?: string }> {
    const signal = this.stopSignal.signal;
    this.syncStore();
    if (job.notifiedAgent || this.store.getJob(job.id)?.notifiedAgent) {
      return { dispatched: false, reason: "already_notified" };
    }
    const settings: PluginSettings = this.store.getSettings();
    // No prompt text, arbitrary workflow names, filenames, paths or errors in host messages.
    if (
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(job.id) ||
      !["completed", "failed", "canceled"].includes(job.status)
    )
      return { dispatched: false, reason: "invalid_job" };

    if (settings.notifyMode === "none") {
      // Strictly never start or inject AI conversations unless user explicitly opts in
      return { dispatched: false, reason: "notify_mode_none" };
    }

    const plan = job.noticePlan;
    // Old records and jobs submitted while OFF have no grant; never infer one on completion.
    if (!plan) return { dispatched: false, reason: "not_armed_at_submission" };
    const allowed = async () => {
      this.syncStore();
      const cfg = this.store.getSettings();
      if (
        signal.aborted ||
        cfg.notifyMode !== plan.mode ||
        this.store.getNotificationEpoch() !== plan.epoch
      )
        return false;
      const current = await captureNativeNoticePlan(
        plan.mode,
        plan.epoch,
        job.conversationId,
        job.createdAt,
        job.studioScope,
      );
      return current?.bindingTag === plan.bindingTag;
    };
    if (!(await allowed())) return { dispatched: false, reason: "local_route_required" };
    if (!this.store.claimAgentNotice(job.id, plan))
      return { dispatched: false, reason: "already_notified" };
    const record = (
      status: "accepted" | "unknown" | "not_sent",
      reason?: NonNullable<ComfyJob["notificationDelivery"]>["reason"],
    ) => {
      this.store.recordAgentDelivery(job.id, {
        status,
        at: new Date().toISOString(),
        ...(reason ? { reason } : {}),
      });
    };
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
      if (settings.notifyMode === "sidecar_new_conversation") {
        record("not_sent", "no_authorized_receipt");
        return { dispatched: false, reason: "no_authorized_receipt" };
      }
    }
    if (!(await allowed())) {
      record("not_sent", "revoked_or_stopped");
      return { dispatched: false, reason: "revoked_or_stopped" };
    }
    const method = plan.mode === "sidecar_send_message" ? "send-message" : "new-conversation";
    const args =
      method === "send-message" ? [method, job.conversationId!, promptText] : [method, promptText];
    const outcome = await invokeAgentApi(this.agentApiBin, args, signal, 15000);
    if (outcome !== "accepted") {
      const missing = outcome === "agentapi-missing";
      const reason = missing ? "agentapi_missing" : "agentapi_exit_or_timeout";
      record(missing ? "not_sent" : "unknown", reason);
      logger.warn("sidecar", "AgentAPI did not confirm delivery (not automatically retried).");
      return { dispatched: false, reason };
    }
    record("accepted");
    this.store.consumeWakeup(job.id);
    return { dispatched: true, method };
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

if (isMainModule(import.meta)) {
  const daemon = new ComfySidecarDaemon();
  const exit = new AbortController();
  let stopped: Promise<void> | undefined;
  const handleExit = () => {
    stopped ??= daemon.stop();
    exit.abort();
    return stopped;
  };
  process.once("SIGINT", handleExit);
  process.once("SIGTERM", handleExit);
  // Both monitors run within this one host-owned process. No detached process or OS service.
  void Promise.all([daemon.start(), runScopedWatcher(exit.signal)])
    .then(async () => {
      if (!exit.signal.aborted) return;
      await stopped;
      process.exit(0);
    })
    .catch(async (err) => {
      logger.error("sidecar", `Combined watcher failed: ${err?.name || "error"}`);
      await handleExit();
      process.exit(1);
    });
}
