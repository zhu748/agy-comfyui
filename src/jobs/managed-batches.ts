import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import locks from "proper-lockfile";
import { atomicWriteFile } from "../config/paths.js";
import { logger } from "../shared/logger.js";
import type { JobManager, SubmitJobOptions } from "./job-manager.js";
import type { ComfyJob } from "../shared/types.js";
import type { PluginStore } from "../store/store.js";
import type { ComfyClient } from "../comfyui/client.js";
import type { ComfyWsMonitor } from "../comfyui/ws-monitor.js";
import { batchIdPattern, isBatchJobTerminal, managedJobIdPattern as jobIdPattern, readBatchTerminal } from "./batch-terminal.js";

type StoredPlan = Omit<SubmitJobOptions, "signal" | "beforeDispatch" | "verifyCatalog" | "verifiedCatalog" | "managedBatchId">;
class DispatchWithdrawn extends Error {}

type Entry = {
  jobId: string;
  plan: StoredPlan;
  claimedAt?: number;
  skipped?: boolean;
  dispatchFailed?: boolean;
  problem?: string;
};
type Batch = {
  id: string; scope: string; title: string; endpoint: string; createdAt: string;
  paused: boolean; canceled: boolean; entries: Entry[];
};
type BatchIdentity = Pick<Batch, "id" | "scope" | "endpoint">;
type EntryIdentity = Pick<Entry, "jobId" | "claimedAt">;
type BatchProjection = Omit<Batch, "entries"> & {
  entries: (EntryIdentity & Pick<Entry, "skipped" | "dispatchFailed" | "problem"> & {
    params: Record<string, unknown>;
  })[];
};
const MAX_BATCH_BYTES = 8 * 1024 * 1024;
// Allow every entry's claim timestamp, flags and even a fully escaped,
// 420-code-unit diagnostic to be added without making its file unreadable.
const MAX_ENTRIES = 8;
const BATCH_MUTATION_HEADROOM = MAX_ENTRIES * (420 * 6 + 128);
const MAX_CACHED_BATCH_PROJECTIONS = 4096;
const MAX_CACHED_BATCH_PROJECTION_BYTES = 16 * 1024 * 1024;
const MAX_ONE_PROJECTION_BYTES = 16 * 1024;
const FALLBACK_SCAN_MS = 3500;
type Diagnostics = {
  blockingJobId?: string;
  nextJobId?: string;
} & (
  | { state: "canceled"; reason: "batch_canceled"; nextAction: "none" }
  | { state: "done"; reason: "all_entries_terminal"; nextAction: "none" }
  | { state: "wrong_endpoint"; reason: "endpoint_mismatch"; nextAction: "switch_endpoint" }
  | { state: "unconfirmed"; reason: "claim_without_job" | "submission_unresolved"; nextAction: "verify_submission" }
  | { state: "paused"; reason: "batch_paused"; nextAction: "resume_batch" }
  | { state: "missing_ws"; reason: "websocket_disconnected"; nextAction: "restore_websocket" }
  | { state: "active_job"; reason: "job_in_flight"; nextAction: "wait_for_job" }
  | { state: "dispatchable"; reason: "ready_to_dispatch"; nextAction: "wait_for_dispatch" }
);

function summarizeEntryParams(params?: Record<string, unknown>) {
  if (!params) return {};
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(params)) {
    if (Object.keys(out).length >= 6) break;
    if (!["string", "number", "boolean"].includes(typeof val)) continue;
    if (/seed|steps|cfg|denoise|width|height|sampler|scheduler|strength|guidance|positive|prompt/i.test(key)) {
      out[key] = typeof val === "string" ? val.slice(0, 80) : val;
    }
  }
  if (Object.keys(out).length === 0) {
    for (const [key, val] of Object.entries(params)) {
      if (Object.keys(out).length >= 4) break;
      if (["string", "number", "boolean"].includes(typeof val)) {
        out[key] = typeof val === "string" ? val.slice(0, 80) : val;
      }
    }
  }
  return out;
}

function projectBatch(batch: Batch): BatchProjection {
  return {
    id: batch.id, scope: batch.scope, title: batch.title, endpoint: batch.endpoint,
    createdAt: batch.createdAt, paused: batch.paused, canceled: batch.canceled,
    entries: batch.entries.map(entry => ({
      jobId: entry.jobId,
      claimedAt: entry.claimedAt ? 1 : undefined,
      skipped: !!entry.skipped,
      dispatchFailed: !!entry.dispatchFailed,
      problem: typeof entry.problem === "string" ? entry.problem.slice(0, 420) : undefined,
      params: summarizeEntryParams(entry.plan.paramsUsed),
    })),
  };
}

/** Stores admission plans independently of high-frequency job/preview snapshots. */
export class ManagedBatches extends EventEmitter {
  private readonly folder: string;
  private started = false;
  private watcher?: fs.FSWatcher;
  private storeWatcher?: fs.FSWatcher;
  private timer?: NodeJS.Timeout;
  private timerAt = 0;
  private running = false;
  private refreshRequested = false;
  private closed = false;
  private readonly lifecycle = new AbortController();
  private pendingPreflight?: Promise<void>;
  // Cache only the read-side projection of unchanged files, never raw
  // prompts/catalogs or a previous view of live job state.
  private projections = new Map<string, { stamp: string; value: BatchProjection; bytes: number }>();
  private projectionBytes = 0;

  constructor(private store: PluginStore, private jobs: JobManager, private client: ComfyClient, private ws: ComfyWsMonitor) {
    super();
    this.folder = path.join(store.paths.dataDir, "managed-batches");
  }

  start() {
    if (this.started || this.closed) return;
    fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    this.started = true;
    try {
      const watcher = fs.watch(this.folder, { persistent: false }, (_event, file) => {
        if (!file || batchIdPattern.test(String(file).replace(/\.json$/, ""))) {
          this.emit("changed");
          this.kick(40);
        }
      });
      this.watcher = watcher;
      watcher.on("close", () => {
        if (this.watcher === watcher) {
          this.watcher = undefined;
          this.kick(40);
        }
      });
      watcher.on("error", error => {
        logger.warn("batches", String(error));
        watcher.close();
      });
    } catch (error) { logger.warn("batches", String(error)); }
    // The MCP server and Sidecar can commit the terminal record independently.
    // React to the store rename without waiting for the periodic safety scan.
    try {
      const storeName = path.basename(this.store.paths.storeFile);
      this.storeWatcher = fs.watch(this.store.paths.dataDir, {persistent:false}, (_event,file) => {
        if (!file || String(file) === storeName) this.kick(120);
      });
      this.storeWatcher.on("error", error => logger.warn("batches", String(error)));
    } catch (error) { logger.warn("batches", String(error)); }
    this.ws.on("open", this.wake);
    this.jobs.on("job_updated", this.wakeOnTerminal);
    this.kick(0);
  }

  stop() {
    this.closed = true;
    this.lifecycle.abort(new DispatchWithdrawn("批次调度器已停止；未提交此任务。"));
    this.watcher?.close();
    this.storeWatcher?.close();
    clearTimeout(this.timer);
    this.ws.off("open", this.wake);
    this.jobs.off("job_updated", this.wakeOnTerminal);
    // Do not let a graceful process exit interrupt release of a proven
    // unposted claim. A sent prompt already has a durable reservation.
    return this.pendingPreflight ?? Promise.resolve();
  }

  private wake = () => this.kick(40);
  private wakeOnTerminal = (job: ComfyJob) => {
    if (isBatchJobTerminal(job.status)) this.wake();
  };

  private kick(wait: number) {
    if (this.closed) return;
    if (this.running) {
      this.refreshRequested = true;
      return;
    }
    const due = performance.now() + wait;
    if (this.timer && this.timerAt <= due) return;
    clearTimeout(this.timer);
    this.timerAt = due;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.advance().catch(error => logger.warn("batches", String(error)));
    }, wait).unref();
  }

  private file(id: string) {
    if (!batchIdPattern.test(id)) throw Error("批次 ID 无效。");
    return path.join(this.folder, id + ".json");
  }

  private read(id: string): Batch | undefined {
    const file = this.file(id);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > MAX_BATCH_BYTES) throw Error("批次计划不可读取。");
      const batch = JSON.parse(fs.readFileSync(file, "utf8")) as Batch;
      if (!batch || batch.id !== id || typeof batch.scope !== "string" ||
          typeof batch.title !== "string" || typeof batch.endpoint !== "string" ||
          typeof batch.createdAt !== "string" || typeof batch.paused !== "boolean" ||
          typeof batch.canceled !== "boolean" || !Array.isArray(batch.entries) ||
          batch.entries.length < 1 || batch.entries.length > MAX_ENTRIES ||
          batch.entries.some(e => !e || typeof e.jobId !== "string" ||
            !jobIdPattern.test(e.jobId) || !e.plan || e.plan.reservedJobId !== e.jobId ||
            (e.plan.expectedCatalogStamp !== undefined && !/^[a-f0-9]{64}$/.test(e.plan.expectedCatalogStamp)) ||
            e.plan.studioScope !== batch.scope || e.plan.endpoint !== batch.endpoint) ||
          new Set(batch.entries.map(e => e.jobId)).size !== batch.entries.length)
        throw Error("批次计划不完整。");
      return batch;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  private ids() {
    const ids = fs.existsSync(this.folder)
      ? fs.readdirSync(this.folder).filter(file => /^batch_[a-f0-9]{32}\.json$/.test(file)).map(file => file.slice(0, -5))
      : [];
    if (this.projections.size) {
      const present = new Set(ids);
      for (const id of this.projections.keys()) if (!present.has(id)) this.dropProjection(id);
    }
    return ids;
  }

  private dropProjection(id: string) {
    this.projectionBytes -= this.projections.get(id)?.bytes ?? 0;
    this.projections.delete(id);
  }

  private projectionStamp(file: string) {
    const st = fs.lstatSync(file, { bigint: true });
    if (!st.isFile() || st.size > MAX_BATCH_BYTES) throw Error("批次计划不可读取。");
    // Atomic writers can replace an equally long document within the same
    // millisecond; using only mtime or file size would reuse its stale scope.
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  }

  private readProjection(id: string): BatchProjection | undefined {
    const file = this.file(id);
    try {
      const stamp = this.projectionStamp(file);
      const cached = this.projections.get(id);
      if (cached?.stamp === stamp) return cached.value;
      if (cached) this.dropProjection(id);
      const batch = this.read(id);
      if (!batch) return;
      const value = projectBatch(batch);
      const bytes = Buffer.byteLength(JSON.stringify(value));
      if (bytes <= MAX_ONE_PROJECTION_BYTES && this.projections.size < MAX_CACHED_BATCH_PROJECTIONS &&
          this.projectionBytes + bytes <= MAX_CACHED_BATCH_PROJECTION_BYTES && this.projectionStamp(file) === stamp) {
        this.projections.set(id, { stamp, value, bytes });
        this.projectionBytes += bytes;
      }
      return value;
    } catch (error) {
      this.dropProjection(id);
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  private ownedJob(batch: BatchIdentity, entry: Pick<Entry, "jobId">): ComfyJob | undefined {
    const job = this.store.getJob(entry.jobId);
    if (job?.id === entry.jobId && job.studioScope === batch.scope && job.comfyUrl === batch.endpoint &&
      (!job.managedBatchId || job.managedBatchId === batch.id))
      return job;
  }

  private terminalEvidence(batch: BatchIdentity, entry: EntryIdentity) {
    if (!entry.claimedAt) return;
    return readBatchTerminal(this.store.paths.dataDir, {
      batchId: batch.id, jobId: entry.jobId, scope: batch.scope, endpoint: batch.endpoint,
    });
  }

  private hasInFlight(batch: BatchIdentity & { entries: (EntryIdentity & Pick<Entry,"dispatchFailed">)[] }) {
    return batch.entries.some(entry => entry.claimedAt && !entry.dispatchFailed &&
      !isBatchJobTerminal(this.ownedJob(batch,entry)?.status ?? this.terminalEvidence(batch,entry)));
  }

  private view(batch: Batch) {
    return this.viewProjection(projectBatch(batch));
  }

  private entryStatus(batch: BatchIdentity & {canceled:boolean}, entry: EntryIdentity & Pick<Entry,"skipped"|"dispatchFailed">) {
    const job = this.ownedJob(batch, entry);
    const recorded = job?.pendingPromptAck && !isBatchJobTerminal(job.status) ? "unresolved" : job?.status;
    return recorded ?? this.terminalEvidence(batch, entry) ??
      (entry.skipped ? "skipped" : entry.dispatchFailed ? "failed" : entry.claimedAt ? "unconfirmed" : batch.canceled ? "skipped" : "staged");
  }

  private viewProjection(batch: BatchProjection) {
    const entries = batch.entries.map((entry, index) => {
      return {
        index,
        jobId: entry.jobId,
        status: this.entryStatus(batch, entry),
        skipped: !!entry.skipped,
        problem: entry.problem,
        // Return a fresh bounded DTO; downstream formatting must not be able
        // to mutate the projection shared with a later snapshot.
        params: { ...entry.params },
      };
    });
    const waitingForDevice = this.client.getBaseUrl() !== batch.endpoint;
    const diagnostics = (): Diagnostics => {
      if (batch.canceled) return { state: "canceled", reason: "batch_canceled", nextAction: "none" };
      const nextJobId = entries.find(e => e.status === "staged")?.jobId;
      const unconfirmed = entries.find(e => e.status === "unconfirmed" || e.status === "unresolved");
      const active = entries.find(e => e.status === "queued" || e.status === "running");
      if (!nextJobId && !unconfirmed && !active)
        return { state: "done", reason: "all_entries_terminal", nextAction: "none" };
      const next = nextJobId ? { nextJobId } : {};
      if (waitingForDevice)
        return { state: "wrong_endpoint", reason: "endpoint_mismatch", nextAction: "switch_endpoint", ...next };
      if (unconfirmed)
        return { state: "unconfirmed", reason: unconfirmed.status === "unconfirmed" ? "claim_without_job" : "submission_unresolved",
          blockingJobId: unconfirmed.jobId, nextAction: "verify_submission", ...next };
      if (batch.paused && nextJobId) return { state: "paused", reason: "batch_paused", nextAction: "resume_batch", ...next };
      if (!this.ws.getStatus().connected)
        return { state: "missing_ws", reason: "websocket_disconnected", nextAction: "restore_websocket", ...next };
      if (active)
        return { state: "active_job", reason: "job_in_flight", blockingJobId: active.jobId, nextAction: "wait_for_job", ...next };
      return { state: "dispatchable", reason: "ready_to_dispatch", nextAction: "wait_for_dispatch", ...next };
    };
    return { id: batch.id, name: batch.title, createdAt: batch.createdAt, paused: batch.paused, canceled: batch.canceled,
      waitingForDevice, entries, diagnostics: diagnostics() };
  }

  list(scope: string) {
    this.store.syncIfModifiedExternally();
    return this.ids().flatMap(id => {
      try { const b = this.readProjection(id); return b?.scope === scope ? [b] : []; }
      catch { return []; }
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 16).map(batch => this.viewProjection(batch));
  }

  details(scope: string, id: string) {
    this.store.syncIfModifiedExternally();
    const batch = this.readProjection(id);
    if (!batch || batch.scope !== scope) throw Error("当前 Studio 中找不到该批次。");
    return this.viewProjection(batch);
  }

  private get(scope: string, id: string) {
    const batch = this.read(id);
    if (!batch || batch.scope !== scope) throw Error("当前 Studio 中找不到该批次。");
    return batch;
  }

  private writeBatch(file: string, batch: Batch, admission?: { beforeCommit?: () => void }) {
    // Check the exact bytes we publish; the generic pretty JSON writer can
    // expand indented/staged graphs past the bounded reader's limit.
    const content = JSON.stringify(batch);
    const limit = MAX_BATCH_BYTES - (admission ? BATCH_MUTATION_HEADROOM : 0);
    if (Buffer.byteLength(content) > limit)
      throw Error("批次计划过大，无法在 8 MiB 内安全保存。");
    admission?.beforeCommit?.();
    atomicWriteFile(file, content);
  }

  async create(info: {
    id: string; scope: string; title: string; endpoint: string; paused?: boolean; plans: StoredPlan[];
    /** Synchronous caller fence for creating a new batch only; never stored or applied to a replay. */
    beforeCommit?: () => void;
  }) {
    this.start();
    if (!info.plans.length || info.plans.length > MAX_ENTRIES ||
        info.plans.some(plan => !plan.reservedJobId || !jobIdPattern.test(plan.reservedJobId) ||
          plan.studioScope !== info.scope || plan.endpoint !== info.endpoint) ||
        new Set(info.plans.map(plan => plan.reservedJobId)).size !== info.plans.length) {
      throw Error("批次计划不完整。");
    }
    const file = this.file(info.id);
    const unlock = await locks.lock(file, { realpath: false, retries: { retries: 5, minTimeout: 40 } });
    try {
      const old = this.read(info.id);
      if (old) {
        if (old.scope !== info.scope) throw Error("当前 Studio 中找不到该批次。");
        return this.view(old);
      }
      const batch: Batch = {
        id: info.id, scope: info.scope, title: info.title, endpoint: info.endpoint, createdAt: new Date().toISOString(),
        paused: !!info.paused, canceled: false, entries: info.plans.map(plan => ({ jobId: plan.reservedJobId!, plan })),
      };
      this.writeBatch(file, batch, info);
      this.emit("changed");
      this.wake();
      return this.view(batch);
    } finally { await unlock(); }
  }

  private async change(scope: string, id: string, mutate: (batch: Batch) => boolean) {
    const file = this.file(id);
    const unlock = await locks.lock(file, { realpath: false, retries: { retries: 5, minTimeout: 40 } });
    try {
      const batch = this.get(scope, id);
      if (mutate(batch)) {
        this.writeBatch(file, batch);
        this.emit("changed");
      }
      return batch;
    } finally { await unlock(); }
  }

  async pause(scope: string, id: string, paused: boolean) {
    const batch = await this.change(scope, id, row => {
      if (row.canceled) throw Error("此批次已取消。");
      row.paused = paused;
      return true;
    });
    this.wake();
    return this.view(batch);
  }

  async skipEntry(scope: string, id: string, jobId: string) {
    const batch = await this.change(scope, id, row => {
      if (row.canceled) throw Error("此批次已取消。");
      const entry = row.entries.find(e => e.jobId === jobId);
      if (!entry) throw Error("找不到指定批次项。");
      if (entry.skipped) return false;
      if (entry.claimedAt) throw Error("该批次项已提交到设备，请改用取消任务。");
      entry.skipped = true;
      return true;
    });
    this.wake();
    return this.view(batch);
  }

  async cancel(scope: string, id: string) {
    const batch = await this.change(scope, id, row => {
      if (row.canceled) return false;
      row.canceled = true;
      return true;
    });
    this.store.syncIfModifiedExternally();
    const results = [];
    for (const entry of batch.entries) {
      if (entry.skipped && !entry.claimedAt) continue;
      const j = this.ownedJob(batch, entry);
      if (!j) {
        if (entry.claimedAt && !entry.dispatchFailed && !this.terminalEvidence(batch, entry))
          results.push({ jobId: entry.jobId, status: "unconfirmed" });
        continue;
      }
      if (isBatchJobTerminal(j.status)) continue;
      if (j.pendingPromptAck) {
        results.push({ jobId: j.id, status: "unconfirmed" });
        continue;
      }
      try {
        const {job,receipt} = await this.jobs.cancelJobWithReceipt(j.id);
        results.push({jobId:j.id,status:job.status,receipt});
      }
      catch { results.push({ jobId: j.id, status: "unconfirmed" }); }
    }
    this.store.syncIfModifiedExternally();
    const view = this.view(batch);
    const unfinishedCount = view.entries.filter(entry => ["queued","running","unresolved","unconfirmed"].includes(entry.status)).length;
    return { batch:view, results, unfinishedCount };
  }

  failedPlans(scope: string, id: string, jobId?: string) {
    this.store.syncIfModifiedExternally();
    const batch = this.get(scope, id);
    const failed = batch.entries.filter(entry =>
      (!jobId || entry.jobId === jobId) && this.entryStatus(batch, entry) === "failed",
    );
    return { endpoint: batch.endpoint, title: batch.title, entries: failed };
  }

  private async advance() {
    if (this.closed || this.running || !this.ws.getStatus().connected) return;
    this.running = true;
    let active = false;
    try {
      this.store.syncIfModifiedExternally();
      for (const id of this.ids()) {
        if (this.closed) break;
        try {
          const snapshot = this.readProjection(id);
          if (!snapshot || snapshot.paused || snapshot.canceled ||
              snapshot.endpoint !== this.client.getBaseUrl() ||
              !snapshot.entries.some(entry => !entry.claimedAt && !entry.skipped))
            continue;
          active = true;
          if (!this.hasInFlight(snapshot)) await this.dispatchOne(snapshot);
        } catch (error) {
          // A malformed, unreadable or locked batch cannot stall others.
          logger.warn("batches", `Could not advance ${id}: ${String(error).slice(0, 420)}`);
        }
      }
    } finally {
      this.running = false;
      const refresh = this.refreshRequested;
      this.refreshRequested = false;
      // A filesystem may not support notifications (e.g. a network
      // volume). Keep scanning the local index even after a paused/empty
      // pass, so another process can still create/resume a durable batch.
      // An idle scan never touches the ComfyUI API.
      if (!this.timer && (refresh || active || !this.watcher)) this.kick(refresh ? 40 : FALLBACK_SCAN_MS);
    }
  }

  private async dispatchOne(snapshot: BatchIdentity) {
    let preflightFinished!: () => void;
    this.pendingPreflight = new Promise<void>(resolve => { preflightFinished = resolve; });
    try {
      await this.claimAndSubmit(snapshot, preflightFinished);
    } finally {
      preflightFinished();
      this.pendingPreflight = undefined;
    }
  }

  private async claimAndSubmit(snapshot: BatchIdentity, preflightFinished: () => void) {
    const { id, scope } = snapshot;
    const endpoint = this.client.getEndpointSignal?.();
    const signal = endpoint ? AbortSignal.any([this.lifecycle.signal, endpoint]) : this.lifecycle.signal;
    let claim: Entry | undefined;
    await this.change(scope, id, batch => {
      if (this.closed || batch.paused || batch.canceled || batch.endpoint !== this.client.getBaseUrl())
        return false;
      this.store.syncIfModifiedExternally();
      if (this.hasInFlight(batch)) return false;
      const next = batch.entries.find(entry => !entry.claimedAt && !entry.skipped);
      if (!next) return false;
      next.claimedAt = Date.now();
      claim = next;
      return true;
    });
    if (!claim) return;
    const picked = claim;
    let crossedAdmissionFence = false;
    try {
      signal.throwIfAborted();
      const job = await this.jobs.submitWorkflow({
        ...picked.plan,
        managedBatchId: id,
        signal,
        beforeDispatch: () => {
          // Preflight can await the catalog/connection for seconds. Re-read
          // this admission at the last safe point before the durable write.
          const live = this.get(scope, id);
          const item = live.entries.find(e => e.jobId === picked.jobId);
          if (this.closed || live.paused || live.canceled ||
              live.endpoint !== this.client.getBaseUrl() ||
              item?.claimedAt !== picked.claimedAt || item?.skipped)
            throw new DispatchWithdrawn("批次已暂停、取消或切换设备；未提交此任务。");
          crossedAdmissionFence = true;
          preflightFinished();
        },
      });
      if (job.submissionStatus === "rejected") {
        if (!this.get(scope, id).canceled) await this.pause(scope, id, true);
      } else if (this.get(scope, id).canceled && !job.pendingPromptAck && !isBatchJobTerminal(job.status)) {
        await this.jobs.cancelJob(job.id);
      }
    } catch (error) {
      const issue = String(error).slice(0, 420);
      await this.change(scope, id, row => {
        const attempted = row.entries.find(entry => entry.jobId === picked.jobId);
        if (!attempted || attempted.claimedAt !== picked.claimedAt) return false;
        this.store.syncIfModifiedExternally();
        // Even an inconsistent store row occupying the reservation is not
        // permission to mark it safe to retry.
        const noDurableJob = !this.store.getJob(attempted.jobId) && !this.terminalEvidence(row, attempted);
        const withdrawn = error instanceof DispatchWithdrawn || signal.aborted || row.paused ||
          row.canceled || row.endpoint !== this.client.getBaseUrl() || !this.ws.getStatus().connected;
        if (!crossedAdmissionFence && withdrawn && noDurableJob) {
          // The worker never reached the synchronous send boundary, even if
          // catalog/route/WS preflight failed before its admission callback.
          // Only this live worker can release its claim; never infer this
          // from a missing job after a process crash or an ambiguous POST.
          delete attempted.claimedAt;
          delete attempted.problem;
          return true;
        }
        row.paused = true;
        attempted.problem = issue;
        attempted.dispatchFailed = noDurableJob;
        return true;
      });
    }
  }
}
