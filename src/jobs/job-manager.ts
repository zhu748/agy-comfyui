import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { ComfyClient } from "../comfyui/client.js";
import type { ComfyWsMonitor } from "../comfyui/ws-monitor.js";
import { getExtensionForMime, guessMediaKind, guessMimeType } from "../config/paths.js";
import { logger } from "../shared/logger.js";
import type {
  AssetRecord,
  ComfyJob,
  ComfyMediaRef,
  JobOutputMedia,
  RunMode,
} from "../shared/types.js";
import type { PluginStore } from "../store/store.js";

const MAX_STEP_PREVIEW_BYTES = 1024 * 1024;

export interface SubmitJobOptions {
  prompt: Record<string, any>;
  workflowId?: string;
  workflowName: string;
  mode: RunMode;
  conversationId?: string;
  paramsUsed?: Record<string, unknown>;
  requeuedFromJobId?: string;
}

export interface WaitJobOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (job: ComfyJob) => void;
}

export class JobManager extends EventEmitter {
  private waiters = new Map<string, Set<(job: ComfyJob) => void>>();
  private activeReconcilePromise: Promise<void> | null = null;
  private boundHandlers = false;
  private externalExecution: import("../shared/types.js").ExternalExecutionSnapshot | null = null;

  constructor(
    private readonly store: PluginStore,
    private readonly client: ComfyClient,
    private readonly ws: ComfyWsMonitor,
  ) {
    super();
    this.bindWsEvents();
  }

  getExternalExecution(): import("../shared/types.js").ExternalExecutionSnapshot | null {
    return this.externalExecution ? { ...this.externalExecution } : null;
  }

  async clearPendingQueue(): Promise<{ clearedQueuedJobs: number }> {
    await this.client.clearPendingQueue();
    let count = 0;
    for (const job of this.store.listJobs({ status: "queued" })) {
      this.finalizeCanceled(job, "已清空等待队列");
      count += 1;
    }
    return { clearedQueuedJobs: count };
  }

  async interruptActive(): Promise<{ interruptedJobId?: string; interruptedExternalPromptId?: string }> {
    const runningJob = this.store.listJobs({ status: "running" })[0];
    if (runningJob) {
      await this.client.interruptActive(runningJob.promptId);
      this.finalizeCanceled(runningJob, "已中断当前执行任务");
      return { interruptedJobId: runningJob.id };
    }
    const extId = this.externalExecution?.promptId;
    await this.client.interruptActive(extId);
    this.externalExecution = null;
    return { ...(extId ? { interruptedExternalPromptId: extId } : {}) };
  }

  private bindWsEvents(): void {
    if (this.boundHandlers) return;
    this.boundHandlers = true;

    this.ws.on("reconnected", () => {
      void this.reconcileActiveJobs().catch((err) => {
        logger.warn("job-manager", `Reconcile on reconnect failed: ${err?.message || err}`);
      });
    });

    this.ws.on("status", ({ queueRemaining }) => {
      if (queueRemaining === 0) {
        this.externalExecution = null;
      }
      this.emit("ws_status", { queueRemaining });
    });

    this.ws.on("execution_start", ({ promptId }) => {
      const job = this.store.getJobByPromptId(promptId);
      if (!job) {
        const now = new Date().toISOString();
        this.externalExecution = {
          promptId,
          percent: null,
          label: "ComfyUI 外部任务执行中...",
          startedAt: now,
          updatedAt: now,
        };
        return;
      }
      if (job.status === "queued" || job.status === "running") {
        job.status = "running";
        job.startedAt = job.startedAt || new Date().toISOString();
        job.progress = {
          ...job.progress,
          label: "开始执行工作流...",
          queuePosition: 0,
        };
        this.persistAndNotify(job);
      }
    });

    this.ws.on("execution_cached", ({ promptId, nodes }) => {
      const job = this.store.getJobByPromptId(promptId);
      if (!job) return;
      job.progress = {
        ...job.progress,
        cachedNodeCount: nodes.length,
        executedNodeCount: nodes.length,
      };
      this.persistAndNotify(job);
    });

    this.ws.on("executing", ({ promptId, nodeId, displayNodeId }) => {
      if (!promptId) return;
      const job = this.store.getJobByPromptId(promptId);
      if (!job) {
        if (nodeId === null) {
          if (this.externalExecution?.promptId === promptId) this.externalExecution = null;
          return;
        }
        const now = new Date().toISOString();
        const targetId = displayNodeId || nodeId;
        this.externalExecution = {
          promptId,
          currentNodeId: targetId,
          percent: null,
          label: `ComfyUI 外部任务 · Node #${targetId}`,
          startedAt: (this.externalExecution?.promptId === promptId && this.externalExecution?.startedAt) || now,
          updatedAt: now,
        };
        return;
      }
      if (isTerminal(job.status)) return;

      if (nodeId === null) {
        // Execution of nodes finished; execution_success will normally follow immediately
        return;
      }

      const targetId = displayNodeId || nodeId;
      const nodeMeta = job.promptGraph?.[targetId] || job.promptGraph?.[nodeId];
      const nodeType = nodeMeta?.class_type ? String(nodeMeta.class_type) : undefined;
      const nodeTitle =
        (typeof nodeMeta?._meta?.title === "string" && nodeMeta._meta.title) ||
        nodeType ||
        `Node #${targetId}`;

      job.status = "running";
      job.startedAt = job.startedAt || new Date().toISOString();
      const totalNodes = job.promptGraph ? Object.keys(job.promptGraph).length : job.progress.totalNodes;

      // Clear previous node's step counters so we never display stale percentages for non-sampling nodes
      job.progress = {
        ...job.progress,
        currentNodeId: targetId,
        currentNodeTitle: nodeTitle,
        currentNodeType: nodeType,
        step: undefined,
        maxSteps: undefined,
        percent: null,
        isDeterminate: false,
        totalNodes,
        label: `正在执行 ${nodeTitle}`,
      };
      this.persistAndNotify(job);
    });

    this.ws.on("progress", ({ promptId, nodeId, value, max }) => {
      if (!promptId) return;
      const job = this.store.getJobByPromptId(promptId);
      if (!job) {
        const now = new Date().toISOString();
        const pct = max > 0 ? Math.min(100, Math.max(0, Math.round((value / max) * 100))) : null;
        this.externalExecution = {
          promptId,
          currentNodeId: nodeId || this.externalExecution?.currentNodeId,
          step: value,
          maxSteps: max,
          percent: pct,
          label: max > 0 ? `ComfyUI 外部任务 · ${value}/${max} Steps (${pct}%)` : "ComfyUI 外部任务执行中...",
          startedAt: (this.externalExecution?.promptId === promptId && this.externalExecution?.startedAt) || now,
          updatedAt: now,
        };
        return;
      }
      if (isTerminal(job.status)) return;

      const targetId = nodeId || job.progress.currentNodeId;
      const nodeMeta = targetId ? job.promptGraph?.[targetId] : undefined;
      const nodeTitle =
        (typeof nodeMeta?._meta?.title === "string" && nodeMeta._meta.title) ||
        (nodeMeta?.class_type ? String(nodeMeta.class_type) : undefined) ||
        job.progress.currentNodeTitle ||
        (targetId ? `Node #${targetId}` : "采样中");

      const determinate = max > 0;
      const percent = determinate ? Math.min(100, Math.max(0, Math.round((value / max) * 100))) : null;

      job.status = "running";
      job.startedAt = job.startedAt || new Date().toISOString();
      job.progress = {
        ...job.progress,
        currentNodeId: targetId,
        currentNodeTitle: nodeTitle,
        currentNodeType: nodeMeta?.class_type ? String(nodeMeta.class_type) : job.progress.currentNodeType,
        step: value,
        maxSteps: max,
        percent,
        isDeterminate: determinate,
        label: determinate ? `${nodeTitle} · ${value}/${max} Steps (${percent}%)` : `正在执行 ${nodeTitle}`,
      };
      this.persistAndNotify(job);
    });

    this.ws.on("progress_state", ({ promptId, nodes }) => {
      const job = this.store.getJobByPromptId(promptId);
      if (!job || isTerminal(job.status)) return;
      const mapped: NonNullable<ComfyJob["progress"]["nodeStates"]> = {};
      let finishedCount = 0;
      const entries = Object.entries(nodes as Record<string, any>);
      for (const [id, s] of entries) {
        mapped[id] = {
          value: s.value,
          max: s.max,
          state: s.state,
          displayNodeId: s.display_node_id,
          realNodeId: s.real_node_id,
        };
        if (s.state === "finished") finishedCount += 1;
      }
      job.progress = {
        ...job.progress,
        nodeStates: mapped,
        executedNodeCount: finishedCount,
        totalNodes: entries.length || job.progress.totalNodes,
      };
      this.persistAndNotify(job);
    });

    this.ws.on("executed", ({ promptId, nodeId, output }) => {
      const job = this.store.getJobByPromptId(promptId);
      if (!job || isTerminal(job.status)) return;
      const refs = extractMediaRefsFromOutputMap({ [nodeId]: output });
      if (refs.length > 0) {
        logger.debug("job-manager", `Incremental executed output on job ${job.id}: ${refs.length} files`);
      }
    });

    this.ws.on("preview", ({ promptId, nodeId, mimeType, data }) => {
      if (!promptId || data.length === 0 || data.length > MAX_STEP_PREVIEW_BYTES) return;
      const job = this.store.getJobByPromptId(promptId);
      if (!job || isTerminal(job.status)) return;

      const dataUrl = `data:${mimeType};base64,${data.toString("base64")}`;
      job.preview = {
        nodeId: nodeId || job.progress.currentNodeId,
        mimeType,
        dataUrl,
        promptId,
        updatedAt: new Date().toISOString(),
      };
      // Persist preview snapshot to disk inside tmp/previews so separate panel refreshes work without bloat
      try {
        const previewPath = path.join(
          this.store.paths.previewsDir,
          `${job.id}${getExtensionForMime(mimeType)}`,
        );
        fs.writeFileSync(previewPath, data);
      } catch {
        // non-critical
      }
      this.persistAndNotify(job);
    });

    this.ws.on("execution_success", ({ promptId }) => {
      if (this.externalExecution?.promptId === promptId) {
        this.externalExecution = null;
      }
      void this.handlePromptSuccess(promptId).catch((err) => {
        logger.error("job-manager", `handlePromptSuccess error for ${promptId}: ${err?.message || err}`);
      });
    });

    this.ws.on("execution_error", (ev) => {
      if (this.externalExecution?.promptId === ev.promptId) {
        this.externalExecution = null;
      }
      const job = this.store.getJobByPromptId(ev.promptId);
      if (!job || isTerminal(job.status)) return;
      this.finalizeError(job, {
        message: ev.exceptionMessage || "ComfyUI execution error",
        nodeId: ev.nodeId,
        nodeType: ev.nodeType,
        exceptionType: ev.exceptionType,
        traceback: ev.traceback,
      });
    });

    this.ws.on("execution_interrupted", (ev) => {
      if (this.externalExecution?.promptId === ev.promptId) {
        this.externalExecution = null;
      }
      const job = this.store.getJobByPromptId(ev.promptId);
      if (!job || isTerminal(job.status)) return;
      this.finalizeCanceled(job, "ComfyUI execution interrupted");
    });
  }

  async submitWorkflow(opts: SubmitJobOptions): Promise<ComfyJob> {
    if (!this.ws.getStatus().connected) {
      this.ws.start();
    }

    const promptId = randomUUID();
    const clientId = this.ws.getClientId();
    const jobId = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const totalNodes = Object.keys(opts.prompt).length;

    const job: ComfyJob = {
      id: jobId,
      promptId,
      clientId,
      conversationId: opts.conversationId,
      workflowId: opts.workflowId,
      workflowName: opts.workflowName,
      mode: opts.mode,
      status: "queued",
      progress: {
        percent: 0,
        isDeterminate: false,
        label: "等待 GPU / 排队中...",
        totalNodes,
      },
      paramsUsed: opts.paramsUsed,
      promptGraph: opts.prompt,
      outputs: [],
      createdAt: new Date().toISOString(),
      requeuedFromJobId: opts.requeuedFromJobId,
    };

    // Save job BEFORE POST /prompt so ultra-fast WS execution events always correlate cleanly!
    this.store.saveJob(job);
    this.emit("job_updated", job);

    try {
      const res = await this.client.queuePrompt(opts.prompt, {
        clientId,
        promptId,
        extraData: {
          agy_job_id: jobId,
          ...(opts.conversationId ? { agy_conversation_id: opts.conversationId } : {}),
        },
      });
      if (typeof res.number === "number" && job.status === "queued") {
        job.progress.queuePosition = res.number;
        this.store.saveJob(job);
      }
      return job;
    } catch (err: any) {
      this.finalizeError(job, {
        message: err?.message || String(err),
      });
      throw err;
    }
  }

  async waitForJob(jobId: string, options: WaitJobOptions = {}): Promise<ComfyJob> {
    const existing = this.store.getJob(jobId);
    if (!existing) {
      throw new Error(`Job "${jobId}" not found.`);
    }
    if (isTerminal(existing.status)) {
      return existing;
    }

    const timeoutMs = options.timeoutMs ?? this.store.getSettings().defaultTimeoutSec * 1000;

    return new Promise<ComfyJob>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      let reconcileSafetyTimer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (reconcileSafetyTimer) clearTimeout(reconcileSafetyTimer);
        this.off("job_updated", onProgressListener);
        const set = this.waiters.get(jobId);
        if (set) {
          set.delete(onDoneListener);
          if (set.size === 0) this.waiters.delete(jobId);
        }
        options.signal?.removeEventListener("abort", onAbort);
      };

      const onProgressListener = (updated: ComfyJob) => {
        if (updated.id !== jobId) return;
        options.onProgress?.(updated);
      };

      const onDoneListener = (doneJob: ComfyJob) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(doneJob);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`Wait aborted for job ${jobId} (the ComfyUI task may still run in background).`));
      };

      if (!this.waiters.has(jobId)) {
        this.waiters.set(jobId, new Set());
      }
      this.waiters.get(jobId)!.add(onDoneListener);
      this.on("job_updated", onProgressListener);

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(
            new Error(
              `Timed out waiting ${Math.round(timeoutMs / 1000)}s for job ${jobId}; task continues in background.`,
            ),
          );
        }, timeoutMs);
      }

      // Trigger one async queue/history reconciliation check in case job already completed between calls
      reconcileSafetyTimer = setTimeout(() => {
        void this.reconcileSingleJob(jobId);
      }, 150);
    });
  }

  async cancelJob(jobId: string): Promise<ComfyJob> {
    const job = this.store.getJob(jobId);
    if (!job) {
      throw new Error(`Job "${jobId}" not found.`);
    }
    if (isTerminal(job.status)) {
      return job;
    }

    const res = await this.client.cancelPrompt(job.promptId);
    logger.info("job-manager", `Canceled job ${job.id} (${res.action})`);
    this.finalizeCanceled(job, `Canceled (${res.action})`);
    return job;
  }

  async retryJob(jobId: string, overrideConversationId?: string): Promise<ComfyJob> {
    const prev = this.store.getJob(jobId);
    if (!prev) {
      throw new Error(`Job "${jobId}" not found.`);
    }
    if (!prev.promptGraph) {
      throw new Error(`Job "${jobId}" has no stored promptGraph to retry.`);
    }
    return this.submitWorkflow({
      prompt: structuredClone(prev.promptGraph),
      workflowId: prev.workflowId,
      workflowName: prev.workflowName,
      mode: prev.mode,
      conversationId: overrideConversationId || prev.conversationId,
      paramsUsed: prev.paramsUsed,
      requeuedFromJobId: prev.id,
    });
  }

  async reconcileActiveJobs(): Promise<void> {
    if (this.activeReconcilePromise) {
      return this.activeReconcilePromise;
    }
    this.activeReconcilePromise = (async () => {
      const activeJobs = this.store
        .listJobs()
        .filter((j) => j.status === "queued" || j.status === "running");
      if (activeJobs.length === 0) return;

      let queue;
      try {
        queue = await this.client.getQueue();
      } catch {
        return; // server offline
      }

      const runningIds = new Set((queue.queue_running || []).map((q) => String(q?.[1] || "")));
      const pendingOrder = new Map<string, number>();
      (queue.queue_pending || []).forEach((q, idx) => {
        if (q?.[1]) pendingOrder.set(String(q[1]), idx + 1);
      });

      for (const job of activeJobs) {
        if (runningIds.has(job.promptId)) {
          if (job.status !== "running") {
            job.status = "running";
            job.startedAt = job.startedAt || new Date().toISOString();
            job.progress = { ...job.progress, queuePosition: 0, label: "执行恢复中..." };
            this.persistAndNotify(job);
          }
          continue;
        }
        if (pendingOrder.has(job.promptId)) {
          const pos = pendingOrder.get(job.promptId)!;
          if (job.status !== "queued" || job.progress.queuePosition !== pos) {
            job.status = "queued";
            job.progress = { ...job.progress, queuePosition: pos, label: `排队中 (第 ${pos} 位)` };
            this.persistAndNotify(job);
          }
          continue;
        }
        await this.reconcileSingleJob(job.id);
      }
    })();

    try {
      await this.activeReconcilePromise;
    } finally {
      this.activeReconcilePromise = null;
    }
  }

  private async reconcileSingleJob(jobId: string): Promise<void> {
    const job = this.store.getJob(jobId);
    if (!job || isTerminal(job.status)) return;

    try {
      const history = await this.client.getHistory(job.promptId);
      const entry = history?.[job.promptId];
      if (!entry) return;

      const statusStr = String(entry?.status?.status_str || "");
      if (statusStr === "error") {
        const msgs = Array.isArray(entry?.status?.messages) ? entry.status.messages : [];
        const errTuple = msgs.find((m: any) => Array.isArray(m) && m[0] === "execution_error");
        const errPayload = (errTuple?.[1] || {}) as Record<string, any>;
        this.finalizeError(job, {
          message: String(errPayload.exception_message || "Execution failed (from history)"),
          nodeId: errPayload.node_id ? String(errPayload.node_id) : undefined,
          nodeType: errPayload.node_type ? String(errPayload.node_type) : undefined,
          exceptionType: errPayload.exception_type ? String(errPayload.exception_type) : undefined,
        });
        return;
      }

      if (entry?.status?.completed || entry?.outputs) {
        await this.handlePromptSuccess(job.promptId, entry);
      }
    } catch {
      // ignore if ComfyUI unreachable during reconcile
    }
  }

  private async handlePromptSuccess(promptId: string, preloadedHistoryEntry?: any): Promise<void> {
    const job = this.store.getJobByPromptId(promptId);
    if (!job || isTerminal(job.status)) return;

    let entry = preloadedHistoryEntry;
    if (!entry) {
      try {
        const hist = await this.client.getHistory(promptId);
        entry = hist?.[promptId];
      } catch (err: any) {
        logger.warn("job-manager", `Failed to fetch /history/${promptId}: ${err?.message || err}`);
      }
    }

    const refs = entry?.outputs ? extractMediaRefsFromOutputMap(entry.outputs) : [];
    const savedOutputs: JobOutputMedia[] = [];
    const jobOutputDir = path.join(this.store.paths.outputsDir, job.id);
    fs.mkdirSync(jobOutputDir, { recursive: true });

    const modelSummary = inferModelSummary(job.promptGraph);

    for (let idx = 0; idx < refs.length; idx += 1) {
      const ref = refs[idx];
      let localPath: string | undefined;
      let mimeType = guessMimeType(ref.filename);
      let sizeBytes: number | undefined;

      try {
        const fetched = await this.client.viewMedia(ref);
        mimeType = fetched.mimeType || mimeType;
        sizeBytes = fetched.buffer.length;
        const safeName = path.basename(ref.filename).replace(/[^\w.\-()]+/g, "_");
        const destName = refs.length > 1 ? `${String(idx + 1).padStart(2, "0")}_${safeName}` : safeName;
        localPath = path.join(jobOutputDir, destName);
        fs.writeFileSync(localPath, fetched.buffer);
      } catch (err: any) {
        logger.warn("job-manager", `Could not download media ${ref.filename}: ${err?.message || err}`);
      }

      const now = new Date().toISOString();
      const mediaItem: JobOutputMedia = {
        ...ref,
        id: `asset_${job.id}_${idx + 1}`,
        kind: ref.kind || guessMediaKind(ref.filename),
        mimeType,
        sizeBytes,
        localPath,
        createdAt: now,
      };
      savedOutputs.push(mediaItem);

      const assetRecord: AssetRecord = {
        ...mediaItem,
        jobId: job.id,
        promptId: job.promptId,
        workflowId: job.workflowId,
        workflowName: job.workflowName,
        paramsSummary: job.paramsUsed,
        modelSummary,
        conversationId: job.conversationId,
      };
      this.store.saveAsset(assetRecord);
    }

    const completedAt = new Date().toISOString();
    const startMs = Date.parse(job.startedAt || job.createdAt);
    const durationMs = Math.max(0, Date.parse(completedAt) - startMs);

    job.status = "completed";
    job.completedAt = completedAt;
    job.durationMs = durationMs;
    job.outputs = savedOutputs;
    job.progress = {
      ...job.progress,
      percent: 100,
      isDeterminate: true,
      queuePosition: 0,
      label: `已完成 · 耗时 ${(durationMs / 1000).toFixed(1)} 秒`,
    };

    // Enqueue single deduplicated wakeup record when job finishes
    if (!job.notifiedAgent) {
      this.store.enqueueWakeup({
        jobId: job.id,
        promptId: job.promptId,
        conversationId: job.conversationId,
        workflowName: job.workflowName,
        status: "completed",
        createdAt: completedAt,
      });
    }

    this.store.pruneOldJobs(120);
    this.persistAndNotify(job);
    this.resolveWaiters(job);
    this.emit("job_completed", job);
  }

  private finalizeError(job: ComfyJob, error: ComfyJob["error"]): void {
    const completedAt = new Date().toISOString();
    const startMs = Date.parse(job.startedAt || job.createdAt);
    job.status = "failed";
    job.completedAt = completedAt;
    job.durationMs = Math.max(0, Date.parse(completedAt) - startMs);
    job.error = error;
    job.progress = {
      ...job.progress,
      isDeterminate: false,
      label: `执行失败: ${error?.message || "未知错误"}`,
    };
    if (!job.notifiedAgent) {
      this.store.enqueueWakeup({
        jobId: job.id,
        promptId: job.promptId,
        conversationId: job.conversationId,
        workflowName: job.workflowName,
        status: "failed",
        createdAt: completedAt,
      });
    }
    this.persistAndNotify(job);
    this.resolveWaiters(job);
    this.emit("job_failed", job);
  }

  private finalizeCanceled(job: ComfyJob, reason: string): void {
    const completedAt = new Date().toISOString();
    const startMs = Date.parse(job.startedAt || job.createdAt);
    job.status = "canceled";
    job.completedAt = completedAt;
    job.durationMs = Math.max(0, Date.parse(completedAt) - startMs);
    job.progress = {
      ...job.progress,
      isDeterminate: false,
      label: reason,
    };
    this.persistAndNotify(job);
    this.resolveWaiters(job);
    this.emit("job_canceled", job);
  }

  private persistAndNotify(job: ComfyJob): void {
    this.store.saveJob(job);
    this.emit("job_updated", job);
  }

  private resolveWaiters(job: ComfyJob): void {
    const set = this.waiters.get(job.id);
    if (!set) return;
    for (const cb of Array.from(set)) {
      try {
        cb(job);
      } catch {
        // ignore listener failure
      }
    }
  }
}

export function isTerminal(status: ComfyJob["status"]): boolean {
  return status === "completed" || status === "failed" || status === "canceled";
}

export function extractMediaRefsFromOutputMap(outputs: Record<string, any>): ComfyMediaRef[] {
  const results: ComfyMediaRef[] = [];
  const seen = new Set<string>();

  for (const [nodeId, nodeOut] of Object.entries(outputs || {})) {
    if (!nodeOut || typeof nodeOut !== "object") continue;
    for (const field of ["images", "gifs", "videos", "audio", "audios"] as const) {
      const items = (nodeOut as Record<string, unknown>)[field];
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (!item || typeof item !== "object" || typeof (item as any).filename !== "string") continue;
        const filename = String((item as any).filename);
        const subfolder = String((item as any).subfolder || "");
        const type = ((item as any).type || "output") as ComfyMediaRef["type"];
        const key = `${type}/${subfolder}/${filename}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({
          filename,
          subfolder,
          type,
          nodeId,
          kind: guessMediaKind(filename),
          format: typeof (item as any).format === "string" ? (item as any).format : undefined,
        });
      }
    }
  }

  return results;
}

function inferModelSummary(promptGraph?: Record<string, any>): string | undefined {
  if (!promptGraph) return undefined;
  const models: string[] = [];
  for (const node of Object.values(promptGraph)) {
    const inputs = node?.inputs || {};
    for (const key of ["ckpt_name", "unet_name", "diffusion_model"] as const) {
      if (typeof inputs[key] === "string" && inputs[key]) {
        models.push(path.basename(inputs[key]));
      }
    }
  }
  return models.length > 0 ? Array.from(new Set(models)).join(", ") : undefined;
}
