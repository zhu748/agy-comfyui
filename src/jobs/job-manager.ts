import { captureNativeNoticePlan } from "../scoped/service/classic-route.js";
import { assertNativeNodePolicy } from "../merged/node-policy.js";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { ComfyClient } from "../comfyui/client.js";
import type { ComfyWsMonitor } from "../comfyui/ws-monitor.js";
import { safePart, safeSub } from "../scoped/engine/transport.js";
import {
  atomicWriteFile,
  assertPathAuthorized,
  getExtensionForMime,
  guessMediaKind,
  guessMimeType,
} from "../config/paths.js";
import { logger } from "../shared/logger.js";
import type {
  AssetRecord,
  ComfyJob,
  ComfyMediaRef,
  JobOutputMedia,
  RunMode,
} from "../shared/types.js";
import type { NativeNoticePlan } from "../shared/types.js";
import type { PluginStore } from "../store/store.js";

const MAX_STEP_PREVIEW_BYTES = 1024 * 1024;

export interface SubmitJobOptions {
  verifiedCatalog?: Record<string, unknown>; // internal only, bound to the live client
  studioScope?: string;
  /** Allocated by the local idempotency registry, never accepted straight from a caller. */
  reservedJobId?: string;
  prompt: Record<string, any>;
  workflowId?: string;
  workflowName: string;
  mode: RunMode;
  conversationId?: string;
  paramsUsed?: Record<string, unknown>;
  requeuedFromJobId?: string;
  outputNodes?: string[];
  front?: boolean;
  endpoint?: string;
  noticePlan?: NativeNoticePlan | null;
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
  private completing = new Map<string, Promise<void>>();
  private recoveries = new Map<
    string,
    { timer?: NodeJS.Timeout; step: number }
  >();
  private static readonly historyWindowMs = 120_000;

  private clearRecovery(id: string) {
    const r = this.recoveries.get(id);
    if (r?.timer) clearTimeout(r.timer);
    this.recoveries.delete(id);
  }

  /** End signals aren't final outputs. Keep the hint durable across a process exit, and
   * check only this job's history with backoff. No generation or global queue polling. */
  private recoverEnd(job: ComfyJob) {
    if (
      isTerminal(job.status) ||
      job.status === "unresolved" ||
      !this.current(job)
    )
      return;
    if (!job.historySignalAt) {
      job = {
        ...job,
        historySignalAt: new Date().toISOString(),
        progress: {
          ...job.progress,
          label: "收到结束信号，正在核对 ComfyUI 历史记录…",
        },
      };
      this.persistAndNotify(job);
    }
    if (this.recoveries.has(job.id)) return;
    const tracker: { timer?: NodeJS.Timeout; step: number } = { step: 0 };
    this.recoveries.set(job.id, tracker);
    const check = async () => {
      if (this.recoveries.get(job.id) !== tracker) return;
      await this.reconcileSingleJob(job.id);
      if (this.recoveries.get(job.id) !== tracker) return;
      this.store.syncIfModifiedExternally();
      const live = this.store.getJob(job.id);
      if (
        !live ||
        !live.historySignalAt ||
        !this.current(live) ||
        isTerminal(live.status) ||
        live.status === "unresolved"
      ) {
        this.clearRecovery(job.id);
        return;
      }
      const remaining =
        Date.parse(live.historySignalAt) +
        JobManager.historyWindowMs -
        Date.now();
      if (!(remaining > 0)) {
        // Stop background retries; do not claim success/failure or invite re-submission.
        this.clearRecovery(job.id);
        const observed = {
          revision: live.revision ?? 0,
          promptId: live.promptId,
          comfyUrl: live.comfyUrl,
        };
        this.persistAndNotify(
          {
            ...live,
            status: "unresolved",
            progress: {
              ...live.progress,
              percent: null,
              isDeterminate: false,
              label:
                "结果待核实：已停止后台回查。请在原端点按此任务 ID 查历史，勿重新提交。",
            },
          },
          observed,
        );
        const actual = this.store.getJob(job.id);
        if (actual?.status === "unresolved") this.resolveWaiters(actual);
        return;
      }
      const delays = [30, 100, 250, 600, 1200, 2000, 4000, 8000];
      const delay = Math.min(
        remaining,
        delays[Math.min(tracker.step++, delays.length - 1)],
      );
      tracker.timer = setTimeout(run, delay);
      tracker.timer.unref();
    };
    const run = () => {
      void check().catch((e) => {
        this.clearRecovery(job.id);
        logger.warn(
          "job-manager",
          "Finalization recovery paused: " + String(e),
        );
      });
    };
    run();
  }

  private identityEpoch = 0;
  private early = new Map<
    string,
    { at: number; endpoint: string; events: Array<[string, any]> }
  >();
  private ackTimers = new Map<string, NodeJS.Timeout>();
  private matching = new Map<string, Promise<void>>();
  private rememberEarly(type: string, ev: any) {
    const pid = ev?.promptId,
      endpoint = this.client.getBaseUrl();
    if (typeof pid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(pid)) return;
    const known = this.store.getJobByPromptId(pid, endpoint);
    if (known) {
      // Our cryptographically chosen prompt UUID on the very same client socket is
      // positive evidence even if /prompt's HTTP response is subsequently lost.
      if (
        known.pendingPromptAck &&
        !isTerminal(known.status) &&
        known.clientId === this.ws.getClientId()
      )
        this.store.acknowledgePrompt(known, pid);
      return;
    }
    if (
      !this.store
        .listJobs()
        .some(
          (j) =>
            j.pendingPromptAck &&
            !isTerminal(j.status) &&
            j.clientId === this.ws.getClientId() &&
            this.current(j),
        )
    )
      return;
    const slot = this.early.get(pid) ?? {
      at: Date.now(),
      endpoint,
      events: [],
    };
    if (slot.endpoint !== endpoint) return;
    slot.at = Date.now();
    // No media/graph bytes or unbounded trace in the early-event cache.
    if (
      type === "execution_start" ||
      type === "executing" ||
      type === "progress" ||
      type === "execution_success" ||
      type === "execution_interrupted"
    ) {
      slot.events.push([type, ev]);
      if (slot.events.length > 12) slot.events.shift();
    }
    this.early.set(pid, slot);
    while (this.early.size > 12)
      this.early.delete(this.early.keys().next().value!);
  }
  private replayEarly(j: ComfyJob) {
    const slot = this.early.get(j.promptId);
    if (!slot || slot.endpoint !== j.comfyUrl || Date.now() - slot.at > 125000)
      return;
    this.early.delete(j.promptId);
    for (const [type, ev] of slot.events) this.ws.emit(type, ev);
    if (this.externalExecution?.promptId === j.promptId)
      this.externalExecution = null;
  }
  private verifyAck(j: ComfyJob): Promise<void> {
    if (!j.pendingPromptAck || !this.current(j) || isTerminal(j.status))
      return Promise.resolve();
    const old = this.matching.get(j.id);
    if (old) return old;
    const task = this.matchAck(j).finally(() => this.matching.delete(j.id));
    this.matching.set(j.id, task);
    return task;
  }
  private async matchAck(j: ComfyJob) {
    // Only use device rows that name BOTH the original local reservation and client.
    // A neighboring job's time, position, name, or identical graph is not proof.
    const matches = (row: any, pid: string) =>
      Array.isArray(row) &&
      row[1] === pid &&
      typeof pid === "string" &&
      row[3]?.agy_job_id === j.id &&
      row[3]?.client_id === j.clientId;
    const epoch = this.identityEpoch;
    const candidates = new Set<string>();
    try {
      const q = await this.client.getQueue();
      if (!this.current(j)) return;
      for (const row of [
        ...(q.queue_running || []),
        ...(q.queue_pending || []),
      ])
        if (matches(row, row?.[1])) candidates.add(row[1]);
    } catch {
      /* queue can be empty/offline even though exact history was written */
    }
    if (!this.current(j)) return;
    if (!candidates.size) {
      const ids = [...this.early]
        .filter(
          ([, s]) => s.endpoint === j.comfyUrl && Date.now() - s.at < 125000,
        )
        .slice(-8);
      await Promise.all(
        ids.map(async ([pid]) => {
          try {
            const h = (await this.client.getHistory(pid))?.[pid];
            if (matches(h?.prompt, pid)) candidates.add(pid);
          } catch {
            /* no proof */
          }
        }),
      );
    }
    if (
      candidates.size !== 1 ||
      !this.current(j) ||
      epoch !== this.identityEpoch
    )
      return;
    const live = this.store.acknowledgePrompt(j, [...candidates][0]);
    if (!live) return;
    const timer = this.ackTimers.get(j.id);
    if (timer) {
      clearTimeout(timer);
      this.ackTimers.delete(j.id);
    }
    this.replayEarly(live);
    this.emit("job_updated", this.store.getJob(j.id) || live);
  }
  private watchMissingAck(job: ComfyJob) {
    if (
      !job.pendingPromptAck ||
      job.pendingAckSearchStoppedAt ||
      !this.current(job) ||
      this.ackTimers.has(job.id) ||
      this.matching.has(job.id)
    )
      return;
    const epoch = this.identityEpoch;
    const tick = async (attempt: number) => {
      if (epoch !== this.identityEpoch) return;
      const live = this.store.getJob(job.id);
      if (
        !live?.pendingPromptAck ||
        isTerminal(live.status) ||
        !this.current(live)
      )
        return;
      await this.verifyAck(live);
      if (epoch !== this.identityEpoch || !this.current(live)) return;
      // The original client-minted UUID may have completed while this process was
      // closed. Probe only that exact record; never scan the device's history.
      await this.reconcileSingleJob(job.id, true);
      const last = this.store.getJob(job.id);
      if (
        !last ||
        !this.current(last) ||
        epoch !== this.identityEpoch ||
        !last.pendingPromptAck ||
        last.pendingAckSearchStoppedAt ||
        isTerminal(last.status)
      )
        return;
      if (
        !(Date.now() - Date.parse(last.createdAt) < JobManager.historyWindowMs)
      ) {
        this.persistAndNotify(
          {
            ...last,
            status: "unresolved",
            pendingAckSearchStoppedAt: new Date().toISOString(),
            progress: {
              ...last.progress,
              isDeterminate: false,
              percent: null,
              label:
                "设备未确认本次提交，后台查找已停止；请在原设备按此任务 ID 核实，勿重新提交。",
            },
          },
          {
            revision: last.revision ?? 0,
            promptId: last.promptId,
            comfyUrl: last.comfyUrl,
          },
        );
        const now = this.store.getJob(last.id);
        if (now?.status === "unresolved") this.resolveWaiters(now);
        return;
      }
      schedule(attempt + 1);
    };
    const schedule = (n: number) => {
      const delay = [0, 150, 450, 1100, 2500, 5000, 10000][Math.min(n, 6)];
      const t = setTimeout(() => {
        this.ackTimers.delete(job.id);
        void tick(n).catch(() => {});
      }, delay);
      t.unref();
      this.ackTimers.set(job.id, t);
    };
    schedule(0);
  }
  private current(job: ComfyJob): boolean {
    return !job.comfyUrl || job.comfyUrl === this.client.getBaseUrl();
  }
  private find(promptId: string) {
    this.store.syncIfModifiedExternally();
    const job = this.store.getJobByPromptId(promptId, this.client.getBaseUrl());
    return job && this.current(job) ? job : undefined;
  }
  private externalExecution:
    | import("../shared/types.js").ExternalExecutionSnapshot
    | null = null;

  constructor(
    private readonly store: PluginStore,
    private readonly client: ComfyClient,
    private readonly ws: ComfyWsMonitor,
  ) {
    super();
    this.bindWsEvents();
  }

  getExternalExecution():
    | import("../shared/types.js").ExternalExecutionSnapshot
    | null {
    return this.externalExecution ? { ...this.externalExecution } : null;
  }

  async clearPendingQueue(): Promise<{ clearedQueuedJobs: number }> {
    const queue = await this.client.getQueue();
    const pendingIds = new Set(
      (queue.queue_pending ?? []).map((row) => row[1]),
    );
    await this.client.clearPendingQueue();
    let count = 0;
    for (const job of this.store.listJobs({ status: "queued" })) {
      if (!this.current(job) || !pendingIds.has(job.promptId)) continue;
      // The queue may have advanced between snapshot and /queue; never cancel the running item locally.
      const live = await this.client.getQueue();
      if (
        live.queue_running?.some((row) => row[1] === job.promptId) ||
        live.queue_pending?.some((row) => row[1] === job.promptId)
      )
        continue;
      if ((await this.client.getHistory(job.promptId))[job.promptId]) {
        await this.reconcileSingleJob(job.id);
        continue;
      }
      this.finalizeCanceled(job, "已清空等待队列");
      count += 1;
    }
    return { clearedQueuedJobs: count };
  }

  async interruptActive(): Promise<{
    interruptedJobId?: string;
    interruptedExternalPromptId?: string;
  }> {
    const queue = await this.client.getQueue();
    const id = queue.queue_running?.[0]?.[1];
    if (!id) return {};
    const job = this.find(id);
    await this.client.interruptActive(id); // Never send a bare interrupt when there is no known target.
    if (job) {
      await this.reconcileSingleJob(job.id);
      return { interruptedJobId: job.id };
    }
    return { interruptedExternalPromptId: id };
  }

  private bindWsEvents(): void {
    if (this.boundHandlers) return;
    this.boundHandlers = true;
    for (const name of [
      "execution_start",
      "executing",
      "progress",
      "execution_success",
      "execution_error",
      "execution_interrupted",
    ])
      this.ws.on(name, (ev) => this.rememberEarly(name, ev));
    const stopRecoveries = () => {
      for (const id of this.recoveries.keys()) this.clearRecovery(id);
      for (const t of this.ackTimers.values()) clearTimeout(t);
      this.ackTimers.clear();
      this.early.clear();
      this.identityEpoch++;
    };
    this.ws.on("stopped", stopRecoveries);
    this.ws.on("endpoint_changing", stopRecoveries);

    this.ws.on("reconnected", () => {
      void this.client
        .getQueue()
        .then((q) => {
          const running = (q.queue_running || [])
            .map((row) => String(row?.[1] || ""))
            .filter(Boolean);
          this.ws.syncRunningIds(running);
        })
        .catch(() => {})
        .finally(() => {
          void this.reconcileActiveJobs({ includeUnresolved: true }).catch(
            (err) => {
              logger.warn(
                "job-manager",
                `Reconcile on reconnect failed: ${err?.message || err}`,
              );
            },
          );
        });
    });

    this.ws.on("status", ({ queueRemaining }) => {
      if (this.store.listJobs().some(j => j.origin === "external" && this.current(j) && !isTerminal(j.status))) {
        void this.reconcileActiveJobs().catch(() => {});
      }
      if (queueRemaining === 0) {
        this.externalExecution = null;
      }
      this.emit("ws_status", { queueRemaining });
    });

    this.ws.on("execution_start", ({ promptId }) => {
      const job = this.find(promptId);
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
      const job = this.find(promptId);
      if (!job || isTerminal(job.status)) return;
      job.progress = {
        ...job.progress,
        cachedNodeCount: nodes.length,
        executedNodeCount: nodes.length,
      };
      this.persistAndNotify(job);
    });

    this.ws.on("executing", ({ promptId, nodeId, displayNodeId }) => {
      if (!promptId) return;
      const job = this.find(promptId);
      if (!job) {
        if (nodeId === null) {
          if (this.externalExecution?.promptId === promptId)
            this.externalExecution = null;
          return;
        }
        const now = new Date().toISOString();
        const targetId = displayNodeId || nodeId;
        this.externalExecution = {
          promptId,
          currentNodeId: targetId,
          percent: null,
          label: `ComfyUI 外部任务 · Node #${targetId}`,
          startedAt:
            (this.externalExecution?.promptId === promptId &&
              this.externalExecution?.startedAt) ||
            now,
          updatedAt: now,
        };
        return;
      }
      if (isTerminal(job.status)) return;

      if (nodeId === null) {
        // Some old servers only send executing(null). Never declare success without history.
        this.recoverEnd(job);
        return;
      }

      const targetId = displayNodeId || nodeId;
      const nodeMeta = job.promptGraph?.[targetId] || job.promptGraph?.[nodeId];
      const nodeType = nodeMeta?.class_type
        ? String(nodeMeta.class_type)
        : undefined;
      const nodeTitle =
        (typeof nodeMeta?._meta?.title === "string" && nodeMeta._meta.title) ||
        nodeType ||
        `Node #${targetId}`;

      job.status = "running";
      job.startedAt = job.startedAt || new Date().toISOString();
      const totalNodes = job.promptGraph
        ? Object.keys(job.promptGraph).length
        : job.progress.totalNodes;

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
      const job = this.find(promptId);
      if (!job) {
        const now = new Date().toISOString();
        const pct =
          max > 0
            ? Math.min(100, Math.max(0, Math.round((value / max) * 100)))
            : null;
        this.externalExecution = {
          promptId,
          currentNodeId: nodeId || this.externalExecution?.currentNodeId,
          step: value,
          maxSteps: max,
          percent: pct,
          label:
            max > 0
              ? `ComfyUI 外部任务 · ${value}/${max} Steps (${pct}%)`
              : "ComfyUI 外部任务执行中...",
          startedAt:
            (this.externalExecution?.promptId === promptId &&
              this.externalExecution?.startedAt) ||
            now,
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
      const percent = determinate
        ? Math.min(100, Math.max(0, Math.round((value / max) * 100)))
        : null;

      job.status = "running";
      job.startedAt = job.startedAt || new Date().toISOString();
      job.progress = {
        ...job.progress,
        currentNodeId: targetId,
        currentNodeTitle: nodeTitle,
        currentNodeType: nodeMeta?.class_type
          ? String(nodeMeta.class_type)
          : job.progress.currentNodeType,
        step: value,
        maxSteps: max,
        percent,
        isDeterminate: determinate,
        label: determinate
          ? `${nodeTitle} · ${value}/${max} Steps (${percent}%)`
          : `正在执行 ${nodeTitle}`,
      };
      this.persistAndNotify(job);
    });

    this.ws.on("progress_state", ({ promptId, nodes }) => {
      const job = this.find(promptId);
      if (!job || isTerminal(job.status)) return;
      const mapped: NonNullable<ComfyJob["progress"]["nodeStates"]> = {};
      let finishedCount = 0;
      const entries = Object.entries(nodes as Record<string, any>);
      for (const [id, s] of entries) {
        if (!s || typeof s !== "object") continue;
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
      const job = this.find(promptId);
      if (!job || isTerminal(job.status)) return;
      const refs = extractMediaRefsFromOutputMap({ [nodeId]: output });
      if (refs.length > 0) {
        logger.debug(
          "job-manager",
          `Incremental executed output on job ${job.id}: ${refs.length} files`,
        );
      }
      const rawText = (output as any)?.text;
      if (Array.isArray(rawText)) {
        const joined = rawText.map((x) => String(x ?? "")).filter(Boolean).join("\n");
        if (joined) {
          this.appendTextOutput(job, nodeId, joined);
        }
      } else if (typeof rawText === "string" && rawText.trim()) {
        this.appendTextOutput(job, nodeId, rawText);
      }
    });

    this.ws.on("text_output", ({ promptId, nodeId, text }) => {
      if (!promptId || !text) return;
      const job = this.find(promptId);
      if (!job || isTerminal(job.status)) return;
      this.appendTextOutput(job, nodeId, text);
    });

    this.ws.on("preview", ({ promptId, nodeId, mimeType, data }) => {
      if (
        !promptId ||
        data.length === 0 ||
        data.length > MAX_STEP_PREVIEW_BYTES
      )
        return;
      const job = this.find(promptId);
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
        atomicWriteFile(
          assertPathAuthorized(previewPath, [this.store.paths.previewsDir]),
          data,
        );
      } catch {
        // non-critical
      }
      this.persistAndNotify(job);
    });

    this.ws.on("execution_success", ({ promptId }) => {
      if (this.externalExecution?.promptId === promptId) {
        this.externalExecution = null;
      }
      const job = this.find(promptId);
      if (job) this.recoverEnd(job);
    });

    this.ws.on("execution_error", (ev) => {
      if (this.externalExecution?.promptId === ev.promptId) {
        this.externalExecution = null;
      }
      const job = this.find(ev.promptId);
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
      const job = this.find(ev.promptId);
      if (!job || isTerminal(job.status)) return;
      this.finalizeCanceled(job, "ComfyUI execution interrupted");
    });
  }

  async submitWorkflow(opts: SubmitJobOptions): Promise<ComfyJob> {
    const comfyUrl = this.client.getBaseUrl();
    if (opts.endpoint && comfyUrl !== opts.endpoint) throw Error("请先连接原任务所用的 ComfyUI 端点。");
    const catalog = await this.client.catalogForSubmit(opts.verifiedCatalog);
    await this.ws.ready();
    await assertNativeNodePolicy(opts.prompt, catalog, comfyUrl, {
      mediaInputs: this.client.recentInputMedia(opts.studioScope),
    });
    if (this.client.getBaseUrl() !== comfyUrl)
      throw new Error(
        "ComfyUI endpoint changed before submission; no prompt was sent.",
      );

    const promptId = randomUUID();
    const clientId = this.ws.getClientId();
    const jobId =
      opts.reservedJobId ||
      `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    if (
      opts.reservedJobId &&
      (!/^job_[0-9a-f]{32}$/.test(jobId) || this.store.getJob(jobId))
    ) {
      throw new Error(
        "Reserved submission already exists or has an invalid ID. Refusing to issue another prompt.",
      );
    }
    const totalNodes = Object.keys(opts.prompt).length;

    this.store.syncIfModifiedExternally();
    const submittedAt = new Date().toISOString();
    const noticePlan = opts.noticePlan === undefined ? await captureNativeNoticePlan(
      this.store.getSettings().notifyMode,
      this.store.getNotificationEpoch(),
      opts.conversationId,
      submittedAt,
      opts.studioScope,
    ) : opts.noticePlan;
    if (this.client.getBaseUrl() !== comfyUrl)
      throw new Error(
        "ComfyUI endpoint changed before submission; no prompt was sent.",
      );
    const job: ComfyJob = {
      id: jobId,
      ...(noticePlan ? { noticePlan } : {}),
      comfyUrl,
      promptId,
      clientId,
      pendingPromptAck: true,
      conversationId: opts.conversationId,
      studioScope: opts.studioScope,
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
      outputNodes: opts.outputNodes,
      outputs: [],
      createdAt: submittedAt,
      requeuedFromJobId: opts.requeuedFromJobId,
    };

    // Save job BEFORE POST /prompt so ultra-fast WS execution events always correlate cleanly!
    this.store.saveJob(job);
    this.emit("job_updated", job);

    try {
      const res = await this.client.queuePrompt(opts.prompt, {
        clientId,
        promptId,
        outputNodes: opts.outputNodes,
        front: opts.front,
        catalog,
        extraData: {
          agy_job_id: jobId,
          ...(opts.conversationId
            ? { agy_conversation_id: opts.conversationId }
            : {}),
        },
      });
      // Never replace a WS terminal/progress update with the original queued POST snapshot.
      const latest = this.store.acknowledgePrompt(job, res.prompt_id, promptIssues(res.node_errors));
      if (!latest)
        throw Error("设备返回的任务 ID 无法唯一关联；请按插件任务 ID 核实。");
      this.replayEarly(latest);
      if (res.prompt_id !== promptId) await this.reconcileSingleJob(job.id);
      // ComfyUI's `number` is a monotonically assigned queue key, not the current position.
      return this.store.getJob(job.id) || latest;
    } catch (err: any) {
      const live = this.store.getJob(job.id) || job;
      if (isTerminal(live.status) || !live.pendingPromptAck) return live;
      if ([400, 401, 403, 404, 405, 413, 415, 422].includes(err?.status)) {
        live.submissionStatus = "rejected";
        live.submissionIssues = promptIssues(err?.body?.node_errors);
        this.finalizeError(live, { message: String(err.message).slice(0, 1600) });
        return this.store.getJob(job.id) || live;
      }
      // Network failures can happen after a successful POST. Preserve the ID for
      // recovery/wait and never re-submit automatically or report definite failure.
      if (live.status === "queued") {
        live.status = "unresolved";
        live.progress = {
          ...live.progress,
          label: "提交回执不确定，正在核对设备任务 ID；请勿重新提交。",
        };
        this.persistAndNotify(live);
      }
      this.watchMissingAck(live);
      return this.store.getJob(job.id) || live;
    }
  }

  async waitForJob(
    jobId: string,
    options: WaitJobOptions = {},
  ): Promise<ComfyJob> {
    this.store.syncIfModifiedExternally();
    let existing = this.store.getJob(jobId);
    if (!existing) {
      throw new Error(`Job "${jobId}" not found.`);
    }
    if (existing.status === "unresolved") {
      await this.reconcileSingleJob(jobId);
      existing = this.store.getJob(jobId) || existing;
      if (existing.status === "unresolved") return existing;
    }
    if (existing.historySignalAt) this.recoverEnd(existing);
    if (isTerminal(existing.status)) {
      return existing;
    }

    const timeoutMs =
      options.timeoutMs ?? this.store.getSettings().defaultTimeoutSec * 1000;

    return new Promise<ComfyJob>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      let reconcileSafetyTimer: NodeJS.Timeout | null = null;

      let watch: fs.FSWatcher | undefined;
      const cleanup = () => {
        watch?.close();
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
        reject(
          new Error(
            `Wait aborted for job ${jobId} (the ComfyUI task may still run in background).`,
          ),
        );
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

      try {
        watch = fs.watch(this.store.paths.dataDir, (_event, file) => {
          if (
            file &&
            String(file) !== path.basename(this.store.paths.storeFile)
          )
            return;
          this.store.syncIfModifiedExternally();
          const updated = this.store.getJob(jobId);
          if (
            updated &&
            (isTerminal(updated.status) || updated.status === "unresolved")
          )
            onDoneListener(updated);
        });
        watch.on("error", () => watch?.close());
      } catch {
        /* WS and bounded history reconciliation remain available */
      }

      // Trigger one async queue/history reconciliation check in case job already completed between calls
      reconcileSafetyTimer = setTimeout(() => {
        void this.reconcileSingleJob(jobId);
      }, 150);
    });
  }

  async attachExternalJob(promptId: string, studioScope: string, name?: string): Promise<ComfyJob> {
    if (!studioScope || !/^[A-Za-z0-9_-]{8,128}$/.test(promptId)) throw Error("需要当前会话以及有效的 ComfyUI prompt_id。");
    const endpoint = this.client.getBaseUrl();
    const assertEndpoint = () => {
      if (this.client.getBaseUrl() !== endpoint) throw Error("ComfyUI 连接已切换，任务未登记。");
    };
    this.store.syncIfModifiedExternally();
    const known = this.store.getJobByPromptId(promptId, endpoint);
    if (known) {
      if (known.studioScope !== studioScope) throw Error("此 prompt_id 已关联到其他上下文。");
      await this.reconcileSingleJob(known.id);
      return this.store.getJob(known.id) || known;
    }

    const queue = await this.client.getQueue();
    const running = queue.queue_running?.find(row => row[1] === promptId);
    const pending = [...(queue.queue_pending || [])].sort((a, b) => Number(a[0]) - Number(b[0]));
    const rank = pending.findIndex(row => row[1] === promptId);
    const history = running || rank >= 0 ? undefined : (await this.client.getHistory(promptId))[promptId];
    assertEndpoint();
    if (!running && rank < 0 && !history) throw Error("在当前设备队列和历史中找不到此 prompt_id。");
    const row = running || pending[rank] || history?.prompt;
    if (Array.isArray(row) && row[1] !== promptId) throw Error("设备未能证实该 prompt_id。");
    const meta = row?.[3] as { client_id?: unknown } | undefined;
    const clientId = typeof meta?.client_id === "string" ? meta.client_id : "";
    const status = running ? "running" : rank >= 0 ? "queued" : "unresolved";
    const newJob = this.store.adoptExternalJob({
      id: `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
      origin: "external", comfyUrl: endpoint, promptId, clientId, studioScope, status, mode: "async",
      workflowName: name || "外部 ComfyUI 任务", outputs: [], createdAt: new Date().toISOString(),
      progress: { percent: 0, isDeterminate: false, label: "已关联外部任务",
        queuePosition: rank >= 0 ? rank + 1 : undefined },
    });
    this.emit("job_updated", newJob);
    if (history) await this.reconcileSingleJob(newJob.id);
    return this.store.getJob(newJob.id) || newJob;
  }

  async cancelJob(jobId: string, confirmExternal = false): Promise<ComfyJob> {
    const job = this.store.getJob(jobId);
    if (!job) {
      throw new Error(`Job "${jobId}" not found.`);
    }
    if (job.origin === "external" && !confirmExternal) throw Error("取消外部任务需要明确确认。");
    if (isTerminal(job.status)) {
      return job;
    }

    if (!this.current(job))
      throw new Error(
        "Switch back to this job's original ComfyUI endpoint before canceling.",
      );
    const res = await this.client.cancelPrompt(job.promptId);
    // Queue removal races with normal completion. Current history always wins.
    await this.reconcileSingleJob(job.id);
    const live = this.store.getJob(job.id) || job;
    if (isTerminal(live.status)) return live;
    if (res.action === "not_found") return live;
    if (res.action === "deleted_pending") {
      const q = await this.client.getQueue();
      if (
        q.queue_running?.some((row) => row[1] === job.promptId) ||
        q.queue_pending?.some((row) => row[1] === job.promptId)
      )
        return live;
    }
    if (res.action === "interrupted_running") {
      // /interrupt is a request, not proof that the runner stopped.
      for (const delay of [0, 30, 100, 250]) {
        await new Promise((r) => setTimeout(r, delay));
        await this.reconcileSingleJob(job.id);
        const fresh = this.store.getJob(job.id) || live;
        if (isTerminal(fresh.status)) return fresh;
      }
      return this.store.getJob(job.id) || live;
    }

    logger.info("job-manager", `Canceled job ${job.id} (${res.action})`);
    this.finalizeCanceled(live, `Canceled (${res.action})`);
    return this.store.getJob(live.id) || live;
  }

  async retryJob(
    jobId: string,
    overrideConversationId?: string,
    options: { reservedJobId?: string; studioScope?: string } = {},
  ): Promise<ComfyJob> {
    const prev = this.store.getJob(jobId);
    if (!prev) {
      throw new Error(`Job "${jobId}" not found.`);
    }
    if (
      prev.studioScope &&
      options.studioScope &&
      prev.studioScope !== options.studioScope
    )
      throw Error("当前工作室无权重试此任务。");
    if (!isTerminal(prev.status))
      throw new Error(
        "Cannot retry a non-terminal job: wait for confirmation or cancel it first.",
      );
    if (!this.current(prev))
      throw new Error(
        "Switch back to the original ComfyUI endpoint before retrying.",
      );
    if (!prev.promptGraph) {
      throw new Error(`Job "${jobId}" has no stored promptGraph to retry.`);
    }
    return this.submitWorkflow({
      prompt: structuredClone(prev.promptGraph),
      workflowId: prev.workflowId,
      workflowName: prev.workflowName,
      mode: prev.mode,
      conversationId: overrideConversationId || prev.conversationId,
      studioScope: prev.studioScope ?? options.studioScope,
      reservedJobId: options.reservedJobId,
      paramsUsed: prev.paramsUsed,
      requeuedFromJobId: prev.id,
      outputNodes: prev.outputNodes,
      endpoint: prev.comfyUrl,
    });
  }

  async reconcileActiveJobs(
    options: { includeUnresolved?: boolean } = {},
  ): Promise<void> {
    if (this.activeReconcilePromise) {
      return this.activeReconcilePromise;
    }
    this.activeReconcilePromise = (async () => {
      this.store.syncIfModifiedExternally();
      const endpoint = this.client.getBaseUrl();
      // Resume per-job watchers after process restart. An already expired/unresolved
      // job receives at most one check on explicit recovery, never a new timer loop.
      const jobs = this.store.listJobs().filter((j) => this.current(j));
      for (const job of jobs) {
        if (job.pendingPromptAck && !isTerminal(job.status))
          this.watchMissingAck(job);
        if (job.status === "unresolved" && options.includeUnresolved)
          await this.reconcileSingleJob(job.id);
        else if (job.historySignalAt && !isTerminal(job.status))
          this.recoverEnd(job);
      }
      const observed = this.store
        .listJobs()
        .filter(
          (j) =>
            this.current(j) &&
            !j.historySignalAt &&
            !isTerminal(j.status) &&
            j.status !== "unresolved",
        )
        .map((j) => ({
          id: j.id,
          revision: j.revision ?? 0,
          promptId: j.promptId,
          comfyUrl: j.comfyUrl,
        }));
      if (!observed.length) return;

      let queue;
      try {
        queue = await this.client.getQueue();
      } catch {
        return; // server offline
      }

      const runningIds = new Set(
        (queue.queue_running || []).map((q) => String(q?.[1] || "")),
      );
      const pendingOrder = new Map<string, number>();
      (queue.queue_pending || []).forEach((q, idx) => {
        if (q?.[1]) pendingOrder.set(String(q[1]), idx + 1);
      });

      for (const before of observed) {
        if (this.client.getBaseUrl() !== endpoint) return;
        this.store.syncIfModifiedExternally();
        const live = this.store.getJob(before.id);
        if (
          !live ||
          !this.current(live) ||
          isTerminal(live.status) ||
          (live.revision ?? 0) !== before.revision ||
          live.promptId !== before.promptId ||
          live.comfyUrl !== before.comfyUrl
        )
          continue;
        // Clone before mutation; stale observations must not even alter an in-memory object.
        const job = { ...live };
        if (runningIds.has(job.promptId)) {
          if (job.status !== "running") {
            job.status = "running";
            job.startedAt = job.startedAt || new Date().toISOString();
            job.progress = {
              ...job.progress,
              queuePosition: 0,
              label: "执行恢复中...",
            };
            this.persistAndNotify(job, before);
          }
          continue;
        }
        if (pendingOrder.has(job.promptId)) {
          const pos = pendingOrder.get(job.promptId)!;
          if (job.status !== "queued" || job.progress.queuePosition !== pos) {
            job.status = "queued";
            job.progress = {
              ...job.progress,
              queuePosition: pos,
              label: `排队中 (第 ${pos} 位)`,
            };
            this.persistAndNotify(job, before);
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

  async reconcileSingleJob(
    jobId: string,
    ackAlreadyChecked = false,
  ): Promise<void> {
    this.store.syncIfModifiedExternally();
    const before = this.store.getJob(jobId);
    if (
      !ackAlreadyChecked &&
      before?.pendingPromptAck &&
      !isTerminal(before.status)
    )
      await this.verifyAck(before);
    const job = this.store.getJob(jobId);
    if (!job) return;
    if (isTerminal(job.status)) {
      this.resolveWaiters(job);
      return;
    }
    if (!this.current(job)) return;

    try {
      const history = await this.client.getHistory(job.promptId);
      const entry = history?.[job.promptId];
      if (!entry) {
        if (job.origin === "external" && this.current(job)) {
          const observed = {revision: job.revision ?? 0, promptId: job.promptId, comfyUrl: job.comfyUrl};
          const queue = await this.client.getQueue();
          if (!this.current(job)) return;
          const running = queue.queue_running?.some(row => row[1] === job.promptId);
          const pending = [...(queue.queue_pending || [])].sort((a,b) => Number(a[0]) - Number(b[0]));
          const rank = pending.findIndex(row => row[1] === job.promptId);
          if (running && job.status !== "running") {
            this.persistAndNotify({...job, status:"running", startedAt:job.startedAt || new Date().toISOString(),
              progress:{...job.progress, queuePosition:0, label:"外部任务正在运行"}}, observed);
          } else if (!running && rank >= 0 && (job.status !== "queued" || job.progress.queuePosition !== rank + 1)) {
            this.persistAndNotify({...job, status:"queued", progress:{...job.progress, queuePosition:rank+1, label:"外部任务排队中"}}, observed);
          }
        }
        return;
      }
      const row = entry.prompt;
      const meta = Array.isArray(row) ? row[3] : undefined;
      if (
        (Array.isArray(row) && row[1] && row[1] !== job.promptId) ||
        (job.origin !== "external" && meta?.agy_job_id && meta.agy_job_id !== job.id) ||
        (meta?.client_id && meta.client_id !== job.clientId)
      )
        return;

      const statusStr = String(entry?.status?.status_str || "");
      if (!this.current(job)) return;
      const messages = Array.isArray(entry?.status?.messages)
        ? entry.status.messages
        : [];
      if (
        messages.some(
          (m: any) => Array.isArray(m) && m[0] === "execution_interrupted",
        )
      ) {
        this.finalizeCanceled(job, "ComfyUI execution interrupted (history)");
        return;
      }
      if (statusStr === "error") {
        const msgs = Array.isArray(entry?.status?.messages)
          ? entry.status.messages
          : [];
        const errTuple = msgs.find(
          (m: any) => Array.isArray(m) && m[0] === "execution_error",
        );
        const errPayload = (errTuple?.[1] || {}) as Record<string, any>;
        this.finalizeError(job, {
          message: String(
            errPayload.exception_message || "Execution failed (from history)",
          ),
          nodeId: errPayload.node_id ? String(errPayload.node_id) : undefined,
          nodeType: errPayload.node_type
            ? String(errPayload.node_type)
            : undefined,
          exceptionType: errPayload.exception_type
            ? String(errPayload.exception_type)
            : undefined,
        });
        return;
      }

      if (
        entry?.status?.completed ||
        statusStr === "success" ||
        (!entry.status && entry.outputs)
      ) {
        await this.handlePromptSuccess(job.promptId, entry);
      }
    } catch {
      // ignore if ComfyUI unreachable during reconcile
    }
  }

  private async handlePromptSuccess(
    promptId: string,
    history?: any,
  ): Promise<void> {
    const prior = this.completing.get(promptId);
    if (prior) return prior;
    const pending = this.complete(promptId, history).finally(() =>
      this.completing.delete(promptId),
    );
    this.completing.set(promptId, pending);
    return pending;
  }
  private async complete(
    promptId: string,
    preloadedHistoryEntry?: any,
  ): Promise<void> {
    const job = this.find(promptId);
    if (!job || isTerminal(job.status)) return;

    const entry = preloadedHistoryEntry;
    if (!entry || !this.current(job)) return;
    const latest = this.store.getJob(job.id);
    if (latest && isTerminal(latest.status)) {
      this.resolveWaiters(latest);
      return;
    }
    if (
      entry.status &&
      !entry.status.completed &&
      entry.status.status_str !== "success"
    ) {
      if (entry.status.status_str === "error")
        await this.reconcileSingleJob(job.id);
      return;
    }

    const refs = entry?.outputs
      ? extractMediaRefsFromOutputMap(entry.outputs)
      : [];
    const savedOutputs: JobOutputMedia[] = [];
    const assets: AssetRecord[] = [];
    const jobOutputDir = assertPathAuthorized(
      path.join(this.store.paths.outputsDir, job.id),
      [this.store.paths.outputsDir],
    );
    fs.mkdirSync(jobOutputDir, { recursive: true });

    const modelSummary = inferModelSummary(job.promptGraph);
    const results: Array<{ mediaItem: JobOutputMedia; assetRecord: AssetRecord } | null> =
      new Array(refs.length).fill(null);
    const now = new Date().toISOString();

    let nextIdx = 0;
    const workerCount = Math.min(4, Math.max(1, refs.length));
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        for (;;) {
          const idx = nextIdx++;
          if (idx >= refs.length) break;
          const ref = refs[idx];
          let localPath: string | undefined;
          let mimeType = guessMimeType(ref.filename);
          let sizeBytes: number | undefined;

          try {
            if (!this.current(job)) return;
            const fetched = await this.client.viewMedia(ref);
            mimeType = fetched.mimeType || mimeType;
            sizeBytes = fetched.buffer.length;
            const safeName = path
              .basename(ref.filename)
              .replace(/[^\w.\-()]+/g, "_");
            const destName =
              refs.length > 1
                ? `${String(idx + 1).padStart(2, "0")}_${safeName}`
                : safeName;
            const dest = assertPathAuthorized(path.join(jobOutputDir, destName), [
              jobOutputDir,
            ]);
            atomicWriteFile(dest, fetched.buffer);
            localPath = dest;
          } catch (err: any) {
            logger.warn(
              "job-manager",
              `Could not download media ${ref.filename}: ${err?.message || err}`,
            );
          }

          const mediaItem: JobOutputMedia = {
            ...ref,
            id: `asset_${job.id}_${idx + 1}`,
            kind: ref.kind || guessMediaKind(ref.filename),
            mimeType,
            sizeBytes,
            localPath,
            createdAt: now,
          };

          const assetRecord: AssetRecord = {
            ...mediaItem,
            studioScope: job.studioScope,
            jobId: job.id,
            promptId: job.promptId,
            workflowId: job.workflowId,
            workflowName: job.workflowName,
            paramsSummary: job.paramsUsed,
            modelSummary,
            conversationId: job.conversationId,
          };
          results[idx] = { mediaItem, assetRecord };
        }
      }),
    );

    if (!this.current(job)) return;
    for (const item of results) {
      if (!item) continue;
      savedOutputs.push(item.mediaItem);
      assets.push(item.assetRecord);
    }

    if (entry?.outputs && typeof entry.outputs === "object") {
      for (const [nodeId, outObj] of Object.entries<any>(entry.outputs)) {
        const rawText = outObj?.text;
        const textVal = Array.isArray(rawText)
          ? rawText.map((x) => String(x ?? "")).filter(Boolean).join("\n")
          : typeof rawText === "string"
            ? rawText
            : "";
        if (textVal.trim()) {
          this.appendTextOutput(job, nodeId, textVal, false);
        }
      }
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

    this.commitTerminal(job, "job_completed", assets);
    this.store.pruneOldJobs(120);
  }

  private appendTextOutput(
    job: ComfyJob,
    nodeId: string,
    rawText: string,
    notify = true,
  ): void {
    const trimmed = String(rawText ?? "").slice(0, 8192);
    if (!trimmed) return;
    const nodeMeta = job.promptGraph?.[nodeId];
    const nodeTitle =
      (typeof nodeMeta?._meta?.title === "string" && nodeMeta._meta.title) ||
      (nodeMeta?.class_type ? String(nodeMeta.class_type) : undefined);
    const updatedAt = new Date().toISOString();
    const list = [...(job.textOutputs || [])];
    const existingIdx = list.findIndex((t) => t.nodeId === nodeId);
    const entry = { nodeId, ...(nodeTitle ? { nodeTitle } : {}), text: trimmed, updatedAt };
    if (existingIdx >= 0) {
      list[existingIdx] = entry;
    } else if (list.length < 20) {
      list.push(entry);
    } else {
      list.shift();
      list.push(entry);
    }
    job.textOutputs = list;
    if (notify) this.persistAndNotify(job);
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
    this.commitTerminal(job, "job_failed");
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
    this.commitTerminal(job, "job_canceled");
  }

  private commitTerminal(
    job: ComfyJob,
    event: string,
    assets: AssetRecord[] = [],
  ): void {
    this.clearRecovery(job.id);
    const ackTimer = this.ackTimers.get(job.id);
    if (ackTimer) {
      clearTimeout(ackTimer);
      this.ackTimers.delete(job.id);
    }
    delete job.pendingPromptAck;
    delete job.pendingAckSearchStoppedAt;
    const actual = this.store.finishJob(job, assets);
    this.emit("job_updated", actual);
    this.resolveWaiters(actual);
    if (actual === job) this.emit(event, actual);
  }

  private persistAndNotify(
    job: ComfyJob,
    observed?: { revision: number; promptId: string; comfyUrl?: string },
  ): void {
    const written = this.store.saveJob(job, observed);
    if (observed && !written) return;
    const actual = this.store.getJob(job.id) || job;
    this.emit("job_updated", actual);
    if (isTerminal(actual.status)) this.resolveWaiters(actual);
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

function promptIssues(value: unknown): ComfyJob["submissionIssues"] {
  if (!value || typeof value !== "object") return;
  const issues = Object.entries(value).flatMap(([nodeId, entry]) => {
    const errors = entry?.errors;
    if (!Array.isArray(errors)) return [];
    return errors.flatMap(error => typeof error?.message === "string" ? [{
      nodeId: nodeId.slice(0, 128),
      code: typeof error.type === "string" ? error.type.slice(0, 100) : undefined,
      message: String(error.message + (typeof error.details === "string" ? " · " + error.details : "")).slice(0, 450),
    }] : []);
  }).slice(0, 25);
  return issues.length ? issues : undefined;
}

export function isTerminal(status: ComfyJob["status"]): boolean {
  return status === "completed" || status === "failed" || status === "canceled";
}

export function extractMediaRefsFromOutputMap(
  outputs: Record<string, any>,
): ComfyMediaRef[] {
  const results: ComfyMediaRef[] = [];
  const seen = new Map<string, number>();

  for (const [nodeId, nodeOut] of Object.entries(outputs || {})) {
    if (!nodeOut || typeof nodeOut !== "object") continue;
    // Keep the original stable order/IDs for standard outputs, then discover typed
    // media in extension-specific collections (e.g. "files"/"results").
    const first = ["images", "gifs", "videos", "audio", "audios"];
    for (const field of [
      ...first,
      ...Object.keys(nodeOut).filter((k) => !first.includes(k)),
    ]) {
      const items = nodeOut[field];
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (
          !item ||
          typeof item !== "object" ||
          typeof (item as any).filename !== "string"
        )
          continue;
        const filename = String((item as any).filename);
        const subfolder = String((item as any).subfolder || "");
        if (!safePart(filename) || !safeSub(subfolder.replace(/\\/g, "/")))
          continue;
        const type = ((item as any).type || "output") as ComfyMediaRef["type"];
        if (!["temp", "output", "input"].includes(type)) continue;
        if (guessMediaKind(filename) === "unknown") continue;
        const key = JSON.stringify([
          type,
          subfolder.replace(/\\/g, "/"),
          filename,
        ]);
        const ix = seen.get(key);
        if (ix !== undefined) {
          const old = results[ix];
          if (old.nodeId !== nodeId) {
            old.nodeIds ??= [old.nodeId!];
            if (!old.nodeIds.includes(nodeId)) old.nodeIds.push(nodeId);
          }
          continue;
        }
        seen.set(key, results.length);
        results.push({
          filename,
          subfolder: subfolder.replace(/\\/g, "/"),
          type,
          nodeId,
          kind: guessMediaKind(filename),
          format:
            typeof (item as any).format === "string"
              ? (item as any).format
              : undefined,
        });
      }
    }
  }

  return results;
}

function inferModelSummary(
  promptGraph?: Record<string, any>,
): string | undefined {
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
