import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import locks from "proper-lockfile";
import { atomicWriteJson } from "../config/paths.js";
import { logger } from "../shared/logger.js";
import type { JobManager, SubmitJobOptions } from "./job-manager.js";
import type { PluginStore } from "../store/store.js";
import type { ComfyClient } from "../comfyui/client.js";
import type { ComfyWsMonitor } from "../comfyui/ws-monitor.js";

const batchIdPattern = /^batch_[a-f0-9]{32}$/;
const jobIdPattern = /^job_[a-f0-9]{32}$/;
const done = (status?: string) => status === "completed" || status === "failed" || status === "canceled";
type StoredPlan = Omit<SubmitJobOptions, "signal" | "beforeDispatch">;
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

/** Stores admission plans independently of high-frequency job/preview snapshots. */
export class ManagedBatches extends EventEmitter {
  private readonly folder: string;
  private watcher?: fs.FSWatcher;
  private timer?: NodeJS.Timeout;
  private running = false;
  private refreshRequested = false;
  private closed = false;

  constructor(private store: PluginStore, private jobs: JobManager, private client: ComfyClient, private ws: ComfyWsMonitor) {
    super();
    this.folder = path.join(store.paths.dataDir, "managed-batches");
  }

  start() {
    if (this.watcher || this.closed) return;
    fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    this.watcher = fs.watch(this.folder, { persistent: false }, (_event, file) => {
      if (!file || batchIdPattern.test(String(file).replace(/\.json$/, ""))) {
        this.emit("changed");
        this.kick(40);
      }
    });
    this.watcher.on("error", error => logger.warn("batches", String(error)));
    this.ws.on("open", this.wake);
    this.jobs.on("job_updated", this.wake);
    this.kick(0);
  }

  stop() {
    this.closed = true;
    this.watcher?.close();
    clearTimeout(this.timer);
    this.ws.off("open", this.wake);
    this.jobs.off("job_updated", this.wake);
  }

  private wake = () => this.kick(40);

  private kick(wait: number) {
    if (this.closed) return;
    if (this.running) {
      this.refreshRequested = true;
      return;
    }
    clearTimeout(this.timer);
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
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw Error("批次计划不可读取。");
      const batch = JSON.parse(fs.readFileSync(file, "utf8")) as Batch;
      if (!batch || batch.id !== id || typeof batch.scope !== "string" ||
          typeof batch.title !== "string" || typeof batch.endpoint !== "string" ||
          typeof batch.createdAt !== "string" || typeof batch.paused !== "boolean" ||
          typeof batch.canceled !== "boolean" || !Array.isArray(batch.entries) ||
          batch.entries.length < 1 || batch.entries.length > 8 ||
          batch.entries.some(e => !e || typeof e.jobId !== "string" ||
            !jobIdPattern.test(e.jobId) || !e.plan || e.plan.reservedJobId !== e.jobId ||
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
    if (!fs.existsSync(this.folder)) return [];
    return fs.readdirSync(this.folder).filter(file => /^batch_[a-f0-9]{32}\.json$/.test(file)).map(file => file.slice(0, -5));
  }

  private view(batch: Batch) {
    const entries = batch.entries.map((entry, index) => {
      const job = this.store.getJob(entry.jobId);
      const status = job?.status || (entry.skipped ? "skipped" : entry.dispatchFailed ? "failed" : entry.claimedAt ? "unconfirmed" : batch.canceled ? "skipped" : "staged");
      return {
        index,
        jobId: entry.jobId,
        status,
        skipped: !!entry.skipped,
        problem: entry.problem,
        params: summarizeEntryParams(entry.plan.paramsUsed),
      };
    });
    return { id: batch.id, name: batch.title, createdAt: batch.createdAt, paused: batch.paused, canceled: batch.canceled,
      waitingForDevice: this.client.getBaseUrl() !== batch.endpoint, entries };
  }

  list(scope: string) {
    this.store.syncIfModifiedExternally();
    return this.ids().flatMap(id => {
      try { const b = this.read(id); return b?.scope === scope ? [b] : []; }
      catch { return []; }
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 16).map(batch => this.view(batch));
  }

  details(scope: string, id: string) {
    this.store.syncIfModifiedExternally();
    return this.view(this.get(scope, id));
  }

  private get(scope: string, id: string) {
    const batch = this.read(id);
    if (!batch || batch.scope !== scope) throw Error("当前 Studio 中找不到该批次。");
    return batch;
  }

  async create(info: { id: string; scope: string; title: string; endpoint: string; paused?: boolean; plans: StoredPlan[] }) {
    this.start();
    if (!info.plans.length || info.plans.length > 8 ||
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
      if (Buffer.byteLength(JSON.stringify(batch), "utf8") > 8 * 1024 * 1024) throw Error("批次计划超过 8 MiB。");
      atomicWriteJson(file, batch);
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
        atomicWriteJson(file, batch);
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
      row.canceled = true;
      return true;
    });
    this.store.syncIfModifiedExternally();
    const results = [];
    for (const entry of batch.entries) {
      if (entry.skipped && !entry.claimedAt) continue;
      const j = this.store.getJob(entry.jobId);
      if (!j) {
        if (entry.claimedAt && !entry.dispatchFailed)
          results.push({ jobId: entry.jobId, status: "unconfirmed" });
        continue;
      }
      if (done(j.status)) continue;
      if (j.pendingPromptAck) {
        results.push({ jobId: j.id, status: "unconfirmed" });
        continue;
      }
      try { results.push({ jobId: j.id, status: (await this.jobs.cancelJob(j.id)).status }); }
      catch { results.push({ jobId: j.id, status: "unconfirmed" }); }
    }
    return { batch: this.view(batch), results };
  }

  failedPlans(scope: string, id: string, jobId?: string) {
    this.store.syncIfModifiedExternally();
    const batch = this.get(scope, id);
    const failed = batch.entries.filter(entry =>
      (!jobId || entry.jobId === jobId) &&
      (entry.dispatchFailed || this.store.getJob(entry.jobId)?.status === "failed"),
    );
    if (!failed.length) throw Error(jobId ? "指定的批次项未处于明确的失败状态。" : "此批次没有明确失败的任务。");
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
          const snapshot = this.read(id);
          if (!snapshot || snapshot.paused || snapshot.canceled ||
              snapshot.endpoint !== this.client.getBaseUrl() ||
              !snapshot.entries.some(entry => !entry.claimedAt && !entry.skipped))
            continue;
          active = true;
          await this.dispatchOne(snapshot);
        } catch (error) {
          // A malformed, unreadable or locked batch cannot stall others.
          logger.warn("batches", `Could not advance ${id}: ${String(error).slice(0, 420)}`);
        }
      }
    } finally {
      this.running = false;
      const refresh = this.refreshRequested;
      this.refreshRequested = false;
      if (!this.timer && (refresh || active)) this.kick(refresh ? 40 : 3500);
    }
  }

  private async dispatchOne(snapshot: Batch) {
    const { id, scope } = snapshot;
    let claim: Entry | undefined;
    await this.change(scope, id, batch => {
      if (this.closed || batch.paused || batch.canceled || batch.endpoint !== this.client.getBaseUrl())
        return false;
      this.store.syncIfModifiedExternally();
      if (batch.entries.some(entry => entry.claimedAt && !entry.dispatchFailed && !done(this.store.getJob(entry.jobId)?.status))) return false;
      const next = batch.entries.find(entry => !entry.claimedAt && !entry.skipped);
      if (!next) return false;
      next.claimedAt = Date.now();
      claim = next;
      return true;
    });
    if (!claim) return;
    const picked = claim;
    try {
      const job = await this.jobs.submitWorkflow({
        ...picked.plan,
        beforeDispatch: () => {
          // Preflight can await the catalog/connection for seconds. Re-read
          // this admission at the last safe point before the durable write.
          const live = this.get(scope, id);
          const item = live.entries.find(e => e.jobId === picked.jobId);
          if (this.closed || live.paused || live.canceled ||
              live.endpoint !== this.client.getBaseUrl() ||
              item?.claimedAt !== picked.claimedAt || item?.skipped)
            throw new DispatchWithdrawn("批次已暂停、取消或切换设备；未提交此任务。");
        },
      });
      if (job.submissionStatus === "rejected") {
        if (!this.get(scope, id).canceled) await this.pause(scope, id, true);
      } else if (this.get(scope, id).canceled && !job.pendingPromptAck && !done(job.status)) {
        await this.jobs.cancelJob(job.id);
      }
    } catch (error) {
      const issue = String(error).slice(0, 420);
      await this.change(scope, id, row => {
        const attempted = row.entries.find(entry => entry.jobId === picked.jobId);
        if (!attempted || attempted.claimedAt !== picked.claimedAt) return false;
        this.store.syncIfModifiedExternally();
        const noDurableJob = !this.store.getJob(attempted.jobId);
        if (error instanceof DispatchWithdrawn && noDurableJob) {
          // This worker proved that no request was sent. A resumed batch may
          // claim this exact reservation again; never do this after a crash.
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
