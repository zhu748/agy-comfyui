import { captureNativeNoticePlan } from "../scoped/service/classic-route.js";
import { assertNativeNodePolicy } from "../merged/node-policy.js";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import locks from "proper-lockfile";
import { ComfyClientError, ComfyQueueIdentityError, ComfyQueueMutationError, type ComfyClient, type ComfyQueueResponse } from "../comfyui/client.js";
import { pendingQueueOrder } from "../comfyui/queue-readback.js";
import type { ComfyWsEventMap, ComfyWsMonitor } from "../comfyui/ws-monitor.js";
import { coherentMediaFields, isObj, safePart, safeSub, STANDARD_MEDIA_COLLECTIONS } from "../scoped/engine/transport.js";
import { neededModelFoldersForGraph, planCatalogStamp, planNodeClasses, readModelFolders, workflowModelProblem } from "../workflows/device-evidence.js";
import {
  atomicWriteFile,
  assertPathAuthorized,
  getExtensionForMime,
  guessMediaKind,
  guessMimeType,
} from "../config/paths.js";
import { logger } from "../shared/logger.js";
import { watchDirectory } from "../shared/watch-directory.js";
import { terminalEvidence } from "../shared/terminal-evidence.js";
import { captureTextOutput, isTextOutputNodeId, type CapturedTextOutput } from "../shared/text-output.js";
import { mergeHistoryText, mergeJobText, newTextRetention } from "./text-retention.js";
import type {
  AssetRecord,
  ComfyJob,
  ComfyMediaRef,
  JobOutputMedia,
  JobProgress,
  RunMode,
} from "../shared/types.js";
import type { NativeNoticePlan } from "../shared/types.js";
import type { PluginStore } from "../store/store.js";

const MAX_STEP_PREVIEW_BYTES = 1024 * 1024;
const MAX_ARCHIVE_JOB_BYTES = 768 * 1024 * 1024;
const MAX_ARCHIVE_FILE_BYTES = 256 * 1024 * 1024;
const MAX_TERMINAL_OUTPUT_REFERENCES = 256;

function checkedArchiveDir(dir: string, root: string): fs.Stats {
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || assertPathAuthorized(dir, [root]) !== dir)
    throw Error("Archive directory no longer belongs to this job.");
  return st;
}

function sameFile(a: fs.Stats, b: fs.Stats) {
  return a.dev === b.dev && a.ino === b.ino;
}

type StagedOutput = {
  name: string; sizeBytes: number; mimeType: string; stat: fs.Stats;
};

function checkArchiveFile(file: string, expected: fs.Stats) {
  const named = fs.lstatSync(file);
  if (!named.isFile() || !sameFile(named, expected) || named.size !== expected.size)
    throw Error("Archive file was replaced during transfer.");
}

/** Private same-volume staging. Only closed, validated files reach 'ready'. */
class ArchiveStage {
  readonly work: string;
  readonly ready: string;
  readonly pending: string;
  private readonly identity: fs.Stats;
  private readonly readyIdentity: fs.Stats;
  private readonly pendingIdentity: fs.Stats;
  private published: Array<{ file: string; stat: fs.Stats }> = [];

  constructor(private readonly root: string) {
    checkedArchiveDir(root, root);
    this.work = fs.mkdtempSync(path.join(root, ".archive-"));
    this.identity = checkedArchiveDir(this.work, root);
    this.ready = path.join(this.work, "ready");
    this.pending = path.join(this.work, "pending");
    try {
      fs.mkdirSync(this.ready, { mode: 0o700 });
      fs.mkdirSync(this.pending, { mode: 0o700 });
      this.readyIdentity = checkedArchiveDir(this.ready, this.work);
      this.pendingIdentity = checkedArchiveDir(this.pending, this.work);
    } catch (error) {
      this.dispose(false);
      throw error;
    }
  }

  assertIntact() {
    if (
      !sameFile(this.identity, checkedArchiveDir(this.work, this.root)) ||
      !sameFile(this.pendingIdentity, checkedArchiveDir(this.pending, this.work)) ||
      !sameFile(this.readyIdentity, checkedArchiveDir(this.ready, this.work))
    )
      throw Error("Archive staging directory changed.");
  }

  /** Names and archive ownership stay compatible with the existing receipt reader. */
  publish(jobDir: string, files: StagedOutput[]): Map<string, string> {
    this.assertIntact();
    const result = new Map<string, string>();
    if (assertPathAuthorized(jobDir, [this.root]) !== jobDir)
      throw Error("Archive job path was redirected.");
    for (const { name, stat } of files) checkArchiveFile(path.join(this.ready, name), stat);
    if (!fs.existsSync(jobDir)) {
      fs.renameSync(this.ready, jobDir);
      for (const { name, stat } of files) {
        const file = path.join(jobDir, name);
        this.published.push({ file, stat });
        result.set(name, file);
      }
      return result;
    }
    checkedArchiveDir(jobDir, this.root);
    // Upgrades/crash recovery can leave an existing job directory. Never
    // replace an existing file: publish a uniquely named link when needed.
    const tag = `archive-${randomUUID().slice(0, 8)}-`;
    for (const { name, stat } of files) {
      const source = path.join(this.ready, name);
      let file = path.join(jobDir, name);
      try {
        fs.linkSync(source, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        file = path.join(jobDir, tag + name);
        fs.linkSync(source, file);
      }
      this.published.push({ file, stat });
      checkArchiveFile(file, stat);
      result.set(name, file);
    }
    return result;
  }

  dispose(keepPublished: boolean) {
    if (!keepPublished) {
      for (const { file, stat } of this.published) {
        try {
          if (assertPathAuthorized(file, [this.root]) === file && sameFile(stat, fs.lstatSync(file)))
            fs.unlinkSync(file);
        } catch { /* do not remove a replaced path */ }
      }
    }
    try {
      if (sameFile(this.identity, checkedArchiveDir(this.work, this.root)))
        fs.rmSync(this.work, { recursive: true, force: true });
    } catch { /* do not follow a replaced or removed directory */ }
  }
}

export interface SubmitJobOptions {
  verifiedCatalog?: Record<string, unknown>; // internal only, bound to the live client
  /** Immediate planned runs compare the catalog actually used for dispatch. */
  verifyCatalog?: (catalog: Record<string, unknown>) => void;
  /** Managed plans keep the inspected declarations for each entry across restarts. */
  expectedCatalogStamp?: string;
  studioScope?: string;
  /** Allocated by the local idempotency registry, never accepted straight from a caller. */
  reservedJobId?: string;
  /** Attached only by managed batch admission, not supplied by the MCP caller. */
  managedBatchId?: string;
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
  /** For immediate runs only: honored before dispatch, never cancels a live prompt. */
  signal?: AbortSignal;
  /** Internal managed-admission fence; never persisted or supplied by MCP. */
  beforeDispatch?: () => void;
  noticePlan?: NativeNoticePlan | null;
}

export interface WaitJobOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (job: ComfyJob) => void;
}

export class JobWaitTimeoutError extends Error {
  constructor(jobId: string, timeoutMs: number) {
    super(`Timed out waiting ${timeoutMs < 1000 ? timeoutMs + "ms" : Math.round(timeoutMs / 1000) + "s"} for job ${jobId}; task continues in background.`);
    this.name = "JobWaitTimeoutError";
  }
}

export class ExternalAttachSelectionError extends Error {
  constructor(readonly associatedJobId?: string) {
    super(associatedJobId ? "ComfyUI 连接已切换，已在原设备关联该任务；请回原设备核对。"
      : "ComfyUI 连接已切换，任务未登记。");
    this.name = "ExternalAttachSelectionError";
  }
}

export interface QueueMutationReceipt {
  requestStatus: "not_sent" | "unconfirmed" | "acknowledged" | "rejected" | "not_needed";
  verificationStatus: "not_checked" | "confirmed" | "still_active" | "inconclusive" | "failed";
  reason: "preflight_failed" | "endpoint_changed" | "request_aborted" | "submission_unresolved" | "queue_already_empty" |
    "write_unconfirmed" | "write_rejected" | "verification_failed" | "original_prompts_still_present" |
    "queue_readback_confirmed" | "target_already_terminal" | "target_not_in_queue" | "target_declined" |
    "target_terminal" | "target_still_active" | "target_not_verified" | "target_identity_conflict" | "pending_removal_observed" | "no_running_target";
  endpoint: string;
  jobId?: string;
  promptId?: string;
  diagnostic?: { phase: "preflight" | "write" | "verify"; message: string; httpStatus?: number };
}

export type JobReadbackReceipt =
  | { status: "observed"; source: "device_history" | "device_queue"; endpoint: string; observedStatus: ComfyJob["status"]; outputsPending?: true }
  | { status: "inconclusive"; reason: "prompt_not_observed" | "history_not_bound" | "history_outcome_unverified" | "terminal_outputs_not_verified" | "queue_snapshot_superseded" | "stale_pending_after_start"; endpoint: string }
  | { status: "not_checked"; reason: "job_not_found" | "original_device_not_selected" | "archived_terminal"; endpoint: string }
  | { status: "unavailable"; reason: "endpoint_changed" | "device_read_failed"; endpoint: string };

type TerminalRead = {
  selection?: AbortSignal;
  epoch: number;
  run: Promise<JobReadbackReceipt>;
  controller: AbortController;
  readers: number;
};

type MutationTarget = Pick<QueueMutationReceipt, "endpoint" | "jobId" | "promptId">;
type InterruptResult = {
  interruptedJobId?: string;
  interruptedExternalPromptId?: string;
  targetStatus?: "completed" | "failed" | "canceled";
  receipt: QueueMutationReceipt;
  error?: unknown;
};
type JobObservation = { revision: number; promptId: string; comfyUrl?: string };
const observation = (job: ComfyJob): JobObservation => ({
  revision: job.revision ?? 0, promptId: job.promptId, comfyUrl: job.comfyUrl,
});
const matchesObservation = (job: ComfyJob, before: JobObservation) =>
  (job.revision ?? 0) === before.revision && job.promptId === before.promptId && job.comfyUrl === before.comfyUrl;

function mutationDiagnostic(phase: "preflight" | "write" | "verify", error: unknown): QueueMutationReceipt["diagnostic"] {
  // The real exception is kept internally. A read or proxy body can include
  // device data; diagnostics exported to MCP must never serialize that body.
  const httpStatus = error instanceof ComfyClientError ? error.status ??
    (error.cause instanceof ComfyClientError ? error.cause.status : undefined) : undefined;
  const message = phase === "preflight" ? "ComfyUI preflight did not complete." : phase === "write"
    ? "ComfyUI did not confirm the queue request." : "The result could not be verified against ComfyUI.";
  return { phase, message, ...(httpStatus !== undefined ? { httpStatus } : {}) };
}

function mutationWriteFailure(target: MutationTarget, error: unknown): QueueMutationReceipt {
  const requestStatus = error instanceof ComfyQueueMutationError ? error.requestStatus : "unconfirmed";
  return { ...target, requestStatus, verificationStatus: "not_checked",
    reason: error instanceof ComfyQueueIdentityError ? "target_identity_conflict" :
      requestStatus === "not_sent" ? "preflight_failed" : requestStatus === "rejected" ? "write_rejected" : "write_unconfirmed",
    diagnostic: mutationDiagnostic(requestStatus === "not_sent" ? "preflight" : "write", error) };
}

function verificationFailure(target: MutationTarget, requestStatus: QueueMutationReceipt["requestStatus"], error: unknown,
  reason: "endpoint_changed" | "verification_failed" = "verification_failed"): QueueMutationReceipt {
  return { ...target, requestStatus, verificationStatus: "failed", reason, diagnostic: mutationDiagnostic("verify", error) };
}

// For a single bound device prompt, a cached queue row cannot undo a
// previously observed start. Keep the marker even on older issue records
// that were already downgraded to queued/unresolved by stale readback.
function witnessedRunning(job: ComfyJob) {
  return job.status === "running" || !!job.startedAt;
}

function queueIds(rows: ComfyQueueResponse["queue_pending"]) {
  return rows.flatMap(row => typeof row?.[1] === "string" && row[1] ? [row[1]] : []);
}

function terminalHistory(entry: any, promptId: string) {
  const evidence = terminalEvidence(entry?.status, promptId);
  if (!evidence) return;
  const outputs = entry?.outputs;
  // Keep history recoverable while standard media fields or their
  // descriptors are still incomplete.
  const outputMap = isObj(outputs) && Object.values(outputs).every(value => isObj(value) &&
    coherentMediaFields(value, { allowImplicitOutputType: true, maxItems: Infinity })) ? outputs : undefined;
  const status = evidence.outcome ?? (!entry?.status && outputMap ? 'completed' as const : undefined);
  return { status, error: evidence.error, outputMap };
}

function canRecoverTerminalOutputs(job: ComfyJob) {
  return job.origin !== "external" && !job.archiveIndexOnly && !job.comfyEndpointInferred &&
    !!job.comfyUrl && !!job.clientId && !job.pendingPromptAck && job.submissionStatus !== "rejected";
}

function nativeNodeCount(progress: JobProgress, totalNodes: number | undefined, finished: number, newlyCached?: number) {
  const previous = progress.nativeNodeCountEvidence;
  const withinGraph = (n: number | undefined): n is number =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && (totalNodes === undefined || n <= totalNodes);
  const cached = newlyCached ?? (withinGraph(previous?.cached) ? previous.cached : undefined);
  // A narrower frame need not repeat previously witnessed nodes. Cache,
  // finished and prior samples can overlap: retain their greatest proven
  // lower bound, never sum them or seed from unverified historical counters.
  const processed = Math.max(finished, cached ?? 0, withinGraph(previous?.processed) ? previous.processed : 0);
  return { totalNodes, cachedNodeCount: cached, executedNodeCount: processed,
    nativeNodeCountEvidence: { cached, processed } };
}

interface JobWaiter {
  done: (job: ComfyJob) => void;
  progress?: (job: ComfyJob) => void;
}

interface JobWaitCheck {
  controller: AbortController;
  timer?: NodeJS.Timeout;
  verifyUnresolved: boolean;
  advance?: () => void;
}

type NativeDrainRead = {
  controller: AbortController;
  signal: AbortSignal;
  endpoint: string;
  epoch: number;
  pending: Pick<ComfyJob, "id" | "promptId" | "clientId" | "studioScope">[];
  next: number;
  seen: Set<string>;
  active: number;
};

export class JobManager extends EventEmitter {
  private waiters = new Map<string, Set<JobWaiter>>();
  private waitChecks = new Map<string, JobWaitCheck>();
  private activeReconcile?: {
    endpoint: string;
    selection?: AbortSignal;
    epoch: number;
    task: Promise<void>;
  };
  private unresolvedReconcile?: {
    selection?: AbortSignal;
    epoch: number;
    endpoint: string;
    task: Promise<void>;
    includesUnresolved: boolean;
    followUp?: Promise<void>;
  };
  private unresolvedCursor = 0;
  private boundHandlers = false;
  private completing = new Map<string, Promise<void>>();
  private terminalReads = new Map<string, TerminalRead>();
  private archiving = new Map<string, AbortController>();
  private recoveries = new Map<
    string,
    { timer?: NodeJS.Timeout; step: number }
  >();
  private static readonly historyWindowMs = 120_000;

  private static hasOpenAckWindow(job: ComfyJob, now = Date.now()): boolean {
    return !!job.pendingPromptAck && !job.pendingAckSearchStoppedAt &&
      !isTerminal(job.status) && now - Date.parse(job.createdAt) < JobManager.historyWindowMs;
  }

  /** A peer may have written a prompt reservation after this monitor started,
   * then exited before its POST acknowledgement or recovery timer. Adopt only
   * the bounded read-only recovery for that reservation; never repeat a POST. */
  resumePendingAcknowledgements(): void {
    const now = Date.now();
    for (const job of this.store.listJobs()) {
      if (this.current(job) && JobManager.hasOpenAckWindow(job, now))
        this.watchMissingAck(job);
    }
  }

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
        if (this.recoveries.get(job.id) !== tracker) return;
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
  // Background reads belong to a monitor run, not just a URL. Stopping
  // and restarting on the same device must not leave the previous run's
  // queue/history bodies alive. This signal never controls a mutation.
  private recoveryLifecycle = new AbortController();

  private observationSignal(selection = this.client.getEndpointSignal?.()) {
    const run = this.recoveryLifecycle.signal;
    return selection ? AbortSignal.any([selection, run]) : run;
  }
  private early = new Map<
    string,
    { at: number; endpoint: string; events: Array<[string, any]> }
  >();
  private ackTimers = new Map<string, NodeJS.Timeout>();
  private ownPendingPosts = new Set<string>();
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
        !known.comfyEndpointInferred &&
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
    } else if (type === "execution_error") {
      // A legacy server can mint its own ID and fail before acknowledging
      // the POST. Keep compact diagnostics until that ID is proven ours.
      const clip = (s: unknown, limit: number) =>
        typeof s === "string" ? s.slice(0, limit) : undefined;
      slot.events.push([type, {
        promptId: pid,
        nodeId: clip(ev.nodeId, 128),
        nodeType: clip(ev.nodeType, 160),
        exceptionType: clip(ev.exceptionType, 160),
        exceptionMessage: clip(ev.exceptionMessage, 1600),
      }]);
    } else if (type === "executed" || type === "text_output") {
      if (!isTextOutputNodeId(ev.nodeId)) return;
      const mediaKeys = type === "executed" ? observedMediaKeys(ev.nodeId, ev.output) : [];
      const captured = captureTextOutput(type === "executed" ? ev.output?.text : ev.text,
        { sourceTruncated: ev.sourceTruncated });
      if (captured || mediaKeys.length)
        slot.events.push(["captured_output", { promptId: pid, nodeId: ev.nodeId, captured, mediaKeys }]);
    }
    if (slot.events.length > 12) slot.events.shift();
    this.early.set(pid, slot);
    while (this.early.size > 12)
      this.early.delete(this.early.keys().next().value!);
  }
  private replayEarly(j: ComfyJob) {
    const slot = this.early.get(j.promptId);
    if (!slot || slot.endpoint !== j.comfyUrl || Date.now() - slot.at > 125000)
      return;
    this.early.delete(j.promptId);
    for (const [type, ev] of slot.events) {
      if (type === "captured_output") {
        if (ev.mediaKeys.length) this.recordObservedMedia(ev.promptId, ev.nodeId, ev.mediaKeys);
        if (ev.captured) this.recordLiveText(ev.promptId, ev.nodeId, ev.captured);
      } else this.ws.emit(type, ev);
    }
    if (this.externalExecution?.promptId === j.promptId)
      this.externalExecution = null;
  }
  private verifyAck(j: ComfyJob): Promise<void> {
    if (!j.pendingPromptAck || !this.current(j) || isTerminal(j.status))
      return Promise.resolve();
    const old = this.matching.get(j.id);
    if (old) return old;
    const task = this.matchAck(j).finally(() => {
      if (this.matching.get(j.id) === task) this.matching.delete(j.id);
    });
    this.matching.set(j.id, task);
    return task;
  }
  private async matchAck(j: ComfyJob, request?: AbortSignal) {
    // Only use device rows that name BOTH the original local reservation and client.
    // A neighboring job's time, position, name, or identical graph is not proof.
    const matches = (row: unknown, pid: string) => provesNativePrompt(j, row, pid);
    const epoch = this.identityEpoch;
    const selection = this.client.getEndpointSignal?.();
    const lifetime = this.observationSignal(selection);
    const signal = request ? AbortSignal.any([request, lifetime]) : lifetime;
    const sameTarget = () => !signal.aborted && epoch === this.identityEpoch && this.current(j);
    const candidates = new Set<string>();
    try {
      const q = await this.client.getQueue(signal);
      if (!sameTarget()) return;
      const seen = new Set<string>(), duplicates = new Set<string>();
      for (const rows of [q.queue_running, q.queue_pending]) for (const row of rows ?? []) {
        const pid = row[1];
        if (seen.has(pid)) duplicates.add(pid);
        seen.add(pid);
        if (matches(row, pid)) candidates.add(pid);
      }
      // Conflicting queue rows are not a unique acknowledgement, even if
      // just one of them happens to carry our request marker.
      if ([...candidates].some(pid => duplicates.has(pid))) return;
    } catch {
      /* queue can be empty/offline even though exact history was written */
    }
    if (!sameTarget()) return;
    if (!candidates.size) {
      const ids = [...this.early]
        .filter(
          ([, s]) => s.endpoint === j.comfyUrl && Date.now() - s.at < 125000,
        )
        .slice(-8);
      await Promise.all(
        ids.map(async ([pid]) => {
          try {
            const h = (await this.client.getHistory(pid, undefined, signal))?.[pid];
            if (matches(h?.prompt, pid)) candidates.add(pid);
          } catch {
            /* no proof */
          }
        }),
      );
    }
    if (
      candidates.size !== 1 ||
      !sameTarget()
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
      this.ownPendingPosts.has(job.id) ||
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
      try {
        await this.verifyAck(live);
        if (epoch !== this.identityEpoch || !this.current(live)) return;
        // The original client-minted UUID may have completed while this process was
        // closed. Probe only that exact record; never scan the device's history.
        await this.reconcileSingleJob(job.id, true);
      } catch (error) {
        if (epoch !== this.identityEpoch || !this.current(live)) return;
        logger.warn("job-manager", "Acknowledgement recovery could not persist evidence: " + String(error));
      }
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
        this.expireMissingAck(last);
        return;
      }
      schedule(attempt + 1);
    };
    const schedule = (n: number) => {
      const delay = [0, 150, 450, 1100, 2500, 5000, 10000][Math.min(n, 6)];
      const t = setTimeout(() => {
        // Keep the slot during its HTTP read; a simultaneous peer-store
        // event must not start a second recovery loop for this reservation.
        void tick(n).catch(() => {}).finally(() => {
          if (this.ackTimers.get(job.id) === t) this.ackTimers.delete(job.id);
        });
      }, delay);
      t.unref();
      this.ackTimers.set(job.id, t);
    };
    schedule(0);
  }

  private expireMissingAck(last: ComfyJob) {
    if (!last.pendingPromptAck || last.pendingAckSearchStoppedAt || isTerminal(last.status)) return;
    this.persistAndNotify(
      {
        ...last,
        status: "unresolved",
        pendingAckSearchStoppedAt: new Date().toISOString(),
        progress: {
          ...last.progress,
          isDeterminate: false,
          percent: null,
          label: "设备未确认本次提交，后台查找已停止；请在原设备按此任务 ID 核实，勿重新提交。",
        },
      },
      observation(last),
    );
    const now = this.store.getJob(last.id);
    if (now?.status === "unresolved") this.resolveWaiters(now);
  }
  private current(job: ComfyJob): boolean {
    return !job.comfyUrl || job.comfyUrl === this.client.getBaseUrl();
  }
  private find(promptId: string, includeInferred = false) {
    this.store.syncIfModifiedExternally();
    const job = this.store.getJobByPromptId(promptId, this.client.getBaseUrl());
    // A WS frame carries a prompt ID, not the original client/reservation
    // markers needed to bind a job whose endpoint came from current settings.
    return job && this.current(job) && (includeInferred || !job.comfyEndpointInferred) ? job : undefined;
  }
  private queueStatusRevision = 0;
  private externalRefresh?: { epoch: number; selection?: AbortSignal; dirty: boolean };
  private queueRemaining?: number;
  private queueDrain?: NativeDrainRead;

  private resetQueueDrain() {
    this.queueDrain?.controller.abort();
    this.queueDrain = undefined;
    this.queueRemaining = undefined;
  }

  private onQueueCount(remaining: number) {
    const previous = this.queueRemaining;
    if (remaining > 0) this.resetQueueDrain();
    this.queueRemaining = remaining;
    if (remaining !== 0 || !previous || !this.ws.getStatus().connected) return;
    const controller = new AbortController();
    const selection = this.client.getEndpointSignal?.();
    const drain: NativeDrainRead = {
      controller, signal: selection ? AbortSignal.any([controller.signal, selection]) : controller.signal,
      endpoint: this.client.getBaseUrl(), epoch: this.identityEpoch, pending: [], next: 0, seen: new Set(), active: 0,
    };
    this.queueDrain = drain;
    this.store.syncIfModifiedExternally();
    for (const job of this.store.listJobs()) this.enqueueDrainRead(drain, job);
    this.advanceDrainReads(drain);
  }

  private drainCurrent(drain: NativeDrainRead) {
    return drain === this.queueDrain && !drain.signal.aborted && this.ws.getStatus().connected &&
      drain.epoch === this.identityEpoch && drain.endpoint === this.client.getBaseUrl();
  }

  private eligibleForDrain(job: ComfyJob, drain: NativeDrainRead) {
    return job.comfyUrl === drain.endpoint && canRecoverTerminalOutputs(job) &&
      !job.historySignalAt && !this.recoveries.has(job.id) &&
      (job.status === "queued" || job.status === "running");
  }

  private enqueueDrainRead(drain: NativeDrainRead, job: ComfyJob) {
    if (!this.eligibleForDrain(job, drain) || drain.seen.has(job.id)) return;
    drain.seen.add(job.id);
    drain.pending.push({ id: job.id, promptId: job.promptId, clientId: job.clientId, studioScope: job.studioScope });
  }

  // Queue idle is only a wakeup. A missing prompt is not proof of success,
  // deletion, or even absence on the original device. Depend on exact
  // client + reservation markers in terminal history, not the global count.
  private advanceDrainReads(drain: NativeDrainRead) {
    while (this.drainCurrent(drain) && drain.active < 4 && drain.next < drain.pending.length) {
      const original = drain.pending[drain.next++];
      drain.active++;
      const currentJob = () => {
        if (!this.drainCurrent(drain)) return;
        this.store.syncIfModifiedExternally();
        const live = this.store.getJob(original.id);
        if (live && live.promptId === original.promptId && live.clientId === original.clientId &&
            live.studioScope === original.studioScope && this.eligibleForDrain(live, drain)) return live;
      };
      const probe = async () => {
        if (!currentJob()) return;
        const result = await this.client.getHistory(original.promptId, undefined, drain.signal);
        const live = currentJob();
        if (!live) return;
        if (!Object.hasOwn(result, original.promptId)) return true;
        const entry = result[original.promptId];
        if (provesNativePrompt(live, entry.prompt, live.promptId))
          await this.reconcileHistoryEntry(live, entry);
      };
      void (async () => {
        if (!await probe()) return;
        // Exactly one grace read for devices that send idle just before
        // their history becomes available. A resumed queue cancels it.
        await pause(150, undefined, { signal: drain.signal, ref: false });
        await probe();
      })().catch(() => {}).finally(() => {
        drain.active--;
        this.advanceDrainReads(drain);
      });
    }
  }


  private refreshAdoptedJobs(): void {
    const selection = this.client.getEndpointSignal?.();
    const epoch = this.identityEpoch, endpoint = this.client.getBaseUrl();
    const previous = this.externalRefresh;
    if (previous?.epoch === epoch && previous.selection === selection) {
      previous.dirty = true;
      return;
    }
    const refresh = { epoch, selection, dirty: true };
    this.externalRefresh = refresh;
    const isCurrent = () => this.externalRefresh === refresh && !selection?.aborted &&
      epoch === this.identityEpoch && endpoint === this.client.getBaseUrl();
    void (async () => {
      try {
        while (isCurrent() && refresh.dirty) {
          refresh.dirty = false;
          this.store.syncIfModifiedExternally();
          if (!this.store.listJobs().some(job => job.origin === "external" && this.current(job) &&
            (job.status === "running" || job.status === "queued"))) return;
          const prior = this.activeReconcile;
          // Stock ComfyUI sends task-specific events to the submitting socket
          // only. The last broadcast may arrive while another read holds an
          // older snapshot; wait for that read and then start a fresh scan.
          if (prior?.epoch === epoch && prior.selection === selection && prior.endpoint === endpoint)
            await prior.task.catch(() => {});
          if (!isCurrent()) return;
          refresh.dirty = false;
          await this.reconcileActiveJobs().catch(() => {});
        }
      } finally {
        if (this.externalRefresh === refresh) this.externalRefresh = undefined;
      }
    })().catch(error => logger.warn("job-manager", "Adopted-job queue readback failed: " + String(error)));
  }
  private externalExecution:
    | import("../shared/types.js").ExternalExecutionSnapshot
    | null = null;

  constructor(
    private readonly store: PluginStore,
    private readonly client: ComfyClient,
    private readonly ws: ComfyWsMonitor,
    // Limits can be tightened internally without widening the safety boundary.
    private readonly archiveLimits: { jobBytes?: number; fileBytes?: number } = {},
  ) {
    super();
    this.bindWsEvents();
    this.on("job_updated", (updated: ComfyJob) => {
      for (const waiter of [...(this.waiters.get(updated.id) ?? [])]) {
        try {
          waiter.progress?.(updated);
        } catch (error) {
          // A host progress reporter is advisory, never part of committing the job.
          logger.warn("job-manager", "Job wait progress reporter failed: " + String(error));
        }
      }
    });
  }

  getExternalExecution():
    | import("../shared/types.js").ExternalExecutionSnapshot
    | null {
    return this.externalExecution ? { ...this.externalExecution } : null;
  }

  async clearPendingQueue(): Promise<{ clearedQueuedJobs: number }> {
    const result = await this.clearPendingQueueResult();
    if (result.error && result.receipt.requestStatus !== "acknowledged") throw result.error;
    return { clearedQueuedJobs: result.clearedQueuedJobs };
  }

  async clearPendingQueueWithReceipt(signal?: AbortSignal): Promise<{ clearedQueuedJobs: number; receipt: QueueMutationReceipt }> {
    const { clearedQueuedJobs, receipt } = await this.clearPendingQueueResult(signal);
    return { clearedQueuedJobs, receipt };
  }

  private async clearPendingQueueResult(signal?: AbortSignal): Promise<{ clearedQueuedJobs: number; receipt: QueueMutationReceipt; error?: unknown }> {
    const endpoint = this.client.getBaseUrl();
    const target = { endpoint };
    const connection = this.client.getEndpointSignal?.();
    const epoch = this.identityEpoch;
    const sameTarget = () => !connection?.aborted && endpoint === this.client.getBaseUrl() && epoch === this.identityEpoch;
    const assertBeforeDispatch = () => {
      if (!sameTarget()) throw Error("ComfyUI endpoint changed before queue clear; no clear request was sent.");
      signal?.throwIfAborted();
    };
    const pending = new Map<string, ComfyQueueResponse["queue_pending"][number] | null>();
    try {
      assertBeforeDispatch();
      const queue = await this.client.getQueue(signal);
      assertBeforeDispatch();
      for (const row of queue.queue_pending) pending.set(row[1], pending.has(row[1]) ? null : row);
      for (const row of queue.queue_running) if (pending.has(row[1])) pending.set(row[1], null);
    } catch (error) {
      return { clearedQueuedJobs: 0, error,
        receipt: { ...target, requestStatus: "not_sent", verificationStatus: "not_checked",
          reason: !sameTarget() ? "endpoint_changed" : signal?.aborted ? "request_aborted" : "preflight_failed",
          diagnostic: mutationDiagnostic("preflight", error) } };
    }
    if (!pending.size) return { clearedQueuedJobs: 0,
      receipt: { ...target, requestStatus: "not_needed", verificationStatus: "confirmed", reason: "queue_already_empty" } };
    try {
      await this.client.clearPendingQueue(assertBeforeDispatch, signal);
    } catch (error) {
      const receipt = mutationWriteFailure(target, error);
      if (receipt.requestStatus === "not_sent" && !sameTarget()) receipt.reason = "endpoint_changed";
      else if (receipt.requestStatus === "not_sent" && signal?.aborted) receipt.reason = "request_aborted";
      return { clearedQueuedJobs: 0, error, receipt };
    }
    let clearedQueuedJobs = 0;
    const requestStatus = "acknowledged";
    const assertSame = () => { if (!sameTarget()) throw Error("ComfyUI endpoint changed before clear readback."); };
    try {
      assertSame();
      // Capture a single post-write queue snapshot, then inspect exact
      // histories only for our original candidates that are no longer present.
      const queue = await this.client.getQueue();
      assertSame();
      const active = new Set([...queueIds(queue.queue_running), ...queueIds(queue.queue_pending)]);
      let incomplete = false;
      this.store.syncIfModifiedExternally();
      const jobs = this.store.listJobs().filter(j => !isTerminal(j.status));
      for (const job of jobs) {
        if (!this.current(job) || !pending.has(job.promptId) || active.has(job.promptId)) continue;
        const original = pending.get(job.promptId);
        if (!original || !matchesBoundPrompt(job, original) || job.pendingPromptAck) {
          incomplete = true;
          continue;
        }
        const before = observation(job);
        const history = await this.client.getHistory(job.promptId);
        assertSame();
        this.store.syncIfModifiedExternally();
        const live = this.store.getJob(job.id);
        if (!live || !matchesObservation(live, before)) {
          if (!live || !isTerminal(live.status)) incomplete = true;
          continue;
        }
        if (Object.hasOwn(history, job.promptId)) {
          await this.reconcileHistoryEntry(live, history[job.promptId]);
          if (!isTerminal(this.store.getJob(job.id)?.status ?? "unresolved")) incomplete = true;
          continue;
        }
        if (live.status !== "queued" || witnessedRunning(live)) { incomplete = true; continue; }
        if (this.finalizeCanceled({ ...live }, "已清空等待队列", before)) clearedQueuedJobs++;
        else if (!isTerminal(this.store.getJob(job.id)?.status ?? "unresolved")) incomplete = true;
      }
      assertSame();
      const originalStillActive = [...pending.keys()].some(id => active.has(id));
      const verificationStatus = originalStillActive ? "still_active" : incomplete ? "inconclusive" : "confirmed";
      const reason = originalStillActive ? "original_prompts_still_present" : incomplete ? "target_not_verified" : "queue_readback_confirmed";
      return { clearedQueuedJobs, receipt: { ...target, requestStatus, verificationStatus, reason } };
    } catch (error) {
      return { clearedQueuedJobs, error,
        receipt: verificationFailure(target, requestStatus, error, sameTarget() ? "verification_failed" : "endpoint_changed") };
    }
  }

  async interruptActive(): Promise<Omit<InterruptResult, "receipt" | "error">> {
    const {receipt: _receipt, error, ...result} = await this.interruptActiveResult();
    if (error) throw error;
    return result;
  }

  async interruptActiveWithReceipt(signal?: AbortSignal): Promise<Omit<InterruptResult, "error">> {
    const {error: _error, ...result} = await this.interruptActiveResult(signal);
    return result;
  }

  private async interruptActiveResult(signal?: AbortSignal): Promise<InterruptResult> {
    const endpoint = this.client.getBaseUrl();
    const connection = this.client.getEndpointSignal?.();
    const epoch = this.identityEpoch;
    const sameTarget = () => !connection?.aborted && endpoint === this.client.getBaseUrl() && epoch === this.identityEpoch;
    const assertBeforeDispatch = () => {
      if (!sameTarget()) throw Error("ComfyUI endpoint changed before interrupt; no interrupt request was sent.");
      signal?.throwIfAborted();
    };
    let promptId: string | undefined;
    let job: ComfyJob | undefined;
    try {
      assertBeforeDispatch();
      const queue = await this.client.getQueue(signal);
      assertBeforeDispatch();
      const row = queue.queue_running[0];
      if (queue.queue_running.length > 1 || (row && queue.queue_pending.some(candidate => candidate[1] === row[1])))
        throw new ComfyQueueIdentityError();
      promptId = row?.[1];
      if (promptId) {
        job = this.find(promptId, true);
        if (job && (!matchesBoundPrompt(job, row) || (job.pendingPromptAck && !provesNativePrompt(job, row, promptId))))
          throw new ComfyQueueIdentityError();
        // A previously terminal local record is not evidence for a different
        // execution now present under the same ID.
        if (job && isTerminal(job.status)) throw new ComfyQueueIdentityError();
      }
    } catch (error) {
      return {error, receipt:{endpoint,requestStatus:"not_sent",verificationStatus:"not_checked",
        reason:!sameTarget()?"endpoint_changed":signal?.aborted?"request_aborted":
          error instanceof ComfyQueueIdentityError?"target_identity_conflict":"preflight_failed",
        diagnostic:mutationDiagnostic("preflight",error)}};
    }
    if (!promptId) return {receipt:{endpoint,requestStatus:"not_needed",verificationStatus:"confirmed",reason:"no_running_target"}};
    const target = {endpoint,promptId};
    try {
      await this.client.interruptActive(promptId, assertBeforeDispatch, signal);
    } catch (error) {
      const receipt = mutationWriteFailure(target,error);
      if (receipt.requestStatus === "not_sent" && !sameTarget()) receipt.reason = "endpoint_changed";
      else if (receipt.requestStatus === "not_sent" && signal?.aborted) receipt.reason = "request_aborted";
      return {error,receipt};
    }
    try {
      if (!sameTarget()) throw Error("ComfyUI endpoint changed before interrupt readback.");
      const [queue, history] = await Promise.all([this.client.getQueue(),this.client.getHistory(promptId)]);
      if (!sameTarget()) throw Error("ComfyUI endpoint changed during interrupt readback.");
      const entry = history[promptId];
      if (job && entry) await this.reconcileHistoryEntry(job,entry);
      if (!sameTarget()) throw Error("ComfyUI endpoint changed during interrupt readback.");
      this.store.syncIfModifiedExternally();
      const observed = job ? this.store.getJob(job.id) : undefined;
      const exact = entry && (!Array.isArray(entry.prompt) || entry.prompt[1] === promptId) ? entry : undefined;
      const sameJob = observed && observed.promptId === promptId && observed.comfyUrl === job?.comfyUrl &&
        observed.studioScope === job?.studioScope && observed.clientId === job?.clientId && observed.origin === job?.origin;
      const status = sameJob && isTerminal(observed.status) ? observed.status
        : !job && exact?.status ? terminalHistory(exact, promptId)?.status : undefined;
      if (status) return {targetStatus:status,
        ...(status === "canceled" ? job ? {interruptedJobId:job.id} : {interruptedExternalPromptId:promptId} : {}),
        receipt:{...target,requestStatus:"acknowledged",verificationStatus:"confirmed",reason:"target_terminal"},
      };
      const active = queue.queue_running.some(row=>row[1]===promptId) || queue.queue_pending.some(row=>row[1]===promptId);
      return {receipt:{...target,requestStatus:"acknowledged",verificationStatus:active?"still_active":"inconclusive",
        reason:active?"target_still_active":"target_not_verified"}};
    } catch (error) {
      return {receipt:verificationFailure(target,"acknowledged",error,sameTarget()?"verification_failed":"endpoint_changed")};
    }
  }

  private bindWsEvents(): void {
    if (this.boundHandlers) return;
    this.boundHandlers = true;
    // These callbacks run outside the MCP request. A failed store write
    // must not escape through EventEmitter and kill the server after /prompt.
    const observe = <K extends keyof ComfyWsEventMap>(name: K, handler: (...args: ComfyWsEventMap[K]) => void) => {
      this.ws.on(name, (...args: ComfyWsEventMap[K]) => {
        try {
          handler(...args);
        } catch (error) {
          logger.warn("job-manager", `Could not apply WebSocket ${name}: ${String(error)}`);
        }
      });
    };
    for (const name of [
      "execution_start",
      "executing",
      "progress",
      "execution_success",
      "execution_error",
      "execution_interrupted",
      "executed",
      "text_output",
    ] as const)
      observe(name, (ev) => this.rememberEarly(name, ev));
    const stopRecoveries = () => {
      for (const archive of this.archiving.values())
        archive.abort(new Error("ComfyUI archive endpoint changed or monitor stopped."));
      for (const id of this.recoveries.keys()) this.clearRecovery(id);
      for (const t of this.ackTimers.values()) clearTimeout(t);
      this.ackTimers.clear();
      this.matching.clear();
      for (const read of this.terminalReads.values()) read.controller.abort();
      this.terminalReads.clear();
      this.unresolvedCursor = 0;
      this.externalRefresh = undefined;
      this.resetQueueDrain();
      this.early.clear();
      this.externalExecution = null;
      this.identityEpoch++;
      const previous = this.recoveryLifecycle;
      this.recoveryLifecycle = new AbortController();
      previous.abort(new Error("ComfyUI monitor stopped or changed endpoint."));
    };
    this.ws.on("stopped", stopRecoveries);
    this.ws.on("endpoint_changing", stopRecoveries);
    observe("close", () => {
      this.externalExecution = null;
      this.resetQueueDrain();
    });

    observe("initial_open", () => {
      const epoch = this.identityEpoch;
      const url = this.client.getBaseUrl();
      const endpoint = this.client.getEndpointSignal?.();
      const active = this.activeReconcile;
      const beforeOpen = active?.endpoint === url && active.selection === endpoint && active.epoch === epoch ? active.task : undefined;
      // The process startup scan can run before the device is ready. A later
      // first socket open is not a reconnect, so give persisted work a fresh
      // read-only pass rather than joining the still-failing pre-open one.
      void (async () => {
        await beforeOpen?.catch(() => {});
        if (endpoint?.aborted || epoch !== this.identityEpoch || this.client.getBaseUrl() !== url) return;
        await this.reconcileActiveJobs({ includeUnresolved: true });
      })().catch(error => {
        logger.warn("job-manager", "Reconcile on initial connection failed: " + String(error));
      });
    });

    observe("reconnected", () => {
      this.resetQueueDrain();
      const endpoint = this.observationSignal();
      const epoch = this.identityEpoch;
      void this.ws
        .refreshRunningIds(async () => {
          const q = await this.client.getQueue(endpoint);
          endpoint?.throwIfAborted();
          // /queue is device-wide, while a stock reconnect's untagged
          // executing/preview frames are socket-local. A unique running row
          // can seed attribution only when it names this exact socket and
          // that ID does not also occur in any other running/pending row.
          // ID-less and conflicting rows carry no binding evidence.
          const running = q.queue_running;
          if (running.length !== 1) return [];
          const row = running[0];
          const metadata = row[3] as { client_id?: unknown } | undefined;
          if (metadata?.client_id !== this.ws.getClientId() ||
              q.queue_pending.some(pending => pending[1] === row[1])) return [];
          return [row[1]];
        })
        .catch(() => {})
        .finally(() => {
          if (endpoint?.aborted || epoch !== this.identityEpoch) return;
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

    observe("status", ({ queueRemaining }) => {
      this.queueStatusRevision++;
      this.onQueueCount(queueRemaining);
      this.refreshAdoptedJobs();
      if (queueRemaining === 0) {
        this.externalExecution = null;
      }
      this.emit("ws_status", { queueRemaining });
    });

    observe("execution_start", ({ promptId }) => {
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

    observe("execution_cached", ({ promptId, nodes }: ComfyWsEventMap["execution_cached"][0]) => {
      const job = this.find(promptId);
      if (!job || isTerminal(job.status)) return;
      const graph = job.promptGraph;
      const cachedNodeCount = new Set(graph ? nodes.filter(id => Object.hasOwn(graph, id)) : nodes).size;
      job.progress = {
        ...job.progress,
        ...nativeNodeCount(job.progress, graph ? Object.keys(graph).length : job.progress.totalNodes, 0, cachedNodeCount),
      };
      this.persistAndNotify(job);
    });

    observe("executing", ({ promptId, nodeId, displayNodeId }) => {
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
        queuePosition: 0,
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

    observe("progress", ({ promptId, nodeId, value, max }) => {
      if (!promptId) return;
      const job = this.find(promptId);
      if (!job) {
        const now = new Date().toISOString();
        const previous = this.externalExecution?.promptId === promptId ? this.externalExecution : null;
        const pct =
          max > 0
            ? Math.min(100, Math.max(0, Math.round((value / max) * 100)))
            : null;
        this.externalExecution = {
          promptId,
          currentNodeId: nodeId || previous?.currentNodeId,
          step: value,
          maxSteps: max,
          percent: pct,
          label:
            max > 0
              ? `ComfyUI 外部任务 · ${value}/${max} Steps (${pct}%)`
              : "ComfyUI 外部任务执行中...",
          startedAt: previous?.startedAt || now,
          updatedAt: now,
        };
        return;
      }
      if (isTerminal(job.status)) return;

      const targetId = nodeId || job.progress.currentNodeId;
      const nodeMeta = targetId ? job.promptGraph?.[targetId] : undefined;
      const sameNode = targetId === job.progress.currentNodeId;
      const nodeTitle =
        (typeof nodeMeta?._meta?.title === "string" && nodeMeta._meta.title) ||
        (nodeMeta?.class_type ? String(nodeMeta.class_type) : undefined) ||
        (sameNode && job.progress.currentNodeTitle) ||
        (targetId ? `Node #${targetId}` : "采样中");

      const determinate = max > 0;
      const percent = determinate
        ? Math.min(100, Math.max(0, Math.round((value / max) * 100)))
        : null;

      job.status = "running";
      job.startedAt = job.startedAt || new Date().toISOString();
      job.progress = {
        ...job.progress,
        queuePosition: 0,
        currentNodeId: targetId,
        currentNodeTitle: nodeTitle,
        currentNodeType: nodeMeta?.class_type
          ? String(nodeMeta.class_type)
          : sameNode ? job.progress.currentNodeType : undefined,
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

    observe("progress_state", ({ promptId, nodes }: ComfyWsEventMap["progress_state"][0]) => {
      const job = this.find(promptId);
      if (!job || isTerminal(job.status)) return;
      const mapped: NonNullable<ComfyJob["progress"]["nodeStates"]> = Object.create(null);
      const graph = job.promptGraph;
      let finishedCount = 0;
      let active = false;
      const entries = Object.entries(nodes);
      for (const [id, s] of entries) {
        if (!s || typeof s !== "object") continue;
        mapped[id] = {
          value: s.value,
          max: s.max,
          state: s.state,
          displayNodeId: s.display_node_id,
          realNodeId: s.real_node_id,
        };
        if (s.state === "running") active = true;
        if (s.state === "finished" && (!graph || Object.hasOwn(graph, id))) finishedCount += 1;
      }
      const resumed = active && job.status === "queued";
      if (resumed) {
        job.status = "running";
        job.startedAt ||= new Date().toISOString();
      }
      job.progress = {
        ...job.progress,
        ...(resumed ? { queuePosition: 0, label: "执行恢复中..." } : {}),
        nodeStates: mapped,
        // Stock progress_state omits pending and cached nodes. It can also
        // include expanded runtime IDs absent from the submitted graph.
        // Count the graph, not the sample.
        ...nativeNodeCount(job.progress, graph ? Object.keys(graph).length : job.progress.totalNodes, finishedCount),
      };
      this.persistAndNotify(job);
    });

    observe("executed", ({ promptId, nodeId, output }) => {
      const job = this.find(promptId);
      if (!job || isTerminal(job.status)) return;
      if (isTextOutputNodeId(nodeId)) {
        const keys = observedMediaKeys(nodeId, output);
        if (keys.length) this.recordObservedMedia(promptId, nodeId, keys);
      }
      const captured = captureTextOutput(output?.text);
      if (captured) this.recordLiveText(promptId, nodeId, captured);
    });

    observe("text_output", ({ promptId, nodeId, text, sourceTruncated }) => {
      if (!promptId) return;
      const captured = captureTextOutput(text, { sourceTruncated });
      if (captured) this.recordLiveText(promptId, nodeId, captured);
    });

    observe("preview", ({ promptId, nodeId, mimeType, data }) => {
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

    observe("execution_success", ({ promptId }) => {
      if (this.externalExecution?.promptId === promptId) {
        this.externalExecution = null;
      }
      const job = this.find(promptId);
      if (job) this.recoverEnd(job);
    });

    observe("execution_error", (ev) => {
      if (this.externalExecution?.promptId === ev.promptId) {
        this.externalExecution = null;
      }
      const job = this.find(ev.promptId);
      if (!job || isTerminal(job.status)) return;
      this.finalizeError(canRecoverTerminalOutputs(job) ? { ...job, pendingTerminalOutputs: true } : job, {
        message: ev.exceptionMessage || "ComfyUI execution error",
        nodeId: ev.nodeId,
        nodeType: ev.nodeType,
        exceptionType: ev.exceptionType,
        traceback: ev.traceback,
      });
    });

    observe("execution_interrupted", (ev) => {
      if (this.externalExecution?.promptId === ev.promptId) {
        this.externalExecution = null;
      }
      const job = this.find(ev.promptId);
      if (!job || isTerminal(job.status)) return;
      this.finalizeCanceled(canRecoverTerminalOutputs(job) ? { ...job, pendingTerminalOutputs: true } : job,
        "ComfyUI execution interrupted");
    });
  }

  async submitWorkflow(opts: SubmitJobOptions): Promise<ComfyJob> {
    opts.signal?.throwIfAborted();
    const comfyUrl = this.client.getBaseUrl();
    const endpoint = this.client.getEndpointSignal?.();
    const epoch = this.identityEpoch;
    const signal = opts.signal && endpoint ? AbortSignal.any([opts.signal, endpoint]) : opts.signal ?? endpoint;
    const assertReadyToDispatch = () => {
      signal?.throwIfAborted();
      if (epoch !== this.identityEpoch || !this.ws.getStatus().connected || this.client.getBaseUrl() !== comfyUrl)
        throw Error("ComfyUI endpoint or WebSocket changed before submission; no prompt was sent.");
    };
    if (opts.endpoint && comfyUrl !== opts.endpoint) throw Error("请先连接原任务所用的 ComfyUI 端点。");
    const catalog = await this.client.catalogForSubmit(opts.verifiedCatalog, signal);
    signal?.throwIfAborted();
    const classes = opts.expectedCatalogStamp === undefined ? undefined : planNodeClasses([opts.prompt]);
    const verifyObservedCatalog = () => {
      if (!classes && !opts.verifyCatalog) return;
      const current = this.client.latestObservedCatalog(catalog);
      if (classes && planCatalogStamp(classes,current) !== opts.expectedCatalogStamp)
        throw Error("批次项的节点声明已变化，未提交。请重新校验该项的工作流。");
      opts.verifyCatalog?.(current);
    };
    verifyObservedCatalog();
    await this.ws.ready(5000, signal);
    assertReadyToDispatch();
    await assertNativeNodePolicy(opts.prompt, catalog, comfyUrl, {
      mediaInputs: this.client.recentInputMedia(opts.studioScope),
    });
    if (opts.managedBatchId || opts.requeuedFromJobId) {
      const folders = neededModelFoldersForGraph(opts.prompt, catalog);
      if (folders.length) {
        const modelsByFolder = await readModelFolders(this.client, folders, signal);
        const evidence = { modelsByFolder, requireModelEvidence: true };
        for (const [id, { class_type: classType, inputs }] of Object.entries(opts.prompt)) {
          const node = { id, classType, inputs, definition: catalog[classType] };
          for (const [input, value] of Object.entries(inputs)) {
            const problem = workflowModelProblem(node, input, value, evidence);
            if (problem) throw Error(problem.issue.message);
          }
        }
      }
    }
    assertReadyToDispatch();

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
    assertReadyToDispatch();
    const job: ComfyJob = {
      id: jobId,
      ...(opts.managedBatchId ? { managedBatchId: opts.managedBatchId } : {}),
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
      textRetention: newTextRetention(),
      createdAt: submittedAt,
      requeuedFromJobId: opts.requeuedFromJobId,
    };

    let dispatched = false;
    let drainAtDispatch: NativeDrainRead | undefined;
    try {
      const res = await this.client.queuePrompt(opts.prompt, {
        clientId,
        promptId,
        outputNodes: opts.outputNodes,
        front: opts.front,
        catalog,
        beforeDispatchSignal: signal,
        beforeDispatch: () => {
          // Route negotiation can await HTTP. Recheck admission at the actual
          // send boundary and persist the job before execution events can arrive.
          assertReadyToDispatch();
          verifyObservedCatalog();
          opts.beforeDispatch?.();
          assertReadyToDispatch();
          this.store.reserveNewJob(job);
          drainAtDispatch = this.queueDrain;
          this.ownPendingPosts.add(jobId);
          dispatched = true;
          this.emit("job_updated", job);
        },
        extraData: {
          agy_job_id: jobId,
          ...(opts.conversationId
            ? { agy_conversation_id: opts.conversationId }
            : {}),
        },
      }).finally(() => {
        if (dispatched) this.ownPendingPosts.delete(jobId);
      });
      // Never replace a WS terminal/progress update with the original queued POST snapshot.
      const latest = this.store.acknowledgePrompt(job, res.prompt_id, promptIssues(res.node_errors));
      if (!latest)
        throw Error("设备返回的任务 ID 无法唯一关联；请按插件任务 ID 核实。");
      this.replayEarly(latest);
      if (res.prompt_id !== promptId) await this.reconcileSingleJob(job.id);
      else {
        const drain = this.queueDrain;
        if (drain && drain !== drainAtDispatch && epoch === drain.epoch && this.drainCurrent(drain)) {
          this.enqueueDrainRead(drain, this.store.getJob(job.id) || latest);
          this.advanceDrainReads(drain);
        }
      }
      // ComfyUI's `number` is a monotonically assigned queue key, not the current position.
      return this.store.getJob(job.id) || latest;
    } catch (err: any) {
      if (!dispatched) throw err;
      this.store.syncIfModifiedExternally();
      const live = this.store.getJob(job.id) || job;
      if (isTerminal(live.status) || !live.pendingPromptAck) return live;
      try {
        if ([400, 401, 403, 404, 405, 413, 415, 422].includes(err?.status)) {
          // A peer's verified acceptance wins even if it committed between the
          // refresh above and the terminal write's lock acquisition.
          this.finalizeError({ ...live, submissionStatus: "rejected", submissionIssues: promptIssues(err?.body?.node_errors) },
            { message: String(err.message).slice(0, 1600) }, undefined, current => current.pendingPromptAck === true);
        } else if (live.status === "queued") {
          this.persistAndNotify({ ...live, status: "unresolved", progress: {
            ...live.progress, label: "提交回执不确定，正在核对设备任务 ID；请勿重新提交。",
          } }, observation(live));
        }
      } catch (writeError) {
        // The job ID was committed before POST. Returning that receipt is
        // still possible when both acknowledgement writes fail temporarily.
        logger.warn("job-manager", "Could not record dispatch outcome for " + job.id + ": " + String(writeError));
      }
      const latest = this.store.getJob(job.id) || live;
      this.watchMissingAck(latest);
      return latest;
    }
  }

  async waitForJob(
    jobId: string,
    options: WaitJobOptions = {},
  ): Promise<ComfyJob> {
    this.store.syncIfModifiedExternally();
    const existing = this.store.getJob(jobId);
    if (!existing) {
      throw new Error(`Job "${jobId}" not found.`);
    }
    const initiallyUnresolved = existing.status === "unresolved";
    if (isTerminal(existing.status)) {
      return existing;
    }

    const timeoutMs =
      options.timeoutMs ?? this.store.getSettings().defaultTimeoutSec * 1000;

    return new Promise<ComfyJob>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      let closeWatch: (() => void) | undefined;
      const cleanup = () => {
        closeWatch?.();
        if (timer) clearTimeout(timer);
        const set = this.waiters.get(jobId);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) {
            this.waiters.delete(jobId);
            const check = this.waitChecks.get(jobId);
            clearTimeout(check?.timer);
            this.waitChecks.delete(jobId);
            check?.controller.abort();
          }
        }
        options.signal?.removeEventListener("abort", onAbort);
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
      const waiter: JobWaiter = { done: onDoneListener, progress: options.onProgress };
      this.waiters.get(jobId)!.add(waiter);

      const readSharedResult = () => {
        this.store.syncIfModifiedExternally();
        const updated = this.store.getJob(jobId);
        if (updated && (isTerminal(updated.status) ||
            (!initiallyUnresolved && updated.status === "unresolved")))
          onDoneListener(updated);
      };

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          // Filesystem notifications may be coalesced, dropped, or still
          // queued. A durable peer result already here wins over the deadline.
          readSharedResult();
          if (settled) return;
          settled = true;
          cleanup();
          reject(new JobWaitTimeoutError(jobId, timeoutMs));
        }, timeoutMs);
      }

      closeWatch = watchDirectory("job-manager", this.store.paths.dataDir, file => {
        if (!file || file === path.basename(this.store.paths.storeFile)) readSharedResult();
      });

      // Cover a peer rename after the initial snapshot but before fs.watch
      // became active. The watcher and this read together leave no gap.
      readSharedResult();
      if (settled) return;
      const latest = this.store.getJob(jobId);
      if (latest?.historySignalAt) this.recoverEnd(latest);
      // Even the first reconciliation of an unresolved ID is inside the
      // caller's deadline. A timeout ends waiting, not the original run.
      this.scheduleWaitCheck(jobId, initiallyUnresolved);
    });
  }

  /** WebSocket remains the fast path. A connected socket can still miss the final
   * event (e.g. an adopted job belongs to another client). Probe exact history with
   * backoff only while at least one caller is actively waiting on that ID. */
  private scheduleWaitCheck(jobId: string, verifyUnresolved = false): void {
    const previous = this.waitChecks.get(jobId);
    if (previous) {
      previous.verifyUnresolved ||= verifyUnresolved;
      if (verifyUnresolved) previous.advance?.();
      return;
    }
    const check: JobWaitCheck = { verifyUnresolved, controller: new AbortController() };
    this.waitChecks.set(jobId, check);
    const delays = [150, 1000, 2000, 4000, 8000];
    let next = 0;
    const schedule = (immediate = false) => {
      check.timer = setTimeout(() => {
        check.timer = undefined;
        void run();
      }, immediate ? 0 : delays[Math.min(next++, delays.length - 1)]).unref();
    };
    const run = async () => {
      if (this.waitChecks.get(jobId) !== check) return;
      try {
        // If a WebSocket end signal has arrived, the durable history-recovery
        // loop already checks this job. Avoid a second competing probe.
        this.store.syncIfModifiedExternally();
        let current = this.store.getJob(jobId);
        let probed = false;
        if (current?.status === "unresolved" && check.verifyUnresolved && this.current(current)) {
          check.verifyUnresolved = false;
          probed = true;
          await this.reconcileSingleJob(jobId, false, false, check.controller.signal);
          if (this.waitChecks.get(jobId) !== check) return;
          this.store.syncIfModifiedExternally();
          current = this.store.getJob(jobId);
        }
        if (current && (isTerminal(current.status) || current.status === "unresolved")) {
          this.resolveWaiters(current);
          return;
        }
        if (!probed && current && this.current(current) && !this.recoveries.has(jobId))
          await this.reconcileSingleJob(jobId, false, false, check.controller.signal);
      } catch (error) {
        if (!check.controller.signal.aborted) logger.warn("job-manager", "Job wait history check failed: " + String(error));
      }
      if (this.waitChecks.get(jobId) === check) schedule();
    };
    check.advance = () => {
      if (!check.timer) return; // An already-running exact probe is enough.
      clearTimeout(check.timer);
      schedule(true);
    };
    schedule(verifyUnresolved);
  }

  async attachExternalJob(promptId: string, studioScope: string, name?: string, options: {
    signal?: AbortSignal;
    /** A receipt checks the original queue selection, in addition to the native endpoint lifetime. */
    stillSelected?: () => boolean;
  } = {}): Promise<ComfyJob> {
    if (!studioScope || !/^[A-Za-z0-9_-]{8,128}$/.test(promptId)) throw Error("需要当前会话以及有效的 ComfyUI prompt_id。");
    const endpoint = this.client.getBaseUrl();
    const connection = this.client.getEndpointSignal?.();
    // Client-side transport withdrawal should close the original device's
    // outstanding read, not merely discard its eventual response.
    const signal = options.signal && connection ? AbortSignal.any([options.signal, connection]) : options.signal ?? connection;
    let associatedJobId: string | undefined;
    const assertEndpoint = () => {
      options.signal?.throwIfAborted();
      if (connection?.aborted || this.client.getBaseUrl() !== endpoint || options.stillSelected?.() === false) {
        if (associatedJobId) readOwned(associatedJobId);
        throw new ExternalAttachSelectionError(associatedJobId);
      }
    };
    const readOnSelection = async <T>(read: () => Promise<T>): Promise<T> => {
      assertEndpoint();
      try {
        return await read();
      } finally {
        // A failing or aborted device read can race a re-selection, too.
        // Preserve an honest associated/not-associated receipt in that case.
        assertEndpoint();
      }
    };
    const readOwned = (id: string) => {
      this.store.syncIfModifiedExternally();
      const latest = this.store.getJob(id);
      // Never return a stale proof after await, even if the local row changed
      // out-of-process while the queue/history call was in progress.
      if (!latest || latest.studioScope !== studioScope || latest.promptId !== promptId || latest.comfyUrl !== endpoint ||
          (options.stillSelected && latest.comfyEndpointInferred))
        throw Error("无法核对已关联任务的当前身份。");
      return latest;
    };
    assertEndpoint();
    this.store.syncIfModifiedExternally();
    const known = this.store.getJobByPromptId(promptId, endpoint);
    if (known) {
      if (known.studioScope !== studioScope) throw Error("此 prompt_id 已关联到其他上下文。");
      if (options.stillSelected && known.comfyEndpointInferred)
        throw Error("无法核对已关联任务的当前身份。");
      associatedJobId = known.id;
      await readOnSelection(() => this.reconcileSingleJob(known.id, false, "external", signal));
      const latest = readOwned(known.id);
      assertEndpoint();
      return latest;
    }

    const beforeQueueStatus = this.queueStatusRevision;
    const queue = await readOnSelection(() => this.client.getQueue(signal));
    const runningMatches = queue.queue_running.filter(row => row[1] === promptId);
    const pending = pendingQueueOrder(queue.queue_pending);
    const rank = pending.rows.findIndex(row => row[1] === promptId);
    if (runningMatches.length + pending.rows.filter(row => row[1] === promptId).length > 1)
      throw Error("当前设备返回了重复的 prompt_id，无法唯一关联任务。");
    const running = runningMatches[0];
    const response = running || rank >= 0 ? undefined : await readOnSelection(() => this.client.getHistory(promptId, undefined, signal));
    const history = response && Object.hasOwn(response, promptId) ? response[promptId] : undefined;
    if (!running && rank < 0 && !history) throw Error("在当前设备队列和历史中找不到此 prompt_id。");
    const row = running || pending.rows[rank] || history?.prompt;
    if ((history && Object.hasOwn(history, "prompt") && !Array.isArray(row)) ||
        (Array.isArray(row) && row[1] !== promptId)) throw Error("设备未能证实该 prompt_id。");
    const meta = row?.[3] as { client_id?: unknown } | undefined;
    const clientId = typeof meta?.client_id === "string" ? meta.client_id : "";
    const status = running ? "running" : rank >= 0 ? "queued" : "unresolved";
    assertEndpoint();
    const newJob = this.store.adoptExternalJob({
      id: `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
      origin: "external", comfyUrl: endpoint, promptId, clientId, studioScope, status, mode: "async",
      workflowName: name || "外部 ComfyUI 任务", outputs: [], textRetention: newTextRetention(), createdAt: new Date().toISOString(),
      progress: { percent: 0, isDeterminate: false, label: "已关联外部任务",
        queuePosition: pending.exact && rank >= 0 ? rank + 1 : undefined },
    });
    associatedJobId = newJob.id;
    readOwned(newJob.id);
    this.emit("job_updated", newJob);
    // The exact history has already been authorized and fetched. Do not ask
    // for it again (especially not from a reselected device after association).
    assertEndpoint();
    if (history) await readOnSelection(() => this.reconcileHistoryEntry(newJob, history));
    // A job can finish while the initial queue snapshot is being delivered,
    // before the status handler knows it is tracked. Preserve that wakeup.
    if (status !== "unresolved" && this.queueStatusRevision !== beforeQueueStatus)
      this.refreshAdoptedJobs();
    const latest = readOwned(newJob.id);
    assertEndpoint();
    return latest;
  }

  async cancelJob(jobId: string, confirmExternal = false): Promise<ComfyJob> {
    const result = await this.cancelJobResult(jobId, confirmExternal);
    if (result.error && result.receipt.verificationStatus !== "confirmed" &&
      (result.receipt.requestStatus === "not_sent" ||
      result.receipt.requestStatus === "unconfirmed" || result.receipt.requestStatus === "rejected"))
      throw result.error;
    return result.job;
  }

  async cancelJobWithReceipt(jobId: string, confirmExternal = false, signal?: AbortSignal): Promise<{ job: ComfyJob; receipt: QueueMutationReceipt }> {
    const { job, receipt } = await this.cancelJobResult(jobId, confirmExternal, signal);
    return { job, receipt };
  }

  private async cancelJobResult(jobId: string, confirmExternal: boolean, signal?: AbortSignal): Promise<{ job: ComfyJob; receipt: QueueMutationReceipt; error?: unknown }> {
    this.store.syncIfModifiedExternally();
    const job = this.store.getJob(jobId);
    if (!job) {
      throw new Error(`Job "${jobId}" not found.`);
    }
    if (job.origin === "external" && !confirmExternal) throw Error("取消外部任务需要明确确认。");
    const target = { endpoint: job.comfyUrl || this.client.getBaseUrl(), jobId, promptId: job.promptId };
    if (isTerminal(job.status)) {
      return { job, receipt: { ...target, requestStatus: "not_needed", verificationStatus: "confirmed", reason: "target_already_terminal" } };
    }

    if (!this.current(job)) {
      const error = Error("Switch back to this job's original ComfyUI endpoint before canceling.");
      return { job, error, receipt: { ...target, requestStatus: "not_sent", verificationStatus: "not_checked",
        reason: "endpoint_changed", diagnostic: mutationDiagnostic("preflight", error) } };
    }
    if (job.pendingPromptAck) {
      // On a legacy device our preallocated UUID may not be the actual ID.
      // Discovering the true identity is a separate read-only action.
      const error = Error("Job submission is not acknowledged. Verify the original submission before canceling.");
      return { job, error, receipt: { ...target, requestStatus: "not_sent", verificationStatus: "not_checked",
        reason: "submission_unresolved", diagnostic: mutationDiagnostic("preflight", error) } };
    }
    const epoch = this.identityEpoch;
    const connection = this.client.getEndpointSignal?.();
    const readLive = () => this.store.getJob(job.id) || job;
    const sameEndpoint = () => !connection?.aborted && this.current(job) && epoch === this.identityEpoch;
    const assertSame = () => {
      this.store.syncIfModifiedExternally();
      const live = this.store.getJob(job.id);
      if (!sameEndpoint() || !live || live.promptId !== target.promptId || live.comfyUrl !== job.comfyUrl ||
        live.studioScope !== job.studioScope || live.clientId !== job.clientId || live.origin !== job.origin)
        throw Error("ComfyUI endpoint or prompt identity changed before cancel readback.");
    };
    const beforeDispatch = () => {
      signal?.throwIfAborted();
      assertSame();
      const live = readLive();
      if (isTerminal(live.status) || live.pendingPromptAck)
        throw Error("Job is no longer an acknowledged active target.");
    };
    const verifyHistory = async () => {
      const history = await this.client.getHistory(job.promptId, undefined, connection);
      assertSame();
      const found = Object.hasOwn(history, job.promptId);
      if (found) {
        await this.reconcileHistoryEntry(readLive(), history[job.promptId]);
        assertSame();
      }
      return found;
    };
    const observeUnconfirmedWrite = async (receipt: QueueMutationReceipt) => {
      if (receipt.requestStatus !== "unconfirmed" || !sameEndpoint()) return;
      try {
        assertSame();
        // A terminal event can arrive even when the response breaks. Otherwise
        // consult this exact prompt's history once. Absence cannot prove cancel.
        if (!isTerminal(readLive().status)) await verifyHistory();
        if (isTerminal(readLive().status)) {
          receipt.verificationStatus = "confirmed";
          receipt.reason = "target_terminal";
        }
      } catch { /* keep the uncertain write receipt */ }
    };
    const before = observation(job);
    let result: Awaited<ReturnType<ComfyClient["cancelPrompt"]>>;
    try {
      result = await this.client.cancelPrompt(job.promptId, {
        matchesRow: row => matchesBoundPrompt(job, row),
        beforeDispatch,
        readSignal: signal,
      });
    } catch (error) {
      const receipt = mutationWriteFailure(target, error);
      if (receipt.requestStatus === "not_sent" && !sameEndpoint()) receipt.reason = "endpoint_changed";
      else if (receipt.requestStatus === "not_sent" && signal?.aborted) receipt.reason = "request_aborted";
      await observeUnconfirmedWrite(receipt);
      return { job: readLive(), error, receipt };
    }
    const requestStatus = result.requestStatus ?? (result.action === "not_found" ? "not_needed" : "acknowledged");
    const observe = (verificationStatus: QueueMutationReceipt["verificationStatus"], reason: QueueMutationReceipt["reason"]) =>
      ({ job: readLive(), receipt: { ...target, requestStatus, verificationStatus, reason } });
    const verifyQueue = async () => {
      const q = await this.client.getQueue();
      assertSame();
      const running = q.queue_running.filter(row => row[1] === job.promptId);
      const pending = q.queue_pending.filter(row => row[1] === job.promptId);
      const row = running[0] ?? pending[0];
      if (running.length + pending.length > 1 || (row && !matchesBoundPrompt(job, row)))
        throw Error("ComfyUI queue does not confirm a unique target for this job.");
      if (running.length) return "running";
      if (pending.length) return "pending";
    };

    try {
      assertSame();
      if (isTerminal(readLive().status)) return observe("confirmed", "target_terminal");
      if (result.action === "deleted_pending") {
        // Legacy pending deletion has an empty HTTP ACK. An item can move to
        // running before the delete arrives; exact history takes precedence.
        const active = await verifyQueue();
        const hasHistory = await verifyHistory();
        if (isTerminal(readLive().status)) return observe("confirmed", "target_terminal");
        const live = readLive();
        if (active === "running" && !hasHistory) {
          // The pending-only deletion raced the start. This is a separate
          // state-checked request for the same prompt, on the per-ID endpoint.
          // Keep the first ACK and readback, but a withdrawn request cannot
          // trigger a second write, even to the same exact target.
          if (signal?.aborted) return observe("still_active", "target_still_active");
          const current = await verifyQueue();
          if (current !== "running") return current ? observe("still_active", "target_still_active")
            : observe("inconclusive", "target_not_verified");
          try {
            const canceled = await this.client.cancelRunningPrompt(job.promptId, beforeDispatch, signal);
            result = {action:canceled?"interrupted_running":"not_found",requestStatus:"acknowledged"};
          } catch (error) {
            const receipt = mutationWriteFailure(target,error);
            if (receipt.requestStatus === "not_sent" && signal?.aborted)
              return observe("still_active", "target_still_active");
            if (receipt.requestStatus === "rejected" && [404,405,501].includes(receipt.diagnostic?.httpStatus ?? 0))
              return observe("still_active", "target_still_active");
            if (receipt.requestStatus === "not_sent" && !sameEndpoint()) receipt.reason = "endpoint_changed";
            await observeUnconfirmedWrite(receipt);
            return {job:readLive(),error,receipt};
          }
        } else {
          if (active) return observe("still_active", "target_still_active");
          if (hasHistory || witnessedRunning(live) || !matchesObservation(live, before))
            return observe("inconclusive", "target_not_verified");
          const committed = this.finalizeCanceled({ ...live }, "Canceled (deleted_pending)", before);
          return committed ? observe("confirmed", "pending_removal_observed")
            : isTerminal(readLive().status) ? observe("confirmed", "target_terminal")
            : observe("inconclusive", "target_not_verified");
        }
      }

      // The scoped interrupt acknowledges a request, not that the GPU stopped.
      const delays = result.action === "interrupted_running" ? [0, 30, 100, 250] : [0];
      for (const delay of delays) {
        if (delay) await new Promise((r) => setTimeout(r, delay));
        assertSame();
        if (isTerminal(readLive().status)) return observe("confirmed", "target_terminal");
        await verifyHistory();
        if (isTerminal(readLive().status)) return observe("confirmed", "target_terminal");
      }
      if (result.action === "not_found" && requestStatus === "not_needed")
        return observe("inconclusive", "target_not_in_queue");
      return await verifyQueue() ? observe("still_active", result.action === "not_found" ? "target_declined" : "target_still_active")
        : observe("inconclusive", result.action === "not_found" ? "target_declined" : "target_not_verified");
    } catch (error) {
      return { job: readLive(), error,
        receipt: verificationFailure(target, requestStatus, error, sameEndpoint() ? "verification_failed" : "endpoint_changed") };
    }
  }

  async retryJob(
    jobId: string,
    overrideConversationId?: string,
    options: Pick<SubmitJobOptions, "reservedJobId" | "studioScope" | "signal" | "verifiedCatalog" | "beforeDispatch"> & {
      /** Validate the exact row this method will copy, not a preceding store snapshot. */
      verifySource?: (source: ComfyJob | undefined) => void;
    } = {},
  ): Promise<ComfyJob> {
    options.signal?.throwIfAborted();
    this.store.syncIfModifiedExternally();
    const prev = this.store.getJob(jobId);
    options.verifySource?.(prev);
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
    if (prev.comfyEndpointInferred || !prev.comfyUrl)
      throw new Error("Cannot verify the original ComfyUI endpoint of this job. No retry was sent.");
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
      signal: options.signal,
      verifiedCatalog: options.verifiedCatalog,
      beforeDispatch: options.beforeDispatch,
    });
  }

  async reconcileActiveJobs(
    options: { includeUnresolved?: boolean } = {},
  ): Promise<void> {
    const endpoint = this.client.getBaseUrl();
    const selection = this.client.getEndpointSignal?.();
    const signal = this.observationSignal(selection);
    const epoch = this.identityEpoch;
    const sameTarget = () => !signal.aborted && epoch === this.identityEpoch && this.client.getBaseUrl() === endpoint;
    const sameAttempt = (prior?: {endpoint: string; selection?: AbortSignal; epoch: number}) =>
      prior?.endpoint === endpoint && prior.selection === selection && prior.epoch === epoch;
    const checkUnresolved = (): Promise<void> | undefined => {
      if (!sameTarget()) return;
      const prior = this.unresolvedReconcile;
      if (prior && sameAttempt(prior)) {
        if (!options.includeUnresolved || prior.includesUnresolved) return prior.task;
        const again = async () => { await checkUnresolved(); };
        return prior.followUp ??= prior.task.then(again, again);
      }
      this.store.syncIfModifiedExternally();
      const now = Date.now();
      const archive = this.store.listJobs().filter(job =>
        this.current(job) && !isTerminal(job.status) && !this.ownPendingPosts.has(job.id) &&
        (job.pendingPromptAck && !job.pendingAckSearchStoppedAt ||
          options.includeUnresolved && job.status === "unresolved") &&
        !JobManager.hasOpenAckWindow(job, now));
      if (!archive.length) return;
      // A reconnect is an event, not a full archive scan. Rotate through
      // old records on successive explicit sweeps, instead of letting a
      // pile of unknown work delay the currently running/pending jobs.
      const start = this.unresolvedCursor % archive.length;
      const count = Math.min(16, archive.length);
      this.unresolvedCursor = start + count;
      const pending = Array.from({length: count}, (_, i) => archive[(start + i) % archive.length].id);
      const probe = async () => {
        while (pending.length && sameTarget()) {
          const id = pending.shift()!;
          // Exact history still requires the original client+reservation
          // marker for uncertain IDs. Leave live legacy searches to waits
          // and in-window watchers, not one queue read per archived record.
          await this.reconcileSingleJob(id, true, false);
          if (!sameTarget()) return;
          this.store.syncIfModifiedExternally();
          const live = this.store.getJob(id);
          if (live && this.current(live) && !JobManager.hasOpenAckWindow(live)) this.expireMissingAck(live);
        }
      };
      const task = Promise.all([probe(), probe()]).then(() => {}).finally(() => {
        if (this.unresolvedReconcile?.task === task) this.unresolvedReconcile = undefined;
      });
      this.unresolvedReconcile = {endpoint, selection, epoch, task, includesUnresolved: options.includeUnresolved === true};
      return task;
    };
    const previous = this.activeReconcile;
    if (previous && sameAttempt(previous)) {
      if (!options.includeUnresolved) return previous.task;
      // Finish the previously requested queue refresh before starting extra
      // archive work, but coalesce the archive independently from routine reads.
      return previous.task.then(checkUnresolved, checkUnresolved);
    }
    const task = (async () => {
      this.store.syncIfModifiedExternally();
      // Resume in-window per-job watchers after process restart; expired
      // reservations rely on the bounded history sweep or explicit job reads.
      const jobs = this.store.listJobs().filter((j) => this.current(j));
      for (const job of jobs) {
        if (!sameTarget()) return;
        if (JobManager.hasOpenAckWindow(job))
          this.watchMissingAck(job);
        else if (job.historySignalAt && !isTerminal(job.status))
          this.recoverEnd(job);
      }
      if (!sameTarget()) return;
      const observed = this.store
        .listJobs()
        .filter(
          (j) =>
            this.current(j) &&
            !j.historySignalAt &&
            !j.pendingPromptAck &&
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
        queue = await this.client.getQueue(signal);
      } catch {
        // A queue route may be temporarily unavailable or malformed while
        // exact history still works. It proves neither rank nor absence;
        // keep the original active set eligible for read-only recovery.
      }
      if (!sameTarget()) return;

      type Located = { row: ComfyQueueResponse["queue_pending"][number]; position: number };
      const located = new Map<string, Located | null>();
      const index = (row: Located["row"], position: number) =>
        located.set(row[1], located.has(row[1]) ? null : { row, position });
      for (const row of queue?.queue_running ?? []) index(row, 0);
      const pending = pendingQueueOrder(queue?.queue_pending ?? []);
      pending.rows.forEach((row, idx) => index(row, idx + 1));

      const missing: string[] = [];
      for (const before of observed) {
        if (!sameTarget()) return;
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
        const entry = located.get(live.promptId);
        if (entry && matchesBoundPrompt(live, entry.row) && (entry.position === 0 || !witnessedRunning(live))) {
          const running = entry.position === 0;
          this.recordQueueReadback(live, running ? "running" : "queued",
            running || pending.exact ? entry.position : undefined, before);
          continue;
        }
        // Missing, conflicting and stale pending rows all fall through to
        // exact history. The queue has already been read for this entire sweep.
        missing.push(live.id);
      }
      let next = 0;
      const probe = async () => {
        while (next < missing.length && sameTarget())
          await this.reconcileSingleJob(missing[next++], false, false);
      };
      await Promise.all(Array.from({length: Math.min(4, missing.length)}, probe));
    })().finally(() => {
      if (this.activeReconcile?.task === task) this.activeReconcile = undefined;
    });
    this.activeReconcile = {endpoint, selection, epoch, task};
    const archive = checkUnresolved();
    if (options.includeUnresolved) await Promise.all([task, archive]);
    else {
      void archive?.catch(() => {});
      await task;
    }
  }

  async reconcileSingleJob(
    jobId: string,
    ackAlreadyChecked = false,
    queueReadback: "external" | "all" | false = "external",
    request?: AbortSignal,
  ): Promise<JobReadbackReceipt> {
    request?.throwIfAborted();
    this.store.syncIfModifiedExternally();
    const before = this.store.getJob(jobId);
    const epoch = this.identityEpoch, endpoint = this.client.getBaseUrl();
    const selection = this.client.getEndpointSignal?.();
    const lifetime = this.observationSignal(selection);
    const signal = request ? AbortSignal.any([request, lifetime]) : lifetime;
    const sameTarget = () => !signal.aborted && epoch === this.identityEpoch && this.client.getBaseUrl() === endpoint;
    const changed = {status:"unavailable", reason:"endpoint_changed", endpoint} as const;
    const missing = {status:"not_checked", reason:"job_not_found", endpoint} as const;
    if (!before) return missing;
    if (!this.current(before)) return {status:"not_checked", reason:"original_device_not_selected", endpoint};
    if (!ackAlreadyChecked && before.pendingPromptAck && !isTerminal(before.status)) {
      // A caller or wait group can withdraw its own observation without
      // interrupting the independent background acknowledgement recovery.
      await (request ? this.matchAck(before, request) : this.verifyAck(before));
    }
    request?.throwIfAborted();
    if (!sameTarget()) return changed;
    const job = this.store.getJob(jobId);
    if (!job) return missing;
    if (isTerminal(job.status)) {
      this.resolveWaiters(job);
      return {status:"not_checked", reason:"archived_terminal", endpoint};
    }
    if (!this.current(job)) return {status:"not_checked", reason:"original_device_not_selected", endpoint};

    try {
      const history = await this.client.getHistory(job.promptId, undefined, signal);
      request?.throwIfAborted();
      if (!sameTarget()) return changed;
      const entry = history && Object.hasOwn(history, job.promptId) ? history[job.promptId] : undefined;
      if (!entry) {
        if ((queueReadback === "all" || queueReadback === "external" && job.origin === "external") &&
            !job.pendingPromptAck && !job.historySignalAt) {
          const observed = observation(job);
          const queue = await this.client.getQueue(signal);
          request?.throwIfAborted();
          if (!sameTarget()) return changed;
          const running = queue.queue_running.filter(row => row[1] === job.promptId);
          const pending = pendingQueueOrder(queue.queue_pending);
          const rank = pending.rows.findIndex(row => row[1] === job.promptId);
          const pos = pending.exact && rank >= 0 ? rank + 1 : undefined;
          const matches = running.length + pending.rows.filter(row => row[1] === job.promptId).length;
          if (matches === 1 && matchesBoundPrompt(job, running[0] ?? pending.rows[rank])) {
            const status = running.length ? "running" : "queued";
            if (status === "queued" && witnessedRunning(job)) {
              // Rejecting the old row must not bypass the peer refresh that a
              // normal observation would perform. Return the newer owner's record.
              this.store.syncIfModifiedExternally();
              const latest = this.store.getJob(job.id);
              return {status:"inconclusive", reason:latest && matchesObservation(latest,observed)
                ? "stale_pending_after_start" : "queue_snapshot_superseded", endpoint};
            }
            if (!this.recordQueueReadback(job, status, running.length ? 0 : pos, observed))
              return {status:"inconclusive",reason:"queue_snapshot_superseded",endpoint};
            return {status:"observed", source:"device_queue", endpoint, observedStatus:status};
          }
        }
        return {status:"inconclusive", reason:"prompt_not_observed", endpoint};
      }
      const evidence = await this.reconcileHistoryEntry(job, entry);
      request?.throwIfAborted();
      if (!sameTarget()) return changed;
      return evidence?.status ? {status:"observed",source:"device_history",endpoint,observedStatus:evidence.status,
        ...(evidence.outputsPending ? {outputsPending:true as const} : {})}
        : {status:"inconclusive",reason:evidence ? "history_outcome_unverified" : "history_not_bound",endpoint};
    } catch {
      request?.throwIfAborted();
      return sameTarget() ? {status:"unavailable",reason:"device_read_failed",endpoint} : changed;
    }
  }

  /** Queue snapshots can confirm a stage and rank, never terminal outcome or
   * step percent. The store rejects observations overtaken by WS/peer writes. */
  private recordQueueReadback(job: ComfyJob, status: "running" | "queued", queuePosition: number | undefined,
    observed: JobObservation) {
    if (job.status === status && job.progress.queuePosition === queuePosition) {
      // A no-op still needs to confirm that the row observed before the
      // request survived it. Newer WS or peer writes can supersede it too.
      this.store.syncIfModifiedExternally();
      const live = this.store.getJob(job.id);
      return !!live && matchesObservation(live, observed);
    }
    const stageChanged = job.status !== status;
    return this.persistAndNotify({
      ...job, status,
      ...(status === "running" ? { startedAt: job.startedAt || new Date().toISOString() } : {}),
      ...(stageChanged && status === "queued" ? { preview: undefined } : {}),
      progress: {
        ...job.progress,
        ...(stageChanged ? {
          currentNodeId: undefined, currentNodeTitle: undefined, currentNodeType: undefined,
          step: undefined, maxSteps: undefined, nodeStates: undefined, executedNodeCount: undefined,
          cachedNodeCount: undefined, nativeNodeCountEvidence: undefined, percent: null, isDeterminate: false,
        } : {}),
        queuePosition,
        label: status === "running" ? stageChanged ? "执行恢复中..." : job.progress.label :
          queuePosition === undefined ? "排队中（设备排序未核实）" : `排队中 (第 ${queuePosition} 位)`,
      },
    }, observed);
  }

  /** Explicitly requested by a caller that has already checked ownership.
   * Ordinary waiters, Studio snapshots and sidecars never poll terminal jobs. */
  async reconcileJobReadback(jobId: string, request?: AbortSignal): Promise<JobReadbackReceipt> {
    request?.throwIfAborted();
    this.store.syncIfModifiedExternally();
    const job = this.store.getJob(jobId), endpoint = this.client.getBaseUrl();
    if (!job || !isTerminal(job.status)) return this.reconcileSingleJob(jobId, false, "all", request);
    if (!job.pendingTerminalOutputs || !canRecoverTerminalOutputs(job))
      return {status:"not_checked",reason:"archived_terminal",endpoint};
    if (!this.current(job)) return {status:"not_checked",reason:"original_device_not_selected",endpoint};
    const selection = this.client.getEndpointSignal?.(), epoch = this.identityEpoch;
    const existing = this.terminalReads.get(jobId);
    if (existing && !existing.controller.signal.aborted && existing.selection === selection && existing.epoch === epoch)
      return this.followTerminalRead(existing, request);
    const controller = new AbortController();
    const signal = selection ? AbortSignal.any([selection, controller.signal]) : controller.signal;
    const isCurrent = () => !signal.aborted && epoch === this.identityEpoch && this.current(job);
    const changed = {status:"unavailable",reason:"endpoint_changed",endpoint} as const;
    const run = (async (): Promise<JobReadbackReceipt> => {
      try {
        const history = await this.client.getHistory(job.promptId, undefined, signal);
        if (!isCurrent()) return changed;
        if (!Object.hasOwn(history, job.promptId)) return {status:"inconclusive",reason:"prompt_not_observed",endpoint};
        const entry = history[job.promptId];
        if (!provesNativePrompt(job, entry.prompt, job.promptId))
          return {status:"inconclusive",reason:"history_not_bound",endpoint};
        return this.recoverTerminalOutputs(job, entry, isCurrent)
          ? {status:"observed",source:"device_history",endpoint,observedStatus:job.status}
          : {status:"inconclusive",reason:"terminal_outputs_not_verified",endpoint};
      } catch {
        // A failed read does not establish absence of prior outputs.
        return isCurrent() ? {status:"unavailable",reason:"device_read_failed",endpoint} : changed;
      }
    })().finally(() => {
      if (this.terminalReads.get(jobId)?.run === run) this.terminalReads.delete(jobId);
    });
    const slot = { selection, epoch, run, controller, readers: 0 };
    this.terminalReads.set(jobId, slot);
    return this.followTerminalRead(slot, request);
  }

  private async followTerminalRead(slot: TerminalRead, request?: AbortSignal) {
    slot.readers++;
    let onAbort: (() => void) | undefined;
    try {
      request?.throwIfAborted();
      if (!request) return await slot.run;
      const withdrawn = new Promise<never>((_, reject) => {
        onAbort = () => reject(request.reason);
        request.addEventListener("abort", onAbort, { once: true });
      });
      const answer = await Promise.race([slot.run, withdrawn]);
      request.throwIfAborted();
      return answer;
    } finally {
      if (onAbort) request!.removeEventListener("abort", onAbort);
      // Abandon only when the last live reader leaves. A reader on another
      // request still owns the HTTP evidence and must receive its own result.
      if (--slot.readers === 0 && request?.aborted) slot.controller.abort();
    }
  }

  private recoverTerminalOutputs(job: ComfyJob, entry: any, isCurrent: () => boolean) {
    if (!job.pendingTerminalOutputs || !canRecoverTerminalOutputs(job) ||
        !provesNativePrompt(job, entry?.prompt, job.promptId)) return;
    const history = terminalHistory(entry, job.promptId);
    if (!history?.outputMap || history.status !== job.status) return;
    const refs = extractMediaRefsFromOutputMap(history.outputMap, MAX_TERMINAL_OUTPUT_REFERENCES + 1);
    if (refs.length > MAX_TERMINAL_OUTPUT_REFERENCES) return;
    // No local copy is made, and existing remote-media readback authorizes
    // formal outputs only. Do not advertise inputs or temporary previews.
    const visible = refs.filter(ref => ref.type === "output");
    const outputs = visible.map((ref, i): JobOutputMedia => ({
      ...ref, id: `asset_${job.id}_${i + 1}`, kind: ref.kind || guessMediaKind(ref.filename),
      mimeType: guessMimeType(ref.filename), createdAt: job.completedAt || job.createdAt,
    }));
    const result = this.store.enrichTerminalJob(job, outputs, row => mergeHistoryText(row, history.outputMap),
      live => isCurrent() && canRecoverTerminalOutputs(live) && coversObservedMedia(live, refs));
    if (result) this.emit("job_updated", result);
    return !!result;
  }

  private async reconcileHistoryEntry(job: ComfyJob, entry: any) {
    this.store.syncIfModifiedExternally();
    const live = this.store.getJob(job.id);
    if (!entry || !live || live.promptId !== job.promptId || live.comfyUrl !== job.comfyUrl ||
        live.studioScope !== job.studioScope || live.clientId !== job.clientId || live.origin !== job.origin ||
        !this.current(live) || isTerminal(live.status)) return;
    job = live;
    if (!matchesBoundPrompt(job, entry.prompt)) return;
    const history = terminalHistory(entry, job.promptId);
    if (!history) return;
    if (job.pendingPromptAck) {
      // An exact history URL is not proof that a preallocated prompt ID
      // was accepted. For an unacknowledged job require the original client
      // and request marker, then make the recovered acceptance durable.
      if (!provesNativePrompt(job, entry.prompt, job.promptId)) return;
      const verified = this.store.acknowledgePrompt(job, job.promptId);
      if (!verified) return;
      if (isTerminal(verified.status)) return { status: history.status };
      job = verified;
    }

    if (history.status === "canceled" || history.status === "failed") {
      const recoverable = canRecoverTerminalOutputs(job);
      const endpoint = this.client.getEndpointSignal?.(), epoch = this.identityEpoch;
      const terminal = recoverable ? { ...job, pendingTerminalOutputs: true as const } : job;
      const isCurrent = () => !endpoint?.aborted && epoch === this.identityEpoch && this.current(job);
      if (history.status === "canceled") {
        this.finalizeCanceled(terminal, "ComfyUI execution interrupted (history)", undefined,
          job.origin === "external" ? history.outputMap : undefined);
      } else {
        const errPayload = history.error ?? {};
        const rawTraceback = Array.isArray(errPayload.traceback)
          ? errPayload.traceback.slice(-24)
              .filter((line: unknown): line is string => typeof line === "string")
              .map((line: string) => line.slice(0, 400))
          : undefined;
        const field = (value: unknown, limit: number) => typeof value === "string" && value
          ? value.slice(0, limit) : undefined;
        this.finalizeError(terminal, {
          message: field(errPayload.exception_message, 1600) || "Execution failed (from history)",
          nodeId: typeof errPayload.node_id === "number" && Number.isSafeInteger(errPayload.node_id)
            ? String(errPayload.node_id) : field(errPayload.node_id, 240),
          nodeType: field(errPayload.node_type, 160),
          exceptionType: field(errPayload.exception_type, 160),
          ...(rawTraceback && rawTraceback.length > 0 ? { traceback: rawTraceback } : {}),
        }, job.origin === "external" ? history.outputMap : undefined);
      }
      // An already fetched exact terminal history can carry outputs now;
      // otherwise leave a durable hint for an explicit read after publication.
      const current = this.store.getJob(job.id);
      if (current?.status === history.status) this.recoverTerminalOutputs(current, entry, isCurrent);
      return { status: history.status };
    }

    if (history.status !== "completed") return { status: undefined };

    // A terminal status can appear before the output map is available. Keep
    // the job recoverable, including any media evidence already seen over WS.
    const refs = history.outputMap ? extractMediaRefsFromOutputMap(history.outputMap) : [];
    if (!history.outputMap || !coversObservedMedia(job, refs)) {
      this.recoverEnd(job);
      return { status: history.status, outputsPending: true as const };
    }
    await this.handlePromptSuccess(job, history.outputMap, refs);
    return { status: history.status };
  }

  private async handlePromptSuccess(
    job: ComfyJob,
    outputs: Record<string, unknown>,
    refs: ComfyMediaRef[],
  ): Promise<void> {
    const prior = this.completing.get(job.id);
    if (prior) return prior;
    const pending = this.complete(job, outputs, refs).finally(() =>
      this.completing.delete(job.id),
    );
    this.completing.set(job.id, pending);
    return pending;
  }
  private async complete(
    job: ComfyJob,
    historyOutputs: Record<string, unknown>,
    refs: ComfyMediaRef[],
  ): Promise<void> {
    const epoch = this.identityEpoch;
    if (!this.current(job)) return;
    const abort = new AbortController();
    const endpoint = this.client.getEndpointSignal?.();
    const signal = endpoint ? AbortSignal.any([abort.signal, endpoint]) : abort.signal;
    let previousCheck = -Infinity;
    const assertActive = (force = false) => {
      signal.throwIfAborted();
      if (epoch !== this.identityEpoch || !this.current(job))
        throw Error("ComfyUI archive endpoint changed.");
      if (!force && performance.now() - previousCheck < 200) return;
      previousCheck = performance.now();
      this.store.syncIfModifiedExternally();
      const live = this.store.getJob(job.id);
      if (!live || live.promptId !== job.promptId || isTerminal(live.status)) {
        if (live && isTerminal(live.status)) this.resolveWaiters(live);
        const error = new Error("ComfyUI archive job is no longer active.");
        abort.abort(error);
        throw error;
      }
      return live;
    };
    let stage: ArchiveStage | undefined;
    let unlock: (() => Promise<void>) | undefined;
    let committed = false;
    this.archiving.set(job.id, abort);
    try {
      assertActive(true);
      const root = this.store.paths.outputsDir;
      const jobOutputDir = path.join(root, job.id);
      let staged: Array<StagedOutput | undefined> = [];
      if (this.store.getSettings().archiveOutputs !== false && refs.length && safePart(job.id)) {
        try {
          // Competing native processes must not race a successful transfer
          // against an early remote-only terminal commit. This lock is per
          // job; a busy owner never blocks other jobs or unboundedly waits.
          checkedArchiveDir(root, root);
          unlock = await locks.lock(jobOutputDir, {
            realpath: false,
            retries: { retries: 4, minTimeout: 25, maxTimeout: 200 },
            onCompromised: (error) => abort.abort(error),
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ELOCKED") return;
          logger.warn("job-manager", "Could not lock media archive: " + String(error));
        }
        if (unlock) {
          // The winner may already have finished while this lock was awaited.
          assertActive(true);
          try {
            stage = new ArchiveStage(root);
          } catch (error) {
            logger.warn("job-manager", "Could not create media archive staging: " + String(error));
          }
        }
        if (stage)
          staged = await this.stageArchiveOutputs(stage, refs, signal, assertActive);
      }

      let published = new Map<string, string>();
      const ready = staged.flatMap(item => item ? [item] : []);
      if (stage && ready.length) {
        assertActive(true);
        try {
          published = stage.publish(jobOutputDir, ready);
        } catch (error) {
          // Remote references still work if the output directory or disk is unavailable.
          logger.warn("job-manager", "Could not publish media archive: " + String(error));
          stage.dispose(false);
          stage = undefined;
        }
      }

      // Preserve progress/text from newer WebSocket events during the transfer.
      job = { ...assertActive(true)! };
      if (!coversObservedMedia(job, refs)) {
        this.recoverEnd(job);
        return;
      }
      const modelSummary = inferModelSummary(job.promptGraph);
      const now = new Date().toISOString();
      const savedOutputs = refs.map((ref, idx): JobOutputMedia => {
        const archived = staged[idx];
        const localPath = archived && published.get(archived.name);
        return {
          ...ref,
          id: `asset_${job.id}_${idx + 1}`,
          kind: ref.kind || guessMediaKind(ref.filename),
          mimeType: archived?.mimeType || guessMimeType(ref.filename),
          ...(localPath ? { localPath, sizeBytes: archived.sizeBytes } : {}),
          createdAt: now,
        };
      });
      const assets: AssetRecord[] = savedOutputs.map(mediaItem => ({
        ...mediaItem,
        studioScope: job.studioScope,
        jobId: job.id,
        promptId: job.promptId,
        workflowId: job.workflowId,
        workflowName: job.workflowName,
        paramsSummary: job.paramsUsed,
        modelSummary,
        conversationId: job.conversationId,
      }));

      const durationMs = Math.max(0, Date.parse(now) - Date.parse(job.startedAt || job.createdAt));
      job.status = "completed";
      job.completedAt = now;
      job.durationMs = durationMs;
      job.outputs = savedOutputs;
      job.progress = {
        ...job.progress,
        percent: 100,
        isDeterminate: true,
        queuePosition: 0,
        label: `已完成 · 耗时 ${(durationMs / 1000).toFixed(1)} 秒`,
      };
      this.commitTerminal(job, "job_completed", assets, () => { committed = true; }, undefined, historyOutputs,
        current => coversObservedMedia(current, refs));
      if (committed) this.store.pruneOldJobs(120);
      else {
        // The store reload under its lock may see additional WS evidence
        // that arrived after our final archive-side check. Recheck history
        // rather than publishing partial outputs or silently losing the job.
        const current = this.store.getJob(job.id);
        if (current && current.promptId === job.promptId && current.comfyUrl === job.comfyUrl &&
            !coversObservedMedia(current, refs)) this.recoverEnd(current);
      }
    } finally {
      stage?.dispose(committed);
      if (this.archiving.get(job.id) === abort) this.archiving.delete(job.id);
      await unlock?.().catch(error => logger.warn("job-manager", "Archive lock release failed: " + String(error)));
    }
  }

  private async stageArchiveOutputs(
    stage: ArchiveStage,
    refs: ComfyMediaRef[],
    signal: AbortSignal,
    assertActive: (force?: boolean) => unknown,
  ) {
    const jobLimit = Math.min(this.archiveLimits.jobBytes ?? MAX_ARCHIVE_JOB_BYTES, MAX_ARCHIVE_JOB_BYTES);
    const fileLimit = Math.min(this.archiveLimits.fileBytes ?? MAX_ARCHIVE_FILE_BYTES, MAX_ARCHIVE_FILE_BYTES);
    const archived: Array<StagedOutput | undefined> = new Array(refs.length);
    let reserved = 0;
    let nextIdx = 0;
    await Promise.all(Array.from({ length: Math.min(4, refs.length) }, async () => {
      for (;;) {
        const idx = nextIdx++;
        if (idx >= refs.length || signal.aborted) return;
        const ref = refs[idx];
        const temp = path.join(stage.pending, idx + ".part");
        let bytesWritten = 0;
        let partCreated = false;
        try {
          assertActive(true);
          const maxBytes = Math.min(fileLimit, jobLimit - reserved);
          if (maxBytes < 1) continue;
          stage.assertIntact();
          const handle = await fs.promises.open(temp, "wx", 0o600);
          partCreated = true;
          let downloaded: { sizeBytes: number; mimeType: string };
          let stat: fs.Stats;
          try {
            downloaded = await this.client.streamMedia(ref, {
              signal, maxBytes,
              write: async chunk => {
                assertActive();
                if (reserved + chunk.byteLength > jobLimit)
                  throw Error("Run outputs exceed the local archive byte budget.");
                reserved += chunk.byteLength;
                bytesWritten += chunk.byteLength;
                for (let offset = 0; offset < chunk.byteLength; ) {
                  const part = await handle.write(chunk, offset, chunk.byteLength - offset);
                  if (!part.bytesWritten) throw Error("Writing the archive made no progress.");
                  offset += part.bytesWritten;
                }
              },
            });
            stat = await handle.stat();
          } finally {
            await handle.close();
          }
          if (!stat.isFile() || stat.size !== bytesWritten || downloaded.sizeBytes !== bytesWritten)
            throw Error("Device transfer did not match the local archive byte count.");
          assertActive(true);
          stage.assertIntact();
          const clean = path.basename(ref.filename).replace(/[^\w.\-()]+/g, "_");
          const ext = path.extname(clean);
          const name = (refs.length > 1 ? `${String(idx + 1).padStart(2, "0")}_` : "") +
            (clean.length <= 210 ? clean : clean.slice(0, 195) + ext.slice(0, 15));
          checkArchiveFile(temp, stat);
          fs.renameSync(temp, path.join(stage.ready, name));
          archived[idx] = { ...downloaded, name, stat };
        } catch (error) {
          reserved -= bytesWritten;
          if (!signal.aborted)
            logger.warn("job-manager", `Could not archive media ${ref.filename}: ${String(error)}`);
          if (partCreated) {
            try {
              stage.assertIntact();
              fs.unlinkSync(temp);
            } catch { /* the pending directory never publishes */ }
          }
        }
      }
    }));
    return archived;
  }

  private recordObservedMedia(promptId: string, nodeId: string, keys: readonly string[]): void {
    if (!isTextOutputNodeId(nodeId)) return;
    const job = this.find(promptId);
    if (!job || isTerminal(job.status)) return;
    const current = job.observedMediaNodes ?? [];
    const known = job.observedMediaKeys ?? [];
    if ((current.length >= 32 || current.includes(nodeId)) &&
        (known.length >= 32 || keys.every(key => known.includes(key)))) return;
    try {
      const updated = this.store.recordActiveJobMedia(job, nodeId, keys);
      if (updated) this.emit("job_updated", updated);
    } catch {
      logger.warn("job-manager", "ComfyUI media evidence could not be retained.");
    }
  }

  private recordLiveText(promptId: string, nodeId: string, captured: CapturedTextOutput, found?: ComfyJob): void {
    const job = found ?? this.find(promptId);
    if (!job || isTerminal(job.status)) return;
    try {
      const updated = this.store.updateActiveJobText(job, row => mergeJobText(row, nodeId, captured, "websocket"));
      if (updated) this.emit("job_updated", updated);
    } catch {
      // A local capture failure is not a generation error or an excuse to
      // advance the job; exact history may still be available at completion.
      logger.warn("job-manager", "ComfyUI text output could not be retained.");
    }
  }

  private finalizeError(job: ComfyJob, error: ComfyJob["error"], historyOutputs?: unknown,
    mayCommit?: (live: ComfyJob) => boolean): void {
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
    this.commitTerminal(job, "job_failed", [], undefined, undefined, historyOutputs, mayCommit);
  }

  private finalizeCanceled(job: ComfyJob, reason: string, observed?: JobObservation, historyOutputs?: unknown): boolean {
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
    return this.commitTerminal(job, "job_canceled", [], undefined, observed, historyOutputs);
  }

  private commitTerminal(
    job: ComfyJob,
    event: string,
    assets: AssetRecord[] = [],
    onCommitted?: () => void,
    observed?: JobObservation,
    historyOutputs?: unknown,
    mayCommit?: (live: ComfyJob) => boolean,
  ): boolean {
    delete job.pendingPromptAck;
    delete job.pendingAckSearchStoppedAt;
    if (!job.pendingTerminalOutputs) {
      delete job.observedMediaNodes;
      delete job.observedMediaKeys;
    }
    const actual = this.store.finishJob(job, assets, observed,
      historyOutputs === undefined ? undefined : row => mergeHistoryText(row, historyOutputs), mayCommit);
    const committed = actual === job && this.store.getJob(job.id) === actual;
    // Failed compare-and-swap must not clear recovery timers or resolve an
    // active waiter with this stale cancellation snapshot.
    if (!isTerminal(actual.status) || (!committed && actual === job)) return false;
    this.clearRecovery(job.id);
    const ackTimer = this.ackTimers.get(job.id);
    if (ackTimer) {
      clearTimeout(ackTimer);
      this.ackTimers.delete(job.id);
    }
    if (isTerminal(actual.status) && actual.status !== "completed")
      this.archiving.get(job.id)?.abort(new Error("ComfyUI job ended without a completed archive."));
    if (committed) onCommitted?.();
    this.emit("job_updated", actual);
    this.resolveWaiters(actual);
    if (committed) this.emit(event, actual);
    return committed;
  }

  private persistAndNotify(
    job: ComfyJob,
    observed?: { revision: number; promptId: string; comfyUrl?: string },
  ): boolean {
    const written = this.store.saveJob(job, observed);
    if (observed && !written) return false;
    const actual = this.store.getJob(job.id) || job;
    this.emit("job_updated", actual);
    if (isTerminal(actual.status)) this.resolveWaiters(actual);
    return written;
  }

  private resolveWaiters(job: ComfyJob): void {
    const set = this.waiters.get(job.id);
    if (!set) return;
    for (const waiter of Array.from(set)) {
      try {
        waiter.done(job);
      } catch {
        // ignore listener failure
      }
    }
  }
}

/** Legacy devices can omit queue/history metadata for an already acknowledged
 * identity. An explicit conflicting identity is never a match. */
function matchesNativePrompt(job: ComfyJob, row: unknown): boolean {
  if (!Array.isArray(row)) return row == null;
  const meta = row[3];
  return row[1] === job.promptId &&
    (!job.clientId || meta?.client_id == null || meta.client_id === job.clientId) &&
    (job.origin === "external" || meta?.agy_job_id == null || meta.agy_job_id === job.id);
}

function provesNativePrompt(job: ComfyJob, row: unknown, pid: string): boolean {
  return Array.isArray(row) && typeof pid === "string" && row[1] === pid &&
    !!job.clientId && row[3]?.client_id === job.clientId && row[3]?.agy_job_id === job.id;
}

function matchesBoundPrompt(job: ComfyJob, row: unknown): boolean {
  // For old records, the store's current/default URL is not evidence that
  // a matching prompt ID belongs to this job on the selected device.
  return job.comfyEndpointInferred ? provesNativePrompt(job, row, job.promptId) : matchesNativePrompt(job, row);
}

function mediaEvidenceKey(nodeId: string, ref: ComfyMediaRef): string {
  return createHash("sha256")
    .update(JSON.stringify([nodeId, ref.type, ref.subfolder, ref.filename]))
    .digest("hex");
}

function observedMediaKeys(nodeId: string, output: unknown): string[] {
  return extractMediaRefsFromOutputMap({ [nodeId]: output }, 32).map(ref => mediaEvidenceKey(nodeId, ref));
}

function coversObservedMedia(job: ComfyJob, refs: ComfyMediaRef[]): boolean {
  const nodes = new Set(job.observedMediaNodes);
  const keys = new Set(job.observedMediaKeys);
  if (!nodes.size && !keys.size) return true;
  const observedNodes = new Set(nodes);
  for (const ref of refs) for (const nodeId of ref.nodeIds ?? [ref.nodeId]) {
    if (nodeId === undefined) continue;
    nodes.delete(nodeId);
    // In new records exact evidence is sampled only on recorded nodes.
    if (keys.size && (observedNodes.size >= 32 || observedNodes.has(nodeId)))
      keys.delete(mediaEvidenceKey(nodeId, ref));
    if (!nodes.size && !keys.size) return true;
  }
  return false;
}

function promptIssues(value: unknown): ComfyJob["submissionIssues"] {
  if (!value || typeof value !== "object") return;
  const issues: NonNullable<ComfyJob["submissionIssues"]> = [];
  const rows = value as Record<string, { errors?: unknown } | null>;
  for (const nodeId in rows) {
    if (!Object.hasOwn(rows, nodeId)) continue;
    const errors = rows[nodeId]?.errors;
    if (!Array.isArray(errors)) continue;
    for (const error of errors) {
      if (typeof error?.message !== "string") continue;
      const message = error.message.slice(0, 450);
      const detail = typeof error.details === "string" && message.length < 447
        ? " · " + error.details.slice(0, 447 - message.length) : "";
      issues.push({
        nodeId: nodeId.slice(0, 128),
        code: typeof error.type === "string" ? error.type.slice(0, 100) : undefined,
        message: message + detail,
      });
      if (issues.length === 25) return issues;
    }
  }
  return issues.length ? issues : undefined;
}

export function isTerminal(status: ComfyJob["status"]): status is "completed" | "failed" | "canceled" {
  return status === "completed" || status === "failed" || status === "canceled";
}

export function extractMediaRefsFromOutputMap(
  outputs: Record<string, any>,
  limit = Infinity,
): ComfyMediaRef[] {
  const results: ComfyMediaRef[] = [];
  const seen = new Map<string, number>();

  for (const [nodeId, nodeOut] of Object.entries(outputs || {})) {
    if (!nodeOut || typeof nodeOut !== "object") continue;
    // Keep the original stable order/IDs for standard outputs, then discover typed
    // media in extension-specific collections (e.g. "files"/"results").
    const first = STANDARD_MEDIA_COLLECTIONS;
    for (const field of [
      ...first,
      ...Object.keys(nodeOut).filter((k) => k !== "text" && !first.includes(k)),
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
        const filename = item.filename;
        if (item.subfolder != null && typeof item.subfolder !== "string") continue;
        const subfolder = (item.subfolder ?? "").replace(/\\/g, "/");
        if (!safePart(filename) || !safeSub(subfolder)) continue;
        const type = item.type ?? "output";
        if (type !== "temp" && type !== "output" && type !== "input") continue;
        if (guessMediaKind(filename) === "unknown") continue;
        const key = JSON.stringify([
          type,
          subfolder,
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
          subfolder,
          type,
          nodeId,
          kind: guessMediaKind(filename),
          format:
            typeof item.format === "string" && item.format.length <= 160
              ? item.format
              : undefined,
        });
        if (results.length >= limit) return results;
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
