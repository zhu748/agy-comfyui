import fs from "node:fs";
import path from "node:path";
import { logger } from "../shared/logger.js";
import type {
  AssetRecord,
  ComfyJob,
  PluginSettings,
  StoreSnapshot,
  WorkflowRecord,
} from "../shared/types.js";
import {
  atomicWriteJson,
  ensureRuntimeDirs,
  getRuntimePaths,
  isWithinDir,
  recordRuntimePointer,
  resolveDataDir,
  sanitizeSlug,
  type RuntimePaths,
} from "../config/paths.js";

export function createDefaultSettings(paths: RuntimePaths): PluginSettings {
  return {
    comfyUrl: process.env.COMFYUI_URL || "http://127.0.0.1:8188",
    autoDetect: true,
    allowRemote: false,
    extraAllowedDirs: [],
    outputArchiveDir: paths.outputsDir,
    defaultTimeoutSec: 300,
    language: "zh-CN",
    notifyMode: "none",
    autoWakeOriginalConversation: false,
    debugLogging: false,
    wsReconnectMaxDelayMs: 15000,
  };
}

export class PluginStore {
  readonly paths: RuntimePaths;
  private state: StoreSnapshot;
  private lastLoadedMtimeMs = 0;

  constructor(dataDir = resolveDataDir()) {
    this.paths = getRuntimePaths(dataDir);
    ensureRuntimeDirs(this.paths);
    recordRuntimePointer(this.paths.dataDir);
    this.state = {
      version: 1,
      settings: createDefaultSettings(this.paths),
      workflows: {},
      jobs: {},
      assets: {},
      pendingWakeups: [],
    };
    this.load();
  }

  load(): void {
    if (!fs.existsSync(this.paths.storeFile)) {
      this.save();
      return;
    }
    try {
      const stat = fs.statSync(this.paths.storeFile);
      const raw = JSON.parse(fs.readFileSync(this.paths.storeFile, "utf8")) as Partial<StoreSnapshot>;
      const defaults = createDefaultSettings(this.paths);
      this.state = {
        version: 1,
        settings: {
          ...defaults,
          ...(raw.settings || {}),
          outputArchiveDir: raw.settings?.outputArchiveDir || defaults.outputArchiveDir,
        },
        workflows: raw.workflows || {},
        jobs: raw.jobs || {},
        assets: raw.assets || {},
        pendingWakeups: Array.isArray(raw.pendingWakeups) ? raw.pendingWakeups : [],
      };
      this.lastLoadedMtimeMs = stat.mtimeMs;
      logger.setDebug(this.state.settings.debugLogging);
    } catch (err: any) {
      logger.warn("store", `Failed to load store.json, keeping safe state: ${err?.message || err}`);
    }
  }

  syncIfModifiedExternally(): boolean {
    try {
      if (!fs.existsSync(this.paths.storeFile)) return false;
      const stat = fs.statSync(this.paths.storeFile);
      if (stat.mtimeMs > this.lastLoadedMtimeMs + 1) {
        this.load();
        return true;
      }
    } catch {
      // ignore transient stat errors during atomic rename
    }
    return false;
  }

  save(): void {
    ensureRuntimeDirs(this.paths);
    atomicWriteJson(this.paths.storeFile, this.state);
    try {
      this.lastLoadedMtimeMs = fs.statSync(this.paths.storeFile).mtimeMs;
    } catch {
      // ignore
    }
  }

  getSettings(): PluginSettings {
    return { ...this.state.settings };
  }

  updateSettings(patch: Partial<PluginSettings>): PluginSettings {
    const next: PluginSettings = {
      ...this.state.settings,
      ...patch,
      extraAllowedDirs: Array.isArray(patch.extraAllowedDirs)
        ? patch.extraAllowedDirs
        : this.state.settings.extraAllowedDirs,
    };
    this.state.settings = next;
    logger.setDebug(next.debugLogging);
    this.save();
    return { ...next };
  }

  getAuthorizedDirs(): string[] {
    const dirs = [
      this.paths.dataDir,
      this.paths.outputsDir,
      this.paths.workflowsDir,
      this.paths.skillsDir,
      this.paths.tmpDir,
      process.cwd(),
      ...this.state.settings.extraAllowedDirs,
    ];
    if (this.state.settings.comfyOutputDir) dirs.push(this.state.settings.comfyOutputDir);
    if (this.state.settings.comfyWorkflowsDir) dirs.push(this.state.settings.comfyWorkflowsDir);
    if (this.state.settings.comfyModelsDir) dirs.push(this.state.settings.comfyModelsDir);
    return Array.from(new Set(dirs.filter(Boolean).map((d) => path.resolve(d))));
  }

  // --- Workflows ---

  listWorkflows(): WorkflowRecord[] {
    return Object.values(this.state.workflows).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  getWorkflow(idOrName: string): WorkflowRecord | undefined {
    if (this.state.workflows[idOrName]) {
      return this.state.workflows[idOrName];
    }
    const lower = idOrName.trim().toLowerCase();
    return Object.values(this.state.workflows).find(
      (w) => w.id.toLowerCase() === lower || w.name.toLowerCase() === lower,
    );
  }

  resolveUniqueWorkflowId(desiredName: string): string {
    const base = sanitizeSlug(desiredName, "workflow");
    if (!this.state.workflows[base] && !fs.existsSync(path.join(this.paths.workflowsDir, `${base}.json`))) {
      return base;
    }
    let idx = 2;
    while (
      this.state.workflows[`${base}-${idx}`] ||
      fs.existsSync(path.join(this.paths.workflowsDir, `${base}-${idx}.json`))
    ) {
      idx += 1;
    }
    return `${base}-${idx}`;
  }

  upsertWorkflow(record: WorkflowRecord, options: { overwrite?: boolean } = {}): WorkflowRecord {
    const existing = this.state.workflows[record.id];
    const id = existing && !options.overwrite ? this.resolveUniqueWorkflowId(record.id) : record.id;
    const saved: WorkflowRecord = { ...record, id };
    this.state.workflows[id] = saved;
    atomicWriteJson(path.join(this.paths.workflowsDir, `${id}.json`), saved.rawWorkflow);
    this.save();
    return saved;
  }

  deleteWorkflow(id: string): boolean {
    if (!this.state.workflows[id]) return false;
    delete this.state.workflows[id];
    const wfFile = path.join(this.paths.workflowsDir, `${id}.json`);
    if (fs.existsSync(wfFile)) {
      fs.rmSync(wfFile, { force: true });
    }
    this.save();
    return true;
  }

  // --- Jobs ---

  listJobs(filter?: {
    status?: ComfyJob["status"];
    conversationId?: string;
    limit?: number;
  }): ComfyJob[] {
    let jobs = Object.values(this.state.jobs);
    if (filter?.status) {
      jobs = jobs.filter((j) => j.status === filter.status);
    }
    if (filter?.conversationId) {
      jobs = jobs.filter((j) => j.conversationId === filter.conversationId);
    }
    jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (filter?.limit && filter.limit > 0) {
      jobs = jobs.slice(0, filter.limit);
    }
    return jobs;
  }

  getJob(jobId: string): ComfyJob | undefined {
    return this.state.jobs[jobId];
  }

  getJobByPromptId(promptId: string): ComfyJob | undefined {
    return Object.values(this.state.jobs).find((j) => j.promptId === promptId);
  }

  saveJob(job: ComfyJob): void {
    this.state.jobs[job.id] = job;
    this.save();
  }

  /**
   * Prune old terminal jobs to keep store bounded while retaining recent history & all active jobs.
   */
  pruneOldJobs(keepTerminal = 120): void {
    const jobs = Object.values(this.state.jobs);
    const terminal = jobs
      .filter((j) => j.status === "completed" || j.status === "failed" || j.status === "canceled")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (terminal.length <= keepTerminal) return;
    for (const old of terminal.slice(keepTerminal)) {
      delete this.state.jobs[old.id];
    }
    this.save();
  }

  // --- Assets ---

  listAssets(filter?: {
    kind?: AssetRecord["kind"];
    workflowId?: string;
    search?: string;
    limit?: number;
  }): AssetRecord[] {
    let list = Object.values(this.state.assets);
    if (filter?.kind) {
      list = list.filter((a) => a.kind === filter.kind);
    }
    if (filter?.workflowId) {
      list = list.filter((a) => a.workflowId === filter.workflowId);
    }
    if (filter?.search) {
      const q = filter.search.trim().toLowerCase();
      list = list.filter(
        (a) =>
          a.filename.toLowerCase().includes(q) ||
          a.workflowName.toLowerCase().includes(q) ||
          (a.modelSummary || "").toLowerCase().includes(q) ||
          JSON.stringify(a.paramsSummary || {}).toLowerCase().includes(q),
      );
    }
    list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (filter?.limit && filter.limit > 0) {
      list = list.slice(0, filter.limit);
    }
    return list;
  }

  getAsset(assetId: string): AssetRecord | undefined {
    return this.state.assets[assetId];
  }

  saveAsset(asset: AssetRecord): void {
    this.state.assets[asset.id] = asset;
    this.save();
  }

  deleteAsset(assetId: string, options: { confirm: boolean; deleteLocalFile?: boolean }): boolean {
    if (!options.confirm) {
      throw new Error("Deletion refused: explicit confirm=true is required.");
    }
    const existing = this.state.assets[assetId];
    if (!existing) return false;
    if (options.deleteLocalFile && existing.localPath) {
      if (isWithinDir(this.paths.outputsDir, existing.localPath) && fs.existsSync(existing.localPath)) {
        fs.rmSync(existing.localPath, { force: true });
      }
    }
    delete this.state.assets[assetId];
    this.save();
    return true;
  }

  // --- Pending agent wakeups ---

  listPendingWakeups(): StoreSnapshot["pendingWakeups"] {
    return [...this.state.pendingWakeups];
  }

  enqueueWakeup(entry: StoreSnapshot["pendingWakeups"][number]): void {
    const exists = this.state.pendingWakeups.some((w) => w.jobId === entry.jobId);
    if (exists) return;
    this.state.pendingWakeups.push(entry);
    this.save();
  }

  consumeWakeup(jobId: string): void {
    const next = this.state.pendingWakeups.filter((w) => w.jobId !== jobId);
    if (next.length !== this.state.pendingWakeups.length) {
      this.state.pendingWakeups = next;
      this.save();
    }
  }
}
