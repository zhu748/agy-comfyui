import fs from "node:fs";
import { randomUUID } from "node:crypto";
import locks from "proper-lockfile";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { logger } from "../shared/logger.js";
import { assertAllowedComfyUrl } from "../comfyui/discovery.js";
import { persistBatchTerminal } from "../jobs/batch-terminal.js";
import { archiveJobText } from "../jobs/text-retention.js";
import { withRegionCoordinates } from "../workflows/params.js";
import type {
  AssetRecord,
  ComfyJob,
  PluginSettings,
  StoreSnapshot,
  WorkflowRecord,
} from "../shared/types.js";
import {
  assertPathAuthorized,
  atomicWriteJson,
  ensureRuntimeDirs,
  getRuntimePaths,
  isWithinDir,
  recordRuntimePointer,
  resolveDataDir,
  sanitizeSlug,
  type RuntimePaths,
} from "../config/paths.js";

// Remains a v1 document. The optional floor survives deletion without
// retaining old graphs or an ever-growing map of workflow tombstones.
type LocalStoreSnapshot = StoreSnapshot & { workflowUpdatedAtFloor?: number };
const MAX_WORKFLOW_TIME = Date.parse("9999-12-31T23:59:59.999Z");
const workflowTime = (v: unknown) => {
  const n = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isSafeInteger(n) && n >= 0 && n <= MAX_WORKFLOW_TIME ? n : 0;
};

export class WorkflowVariantStoreError extends Error {
  constructor(
    readonly code: "SOURCE_CHANGED" | "DESTINATION_EXISTS" | "INVALID_DESTINATION" | "DESTINATION_CHECK_FAILED" | "WRITE_FAILED" | "WRITE_OUTCOME_UNKNOWN",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WorkflowVariantStoreError";
  }
}

export class WorkflowRevisionConflictError extends Error {
  constructor(readonly currentUpdatedAt?: string) {
    super("工作流已被更新或删除，请重新读取后再编辑。");
    this.name = "WorkflowRevisionConflictError";
  }
}

const variantId = (id: string) => /^[\p{L}\p{N}_-]{1,64}$/u.test(id) &&
  !/^(?:__proto__|constructor|prototype|con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i.test(id);
const variantIdKey = (id: string) => id.normalize("NFC").toLowerCase();

export function createDefaultSettings(paths: RuntimePaths): PluginSettings {
  return {
    comfyUrl: process.env.COMFYUI_URL || "http://127.0.0.1:8188",
    autoDetect: true,
    allowRemote: false,
    extraAllowedDirs: [],
    outputArchiveDir: paths.outputsDir,
    archiveOutputs: true,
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
  private state: LocalStoreSnapshot;
  private stamp = "";
  private locked = false;
  private initialized = false;
  // store.json stays a v1 document. A short exclusive lock around reload/mutate/rename
  // keeps MCP, hooks and sidecar from replacing each other's snapshots.
  private change<T>(fn: () => T): T {
    if (this.locked) return fn();
    const until = performance.now() + 12000;
    let release: () => void;
    for (;;) {
      try {
        release = locks.lockSync(this.paths.storeFile, {
          realpath: false,
          stale: 10000,
        });
        break;
      } catch (e) {
        if (
          (e as NodeJS.ErrnoException).code !== "ELOCKED" ||
          performance.now() >= until
        )
          throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    this.locked = true;
    try {
      // Only initial creation may start without an index. A live writer must
      // not republish its cached jobs, settings or workflows after index loss.
      this.reload(this.initialized);
      return fn();
    } finally {
      this.locked = false;
      release();
    }
  }

  private fileStamp() {
    const st = fs.statSync(this.paths.storeFile, { bigint: true });
    return [st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
  }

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
    this.change(() => {
      if (!fs.existsSync(this.paths.storeFile)) this.save();
    });
    this.initialized = true;
  }

  load(): void {
    this.reload();
  }
  private reload(required = false): void {
    if (!fs.existsSync(this.paths.storeFile)) {
      if (required) throw Error("Shared store is unavailable; restore the index before changing saved data.");
      return;
    }
    try {
      const stamp = this.fileStamp();
      const raw = JSON.parse(
        fs.readFileSync(this.paths.storeFile, "utf8"),
      ) as Partial<LocalStoreSnapshot>;
      const isMap = (v: unknown) => v != null && typeof v === "object" && !Array.isArray(v);
      if (
        !raw ||
        raw.version !== 1 ||
        !isMap(raw.settings) ||
        !isMap(raw.jobs) ||
        !isMap(raw.workflows) ||
        !isMap(raw.assets)
      )
        throw new Error(
          "Unsupported or incomplete store.json (preserved without rewriting).",
        );
      const defaults = createDefaultSettings(this.paths);
      const next: LocalStoreSnapshot = {
        ...raw,
        version: 1,
        settings: {
          ...defaults,
          ...(raw.settings || {}),
          outputArchiveDir:
            raw.settings?.outputArchiveDir || defaults.outputArchiveDir,
        },
        workflows: raw.workflows || {},
        jobs: raw.jobs || {},
        assets: raw.assets || {},
        pendingWakeups: Array.isArray(raw.pendingWakeups)
          ? raw.pendingWakeups
          : [],
      };
      for (const j of Object.values(next.jobs)) {
        if (!isMap(j)) throw Error("Invalid saved job record (preserved without rewriting).");
        // Historical entries can still be recovered using the saved endpoint,
        // but that default is not proof that a current queue row is theirs.
        if (j.comfyUrl == null) {
          j.comfyUrl = next.settings.comfyUrl.replace(/\/+$/, "");
          j.comfyEndpointInferred = true;
        }
        // 0.2.0 recorded a lost HTTP acknowledgement as queued with a distinctive
        // label. Never reinterpret other historical queued work as unacknowledged.
        if (
          j.status === "queued" &&
          j.pendingPromptAck === undefined &&
          j.progress?.label === "提交回执不确定，请按本任务 ID 恢复，勿重复提交"
        ) {
          j.pendingPromptAck = true;
          j.status = "unresolved";
        }
      }
      // Do not expose a partially validated external replacement to reads
      // when sync correctly reports that its refresh did not succeed.
      this.state = next;
      this.stamp = stamp;
      logger.setDebug(this.state.settings.debugLogging);
    } catch (err: any) {
      throw new Error(
        `Cannot read shared store; original was not modified: ${err?.message || err}`,
      );
    }
  }

  syncIfModifiedExternally(): boolean {
    try {
      if (!fs.existsSync(this.paths.storeFile)) return false;
      if (this.fileStamp() !== this.stamp) {
        this.load();
        return true;
      }
    } catch {
      // ignore transient stat errors during atomic rename
    }
    return false;
  }

  private save(): void {
    if (!this.locked)
      throw new Error("Shared store write without a transaction");
    try {
      ensureRuntimeDirs(this.paths);
      atomicWriteJson(this.paths.storeFile, this.state);
    } catch (cause) {
      // A failed index replacement leaves the previous snapshot on disk. Restore
      // it under the same writer lock: the stamp has not changed, so an ordinary
      // sync would otherwise keep serving uncommitted settings/jobs indefinitely.
      this.stamp = "";
      this.reload();
      throw cause;
    }
    try {
      this.stamp = this.fileStamp();
    } catch {
      // ignore
    }
  }

  getSettings(): PluginSettings {
    return structuredClone(this.state.settings);
  }

  getNotificationEpoch(): string {
    return this.state.notificationEpoch || "pre-0.2.1";
  }

  updateSettings(
    patch: Partial<PluginSettings>,
    validate?: (settings: Readonly<PluginSettings>, previous: Readonly<PluginSettings>) => void,
  ): PluginSettings {
    return this.change(() => {
      const next: PluginSettings = {
        ...this.state.settings,
        ...patch,
        extraAllowedDirs: Array.isArray(patch.extraAllowedDirs)
          ? patch.extraAllowedDirs
          : this.state.settings.extraAllowedDirs,
      };
      validate?.(next, this.state.settings);
      if (next.notifyMode !== this.state.settings.notifyMode)
        this.state.notificationEpoch = randomUUID();
      this.state.settings = next;
      logger.setDebug(next.debugLogging);
      this.save();
      return { ...next };
    });
  }

  /** A background discovery belongs to the exact settings that started
   * it. Recheck under the writer lock, after reloading peer changes. */
  applyDetectedEndpoint(
    expected: Pick<PluginSettings, "comfyUrl" | "allowRemote">,
    discoveredUrl: string,
  ): boolean {
    return this.change(() => {
      const current = this.state.settings;
      if (!current.autoDetect || current.comfyUrl !== expected.comfyUrl ||
          current.allowRemote !== expected.allowRemote) return false;
      const comfyUrl = assertAllowedComfyUrl(discoveredUrl, current.allowRemote);
      if (comfyUrl !== current.comfyUrl) {
        this.state.settings = { ...current, comfyUrl };
        this.save();
      }
      return true;
    });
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
    // Device model/workflow/output directories have separate, narrow purpose grants.
    // Never append those fields to generic media/file authorization roots.
    return Array.from(
      new Set(dirs.filter(Boolean).map((d) => path.resolve(d))),
    );
  }

  // --- Workflows ---

  listWorkflows(requireCurrent = false): WorkflowRecord[] {
    // Paged catalog evidence must not silently attest to cached entries
    // while a different writer's index is unreadable or absent.
    if (requireCurrent && this.fileStamp() !== this.stamp) this.reload(true);
    return Object.values(this.state.workflows).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  /** Snapshot-only namespace check. No name fallback, I/O, graph read, or mutation. */
  hasExactWorkflowId(exactId: string): boolean {
    return Object.hasOwn(this.state.workflows, exactId) && this.state.workflows[exactId].id === exactId;
  }

  getWorkflow(idOrName: string, editable = false): WorkflowRecord | undefined {
    const present=(workflow?:WorkflowRecord)=>{
      if(!workflow)return;
      const storedParams=Array.isArray(workflow.params)?workflow.params:[];
      const params=withRegionCoordinates(workflow.apiPrompt,storedParams);
      const record=params===storedParams?workflow:{...workflow,params};
      return editable?structuredClone(record):record;
    };
    if (Object.hasOwn(this.state.workflows, idOrName)) {
      return present(this.state.workflows[idOrName]);
    }
    const lower = idOrName.trim().toLowerCase();
    const matches = Object.values(this.state.workflows).filter(
      (w) => w.id.toLowerCase() === lower || w.name.toLowerCase() === lower,
    );
    if (matches.length > 1) throw Error("工作流名称有多个匹配；请使用列表中准确的工作流 ID。");
    return present(matches[0]);
  }

  /** Refresh from disk if changed and look up one exact ID, without cloning its graph.
   * Unlike opportunistic background sync, version fences fail closed on a read error. */
  getCurrentWorkflowUpdatedAt(exactId: string): string | undefined {
    if (this.fileStamp() !== this.stamp) this.reload(true);
    return Object.hasOwn(this.state.workflows, exactId) ? this.state.workflows[exactId].updatedAt : undefined;
  }

  private workflowUpdatedAtFloor(): number {
    const floor = this.state.workflowUpdatedAtFloor;
    if (typeof floor === "number" && Number.isSafeInteger(floor) && floor >= 0 && floor <= MAX_WORKFLOW_TIME) return floor;
    // One-time legacy bootstrap, inside the existing workflow writer lock.
    return Object.values(this.state.workflows).reduce((newest, row) => Math.max(newest, workflowTime(row.updatedAt)), 0);
  }

  /** An orphan raw graph or former skill pack is still user data. In
   * particular, deletion intentionally retains authored references on disk.
   * Never assign those references to a new import with the same display name. */
  private occupiedWorkflowIds(): Set<string> {
    const occupied = new Set(Object.keys(this.state.workflows).map(variantIdKey));
    for (const file of fs.readdirSync(this.paths.workflowsDir)) {
      if (/\.json$/i.test(file)) occupied.add(variantIdKey(file.slice(0, -5)));
    }
    for (const name of fs.readdirSync(this.paths.skillsDir)) occupied.add(variantIdKey(name));
    return occupied;
  }

  resolveUniqueWorkflowId(desiredName: string, occupied = this.occupiedWorkflowIds()): string {
    const base = sanitizeSlug(desiredName, "workflow");
    if (!occupied.has(variantIdKey(base))) return base;
    let idx = 2;
    while (occupied.has(variantIdKey(`${base}-${idx}`))) idx++;
    return `${base}-${idx}`;
  }

  upsertWorkflow(
    record: WorkflowRecord,
    options: { overwrite?: boolean; expectedUpdatedAt?: string; prepare?: (saved: WorkflowRecord) => void } = {},
  ): WorkflowRecord {
    return this.change(() => {
      if (
        !/^[\p{L}\p{N}_-]{1,80}$/u.test(record.id) ||
        ["__proto__", "constructor", "prototype"].includes(record.id)
      )
        throw new Error("Invalid workflow identifier");
      const existing = Object.hasOwn(this.state.workflows, record.id);
      if (options.expectedUpdatedAt !== undefined &&
          (!existing || this.state.workflows[record.id].updatedAt !== options.expectedUpdatedAt))
        throw new WorkflowRevisionConflictError(this.state.workflows[record.id]?.updatedAt);
      let id = record.id;
      if (!existing || !options.overwrite) {
        const occupied = this.occupiedWorkflowIds();
        if (occupied.has(variantIdKey(id))) {
          // An exact indexed workflow is the only object overwrite authorizes.
          if (options.overwrite && !existing)
            throw Error("该 ID 对应未登记的工作流文件、技能包或同名别名；未覆盖。请先核对文件或使用新名称。");
          id = this.resolveUniqueWorkflowId(id, occupied);
        }
      }
      const prior = this.state.workflows[id];
      const last = Math.max(this.workflowUpdatedAtFloor(), workflowTime(prior?.updatedAt));
      const writeTime = Math.max(Date.now(), workflowTime(record.updatedAt), last + 1);
      if (writeTime > MAX_WORKFLOW_TIME)
        throw Error("Cannot assign a newer workflow version; check the shared store's workflow timestamps.");
      const updatedAt = new Date(writeTime).toISOString();
      const saved: WorkflowRecord = { ...record, id, updatedAt, skillId: `wf-${id}` };
      // Validate the actual final ID while the same lock prevents allocation
      // races. The preparation callback must not publish any files.
      options.prepare?.(saved);
      saved.updatedAt = updatedAt;
      atomicWriteJson(
        path.join(this.paths.workflowsDir, `${id}.json`),
        saved.rawWorkflow,
      );
      this.state.workflows[id] = saved;
      this.state.workflowUpdatedAtFloor = writeTime;
      try {
        this.save();
      } catch (cause) {
        // The raw source may already be present, but a failed index replacement
        // must not make an uncommitted workflow visible in this process.
        if (prior) this.state.workflows[id] = prior;
        else delete this.state.workflows[id];
        throw Error(`工作流索引未能保存（ID: ${id}）；原始工作流文件可能已写入。请先备份并核对本机磁盘和该 ID 的文件再继续。`, { cause });
      }
      return saved;
    });
  }

  /** Publish one reviewed API graph at an explicitly new ID. No import,
   * suffix, replacement, or source metadata/skill authority is granted. */
  createWorkflowIfSourceRevision(
    candidate: WorkflowRecord, sourceId: string, expectedSourceUpdatedAt: string, beforeCommit?: () => void,
  ): WorkflowRecord {
    const id = candidate.id;
    if (!variantId(id) || variantIdKey(id) === variantIdKey(sourceId))
      throw new WorkflowVariantStoreError("INVALID_DESTINATION", "变体必须使用不同的有效本机工作流 ID。");
    const dir = this.paths.workflowsDir;
    const file = path.join(dir, `${id}.json`);
    const exists = () => new WorkflowVariantStoreError("DESTINATION_EXISTS", "指定的工作流 ID、原始文件或技能包已存在；未覆盖。");
    const requireLocalDirectory = (directory: string, allowMissing = false) => {
      try {
        const stat = fs.lstatSync(directory);
        if (!stat.isDirectory())
          throw new WorkflowVariantStoreError("INVALID_DESTINATION", "变体必须保存到当前工作室的本机工作流目录。");
        const real = fs.realpathSync(directory);
        const same = process.platform === "win32" ? real.toLowerCase() === directory.toLowerCase() : real === directory;
        if (!same)
          throw new WorkflowVariantStoreError("INVALID_DESTINATION", "变体必须保存到当前工作室的本机工作流目录。");
        return true;
      } catch (cause) {
        if (cause instanceof WorkflowVariantStoreError) throw cause;
        if (allowMissing && (cause as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw new WorkflowVariantStoreError("DESTINATION_CHECK_FAILED", "无法核对本机工作流目录；未保存变体。", { cause });
      }
    };
    const requireVacant = (directory: string, basename: string, allowMissing = false) => {
      if (!requireLocalDirectory(directory, allowMissing)) return;
      try {
        // Match portable case/normalization aliases and lstat the exact path
        // so a dangling symlink is not treated as space we can occupy.
        const key = variantIdKey(basename);
        if (fs.readdirSync(directory).some(e => variantIdKey(e) === key) ||
          fs.lstatSync(path.join(directory, basename), { throwIfNoEntry: false })) throw exists();
      } catch (cause) {
        if (cause instanceof WorkflowVariantStoreError) throw cause;
        throw new WorkflowVariantStoreError("DESTINATION_CHECK_FAILED", "无法核对指定的新工作流文件或技能包；未保存变体。", { cause });
      }
    };
    const checkFiles = () => {
      requireVacant(dir, `${id}.json`);
      // Skill paths are resolved by workflow ID even when the new record has
      // no skillId. An orphan pack would otherwise become visible on success.
      requireVacant(this.paths.skillsDir, id, true);
    };
    const publish = () => {
      const source = Object.hasOwn(this.state.workflows, sourceId) ? this.state.workflows[sourceId] : undefined;
      if (!source || source.id !== sourceId || source.updatedAt !== expectedSourceUpdatedAt)
        throw new WorkflowVariantStoreError("SOURCE_CHANGED", "原工作流已被更新或删除；请重新核对后再保存变体。");
      if (Object.keys(this.state.workflows).some(key => variantIdKey(key) === variantIdKey(id)))
        throw exists();
      checkFiles();
      const ms = Math.max(Date.now(), this.workflowUpdatedAtFloor() + 1, workflowTime(source.updatedAt) + 1);
      if (ms > MAX_WORKFLOW_TIME)
        throw new WorkflowVariantStoreError("WRITE_FAILED", "无法分配变体版本；未保存。");
      const version = new Date(ms).toISOString();
      const saved: WorkflowRecord = {
        id, name: candidate.name, category: candidate.category, tags: candidate.tags, description: candidate.description,
        sourceFormat: "api", createdAt: version, updatedAt: version, verified: false,
        rawWorkflow: candidate.apiPrompt, apiPrompt: candidate.apiPrompt, params: candidate.params, loadArea: candidate.loadArea,
      };
      const temp = path.join(dir, `.workflow-variant-${randomUUID()}.tmp`);
      let tempIdentity: fs.Stats | undefined;
      try {
        try {
          const content = JSON.stringify(saved.rawWorkflow, null, 2);
          const fd = fs.openSync(temp, "wx", 0o600);
          try {
            tempIdentity = fs.fstatSync(fd);
            fs.writeFileSync(fd, content);
            fs.fsyncSync(fd);
          } finally { fs.closeSync(fd); }
        } catch (cause) {
          throw new WorkflowVariantStoreError("WRITE_FAILED", "无法准备变体文件；未改动原工作流。", { cause });
        }
        checkFiles();
        // Run the caller's synchronous device/review/expiry fence after
        // staging and just before the first publication. Preserve its error.
        beforeCommit?.();
        // An atomic no-replace publish, including against other filesystem
        // writers that don't share store.json's lock. Never fall back to rename.
        try { fs.linkSync(temp, file); }
        catch (cause) {
          if ((cause as NodeJS.ErrnoException).code === "EEXIST") throw exists();
          throw new WorkflowVariantStoreError("WRITE_FAILED", "无法安全创建变体文件；未改动原工作流。", { cause });
        }
      } finally {
        if (tempIdentity) {
          try {
            const named = fs.lstatSync(temp);
            if (named.isFile() && named.ino === tempIdentity.ino && named.dev === tempIdentity.dev) fs.unlinkSync(temp);
          }
          catch { /* do not obscure the original result */ }
        }
      }
      const previous = this.state;
      const next = { ...previous, workflows: { ...previous.workflows, [id]: saved }, workflowUpdatedAtFloor: ms };
      this.state = next;
      try {
        this.save();
      } catch (cause) {
        if (this.state === next) this.state = previous;
        // An orphan is preferable to deleting a file another writer may
        // already have adopted or replaced. Treat future retries as conflicts.
        throw new WorkflowVariantStoreError("WRITE_FAILED",
          "变体索引未能保存。新原始文件可能已留下；请核对该 ID，不要覆盖。原工作流未改动。", { cause });
      }
      return saved;
    };
    let published: WorkflowRecord | undefined;
    try {
      return this.change(() => (published = publish()));
    } catch (cause) {
      // The store lock may report an error while being released, after our
      // own atomic publish returned. Do not report that case as "not saved".
      if (!published) throw cause;
      try {
        if (this.getCurrentWorkflowUpdatedAt(id) === published.updatedAt) return published;
      } catch { /* give the operator an explicit unknown outcome */ }
      throw new WorkflowVariantStoreError("WRITE_OUTCOME_UNKNOWN",
        "变体保存后无法再次核对索引；请检查确切 ID，不要直接重试。", { cause });
    }
  }

  deleteWorkflow(id: string, options: { expectedUpdatedAt?: string } = {}): boolean {
    return this.change(() => {
      if (!/^[\p{L}\p{N}_-]{1,80}$/u.test(id)) return false;
      const existing = Object.hasOwn(this.state.workflows, id) ? this.state.workflows[id] : undefined;
      if (options.expectedUpdatedAt !== undefined && existing?.updatedAt !== options.expectedUpdatedAt)
        throw new WorkflowRevisionConflictError(existing?.updatedAt);
      if (!existing) return false;
      const floor = Math.max(this.workflowUpdatedAtFloor(), workflowTime(this.state.workflows[id].updatedAt));
      const wfFile = path.join(this.paths.workflowsDir, `${id}.json`);
      const commitIndex = () => {
        delete this.state.workflows[id];
        this.state.workflowUpdatedAtFloor = floor;
        this.save();
      };
      const original = fs.lstatSync(wfFile, { bigint: true, throwIfNoEntry: false });
      if (!original) {
        commitIndex();
        return true;
      }
      if (!original.isFile()) throw Error("原始工作流路径并非普通文件；未删除。");
      // Deregistration and raw-file cleanup span two filesystem entries.
      // Retain a private recovery name until the index replacement succeeds.
      // Never overwrite a concurrently recreated file when restoring.
      const recovery = path.join(this.paths.workflowsDir, `.workflow-delete-${randomUUID()}.bak`);
      const preserveCopy = (from: string, to: string) => {
        try { fs.linkSync(from, to); }
        catch (cause) {
          if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes((cause as NodeJS.ErrnoException).code ?? ''))
            throw cause;
          fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
        }
      };
      let backedUp = false, removed = false, keepRecovery = false;
      try {
        preserveCopy(wfFile, recovery);
        backedUp = true;
        const current = fs.lstatSync(wfFile, { bigint: true, throwIfNoEntry: false });
        // A hard link itself changes ctime. Match the original inode and
        // file contents metadata instead of mistaking that for an edit.
        if (!current?.isFile() || current.dev !== original.dev || current.ino !== original.ino ||
            current.size !== original.size || current.mtimeNs !== original.mtimeNs)
          throw Error("原始工作流文件已更改；未删除。");
        fs.rmSync(wfFile);
        removed = true;
        commitIndex();
      } catch (cause) {
        if (removed) {
          try { preserveCopy(recovery, wfFile); }
          catch {
            keepRecovery = true;
            throw Error(`工作流索引未能保存，且原路径无法安全恢复；原始文件保留为 ${path.basename(recovery)}。`, { cause });
          }
        }
        throw cause;
      } finally {
        if (backedUp && !keepRecovery) {
          try { fs.rmSync(recovery, { force: true }); }
          catch {
            logger.warn("store", "Unable to clean up workflow delete recovery file.", { id });
          }
        }
      }
      return true;
    });
  }

  // --- Jobs ---

  listJobs(filter?: {
    status?: ComfyJob["status"];
    conversationId?: string;
    limit?: number;
  }, requireCurrent = false): ComfyJob[] {
    // Catalog revisions cannot attest to a cached index after a failed refresh.
    if (requireCurrent && this.fileStamp() !== this.stamp) this.reload(true);
    let jobs = Object.values(this.state.jobs).filter(j => !j.archiveIndexOnly);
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
    return Object.hasOwn(this.state.jobs, jobId)
      ? this.state.jobs[jobId]
      : undefined;
  }

  getJobByPromptId(promptId: string, endpoint?: string): ComfyJob | undefined {
    return Object.values(this.state.jobs).find(
      (j) => j.promptId === promptId && (!endpoint || j.comfyUrl === endpoint),
    );
  }

  /** Adopt the prompt ID acknowledged by this request or proven by the original queue/history
   * marker + client id. Never steal another run's identity, including across two live writers. */
  acknowledgePrompt(job: ComfyJob, pid: string, issues?: ComfyJob["submissionIssues"]): ComfyJob | undefined {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(pid)) return undefined;
    return this.change(() => {
      const current = this.state.jobs[job.id];
      if (
        !current ||
        current.clientId !== job.clientId ||
        current.comfyUrl !== job.comfyUrl ||
        (!current.pendingPromptAck && current.promptId !== pid) ||
        Object.values(this.state.jobs).some(
          (j) =>
            j.id !== current.id &&
            j.comfyUrl === current.comfyUrl &&
            j.promptId === pid,
        )
      )
        return undefined;
      if (!current.pendingPromptAck && current.promptId === pid) {
        if (issues?.length && !current.submissionIssues?.length) {
          current.submissionIssues = issues;
          current.revision = (current.revision ?? 0) + 1;
          this.save();
        }
        return current;
      }
      current.promptId = pid;
      current.submissionStatus = "accepted";
      if (issues?.length) current.submissionIssues = issues;
      delete current.pendingPromptAck;
      delete current.pendingAckSearchStoppedAt;
      if (current.status === "unresolved" && !current.historySignalAt) {
        current.status = "queued";
        current.progress = {
          ...current.progress,
          label: "已找回提交，正在确认执行状态…",
        };
      }
      current.revision = (current.revision ?? 0) + 1;
      this.save();
      return current;
    });
  }

  adoptExternalJob(job: ComfyJob): ComfyJob {
    return this.change(() => {
      const existing = Object.values(this.state.jobs).find(
        row => row.promptId === job.promptId && (!row.comfyUrl || row.comfyUrl === job.comfyUrl),
      );
      if (existing) {
        if (!job.studioScope || existing.studioScope !== job.studioScope) throw Error("此 prompt_id 已关联到其他上下文。");
        return existing;
      }
      this.state.jobs[job.id] = { ...job, revision: 1 };
      this.save();
      return this.state.jobs[job.id];
    });
  }

  /** Admission is insert-only. A peer may have committed the same reservation
   * while this submission was awaiting the catalog, socket or route probe. */
  reserveNewJob(job: ComfyJob): void {
    this.change(() => {
      if (Object.hasOwn(this.state.jobs, job.id))
        throw Error("Reserved submission already exists. Refusing to issue another prompt.");
      this.state.jobs[job.id] = { ...job, revision: 1 };
      this.save();
      job.revision = 1;
    });
  }

  saveJob(
    job: ComfyJob,
    observed?: { revision: number; promptId: string; comfyUrl?: string },
  ): boolean {
    return this.change(() => {
      const current = this.state.jobs[job.id];
      if (
        observed &&
        (!current ||
          (current.revision ?? 0) !== observed.revision ||
          current.promptId !== observed.promptId ||
          current.comfyUrl !== observed.comfyUrl)
      ) {
        return false; // a more recent local or cross-process event supersedes this queue snapshot
      }
      if (
        current &&
        ["canceled", "failed", "completed"].includes(current.status)
      ) {
        // An older POST reply/progress snapshot must not resurrect completed work.
        if (job.notifiedAgent && !current.notifiedAgent) {
          current.notifiedAgent = true;
          this.save();
        }
        return false;
      }
      if (current && (current.revision ?? 0) !== (job.revision ?? 0)) {
        // A stale draft may have been made before a peer accepted the prompt,
        // including a device-assigned replacement ID. Do not apply old-ID
        // progress to the new ID or erase evidence of the accepted request.
        if (current.promptId !== job.promptId && current.submissionStatus === "accepted")
          return false;
        if (current.submissionStatus === "accepted") {
          if (job.pendingPromptAck && job.status === "unresolved" && !job.historySignalAt &&
              current.status !== "unresolved") return false;
          delete job.pendingPromptAck;
          delete job.pendingAckSearchStoppedAt;
          job.submissionStatus = current.submissionStatus;
          job.submissionIssues = current.submissionIssues;
        }
        // Preserve evidence committed by a peer after this progress
        // snapshot; it may prevent a premature terminal history commit.
        job.textOutputs = current.textOutputs;
        job.textRetention = current.textRetention;
        job.observedMediaNodes = current.observedMediaNodes;
        job.observedMediaKeys = current.observedMediaKeys;
        // The first end hint starts a bounded recovery window. A late progress
        // write cannot erase it or restart the deadline after a peer saw it.
        if (current.historySignalAt) job.historySignalAt = current.historySignalAt;
        if (current.status === "unresolved" && (current.historySignalAt || current.pendingAckSearchStoppedAt)) {
          // Do not reopen an expired recovery window merely because an older
          // queued/running snapshot arrived. Exact history/ACK can still resolve it.
          return false;
        }
      }
      if (current && !current.pendingPromptAck && job.pendingPromptAck) {
        delete job.pendingPromptAck;
        job.promptId = current.promptId;
      }
      job.revision = (current?.revision ?? 0) + 1;
      if (current?.notifiedAgent) job.notifiedAgent = true;
      this.state.jobs[job.id] = job;
      this.save();
      return true;
    });
  }

  /** Serialize a text-state merge with the other runtime writer, using the real prompt identity. */
  updateActiveJobText(observed: ComfyJob, merge: (job: ComfyJob) => boolean): ComfyJob | undefined {
    return this.change(() => {
      const live = this.state.jobs[observed.id];
      if (!live || live.promptId !== observed.promptId || live.comfyUrl !== observed.comfyUrl ||
          live.studioScope !== observed.studioScope || live.status === "completed" ||
          live.status === "failed" || live.status === "canceled") return;
      const job = { ...live };
      if (!merge(job)) return;
      job.revision = (live.revision ?? 0) + 1;
      this.state.jobs[job.id] = job;
      this.save();
      return job;
    });
  }

  /** Evidence can arrive concurrently with other progress and history writes. */
  recordActiveJobMedia(observed: ComfyJob, nodeId: string, mediaKeys: readonly string[] = []): ComfyJob | undefined {
    return this.change(() => {
      const live = this.state.jobs[observed.id];
      if (!live || live.promptId !== observed.promptId || live.comfyUrl !== observed.comfyUrl ||
          live.studioScope !== observed.studioScope || live.status === "completed" ||
          live.status === "failed" || live.status === "canceled") return;
      const previous = live.observedMediaNodes ?? [];
      const nodes = previous.length >= 32 || previous.includes(nodeId) ? previous : [...previous, nodeId];
      const keys = live.observedMediaKeys ?? [];
      const retained = new Set(keys);
      for (const key of mediaKeys) {
        if (retained.size >= 32) break;
        retained.add(key);
      }
      if (nodes === previous && retained.size === keys.length) return;
      const job = {
        ...live, observedMediaNodes: nodes, revision: (live.revision ?? 0) + 1,
        ...(retained.size ? { observedMediaKeys: [...retained] } : {}),
      };
      this.state.jobs[job.id] = job;
      this.save();
      return job;
    });
  }

  /**
   * Prune old terminal jobs to keep store bounded while retaining recent history & all active jobs.
   */
  pruneOldJobs(keepTerminal = 120): void {
    return this.change(() => {
      const jobs = Object.values(this.state.jobs);
      const terminal = jobs
        .filter(
          (j) =>
            j.status === "completed" ||
            j.status === "failed" ||
            j.status === "canceled",
        )
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const now = Date.now();
      let changed = false;
      for (const old of terminal.filter(j => !j.archiveIndexOnly).slice(keepTerminal)) {
        if ((old.receiptKeepUntil ?? 0) > now) continue;
        // The catalog may retain these outputs indefinitely. A path or an asset ID
        // alone is not proof of ownership: retain job identity and known outputs.
        const kept = old.outputs.filter(o => {
          const a = this.state.assets[o.id];
          return a?.jobId === old.id && a.promptId === old.promptId;
        });
        if (!kept.length) {
          if (persistBatchTerminal(this.paths.dataDir, old)) delete this.state.jobs[old.id];
          else {
            // Evidence I/O failed. Keep a compact terminal record, not the
            // prompt/output/error payload, and retry persistence on a later prune.
            this.state.jobs[old.id] = {
              archiveIndexOnly: true, managedBatchId: old.managedBatchId,
              id: old.id, comfyUrl: old.comfyUrl, studioScope: old.studioScope,
              promptId: old.promptId, clientId: old.clientId, workflowName: old.workflowName.slice(0, 160),
              mode: old.mode, status: old.status, createdAt: old.createdAt, completedAt: old.completedAt,
              outputs: [], progress: { label: old.status, percent: null, isDeterminate: false },
            };
          }
        } else {
          this.state.jobs[old.id] = {
            ...old, archiveIndexOnly: true, outputs: kept,
            promptGraph: undefined, paramsUsed: undefined, preview: undefined, textOutputs: undefined,
            textRetention: archiveJobText(old),
            progress: { label: old.progress.label, percent: old.progress.percent, isDeterminate: old.progress.isDeterminate },
          };
        }
        changed = true;
      }
      // Collected after the last forgotten output and after any pinned receipt expires.
      for (const j of terminal) {
        if (j.archiveIndexOnly && !j.outputs.length && (j.receiptKeepUntil ?? 0) <= now &&
          persistBatchTerminal(this.paths.dataDir, j)) {
          delete this.state.jobs[j.id];
          changed = true;
        }
      }
      if (changed) {
        this.state.pendingWakeups = this.state.pendingWakeups.filter(w => Object.hasOwn(this.state.jobs, w.jobId));
        this.save();
      }
    });
  }

  /** Pin only the originating job during the receipt lifetime; concurrent pruning cannot
   * replace it with another run sharing a stale job identifier. */
  retainForReceipt(job: ComfyJob, until: number): boolean {
    return this.change(() => {
      const cur = this.state.jobs[job.id];
      if (
        !cur ||
        cur.createdAt !== job.createdAt ||
        cur.promptId !== job.promptId ||
        cur.studioScope !== job.studioScope ||
        cur.conversationId !== job.conversationId
      )
        return false;
      cur.receiptKeepUntil = Math.max(cur.receiptKeepUntil ?? 0, until);
      this.save();
      return true;
    });
  }

  /** Forget the archive index and job projection only; neither managed nor Comfy output bytes are deleted. */
  forgetJobAsset(job: ComfyJob, id: string): boolean {
    return this.change(() => {
      const cur = this.state.jobs[job.id],
        asset = this.state.assets[id];
      if (
        !cur ||
        cur.studioScope !== job.studioScope ||
        cur.conversationId !== job.conversationId ||
        cur.promptId !== job.promptId ||
        asset?.jobId !== cur.id ||
        asset?.promptId !== cur.promptId ||
        !cur.outputs.some((o) => o.id === id)
      )
        return false;
      cur.outputs = cur.outputs.filter((o) => o.id !== id);
      delete this.state.assets[id];
      this.save();
      return true;
    });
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
          JSON.stringify(a.paramsSummary || {})
            .toLowerCase()
            .includes(q),
      );
    }
    list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (filter?.limit && filter.limit > 0) {
      list = list.slice(0, filter.limit);
    }
    return list;
  }

  getAsset(assetId: string): AssetRecord | undefined {
    return Object.hasOwn(this.state.assets, assetId)
      ? this.state.assets[assetId]
      : undefined;
  }

  saveAsset(asset: AssetRecord): void {
    return this.change(() => {
      this.state.assets[asset.id] = asset;
      this.save();
    });
  }

  deleteAsset(
    assetId: string,
    options: { confirm: boolean; deleteLocalFile?: boolean },
  ): boolean {
    return this.change(() => {
      if (!options.confirm) {
        throw new Error("Deletion refused: explicit confirm=true is required.");
      }
      const existing = this.state.assets[assetId];
      if (!existing) return false;
      if (options.deleteLocalFile && existing.localPath) {
        if (
          isWithinDir(this.paths.outputsDir, existing.localPath) &&
          fs.existsSync(existing.localPath)
        ) {
          const allowed = assertPathAuthorized(existing.localPath, [
            this.paths.outputsDir,
          ]);
          fs.rmSync(allowed, { force: true });
        }
      }
      delete this.state.assets[assetId];
      const owner = this.state.jobs[existing.jobId];
      if (owner?.promptId === existing.promptId)
        owner.outputs = owner.outputs.filter(o => o.id !== assetId);
      this.save();
      return true;
    });
  }

  /** One atomic durable terminal transition including output index + wakeup, shared by all readers. */
  finishJob(
    job: ComfyJob, assets: AssetRecord[] = [],
    observed?: { revision: number; promptId: string; comfyUrl?: string },
    mergeText?: (job: ComfyJob) => void,
    mayCommit?: (live: ComfyJob) => boolean,
  ): ComfyJob {
    return this.change(() => {
      const prev = this.state.jobs[job.id];
      if (!prev || ["completed", "failed", "canceled"].includes(prev.status))
        return prev || job;
      if (prev.promptId !== job.promptId || (job.comfyUrl !== undefined && prev.comfyUrl !== job.comfyUrl) ||
          prev.studioScope !== job.studioScope)
        return prev;
      if (observed && ((prev.revision ?? 0) !== observed.revision ||
        prev.promptId !== observed.promptId || prev.comfyUrl !== observed.comfyUrl))
        return prev;
      if (mayCommit && !mayCommit(prev)) return prev;
      if (mergeText || (prev.revision ?? 0) !== (job.revision ?? 0)) {
        job.textOutputs = prev.textOutputs;
        job.textRetention = prev.textRetention;
      }
      if (prev.submissionStatus === "accepted") {
        job.submissionStatus = prev.submissionStatus;
        job.submissionIssues = prev.submissionIssues;
      }
      if (job.pendingTerminalOutputs) {
        job.observedMediaNodes = prev.observedMediaNodes;
        job.observedMediaKeys = prev.observedMediaKeys;
      }
      mergeText?.(job);
      job.revision = (prev.revision ?? 0) + 1;
      job.notifiedAgent ||= prev.notifiedAgent;
      this.state.jobs[job.id] = job;
      for (const asset of assets) this.state.assets[asset.id] = asset;
      if (
        (job.status !== "canceled" || !!job.noticePlan) &&
        !job.notifiedAgent &&
        !this.state.pendingWakeups.some((w) => w.jobId === job.id)
      )
        this.state.pendingWakeups.push({
          jobId: job.id,
          promptId: job.promptId,
          conversationId: job.conversationId,
          workflowName: job.workflowName,
          status: job.status,
          createdAt: job.completedAt || new Date().toISOString(),
        });
      this.save();
      return job;
    });
  }

  /** Add metadata from an explicitly reconciled terminal history row, never a
   * second terminal transition, notification, or retry. The read may race a
   * peer writer, pruning, or an already completed reconciliation. */
  enrichTerminalJob(
    observed: ComfyJob,
    outputs: ComfyJob["outputs"],
    mergeText: (job: ComfyJob) => void,
    mayCommit: (live: ComfyJob) => boolean,
  ): ComfyJob | undefined {
    return this.change(() => {
      const live = this.state.jobs[observed.id];
      if (!live?.pendingTerminalOutputs || live.archiveIndexOnly ||
          (live.status !== "failed" && live.status !== "canceled") ||
          live.status !== observed.status || live.promptId !== observed.promptId ||
          live.comfyUrl !== observed.comfyUrl || live.studioScope !== observed.studioScope ||
          live.conversationId !== observed.conversationId ||
          live.clientId !== observed.clientId || live.createdAt !== observed.createdAt ||
          live.completedAt !== observed.completedAt || live.origin !== observed.origin ||
          !mayCommit(live) ||
          outputs.some(output => Object.hasOwn(this.state.assets, output.id))) return;
      // Failure recovery indexes device references only; it does not recreate
      // an output selection after the user removed one from the local catalog.
      if (live.outputs.length) return;
      const job = { ...live, outputs, revision: (live.revision ?? 0) + 1 };
      mergeText(job);
      delete job.pendingTerminalOutputs;
      delete job.observedMediaNodes;
      delete job.observedMediaKeys;
      this.state.jobs[job.id] = job;
      for (const output of outputs) this.state.assets[output.id] = {
        ...output, jobId: job.id, promptId: job.promptId, studioScope: job.studioScope,
        conversationId: job.conversationId, workflowId: job.workflowId, workflowName: job.workflowName,
      };
      this.save();
      return job;
    });
  }

  /** At-most-once attempt, not proof of delivery. Persist before external notification. */
  claimAgentNotice(
    jobId: string,
    expectedPlan?: ComfyJob["noticePlan"],
  ): boolean {
    return this.change(() => {
      const job = this.state.jobs[jobId];
      if (
        !job ||
        job.notifiedAgent ||
        !["completed", "failed", "canceled"].includes(job.status)
      )
        return false;
      if (
        expectedPlan &&
        (this.state.settings.notifyMode !== expectedPlan.mode ||
          this.getNotificationEpoch() !== expectedPlan.epoch ||
          job.noticePlan?.bindingTag !== expectedPlan.bindingTag ||
          job.noticePlan.epoch !== expectedPlan.epoch)
      )
        return false;
      job.notifiedAgent = true;
      job.notificationDelivery = {
        status: "attempted",
        at: new Date().toISOString(),
      };
      this.save();
      return true;
    });
  }

  recordAgentDelivery(
    jobId: string,
    outcome: NonNullable<ComfyJob["notificationDelivery"]>,
  ): void {
    this.change(() => {
      const job = this.state.jobs[jobId];
      if (job?.notificationDelivery?.status !== "attempted") return;
      job.notificationDelivery = outcome;
      this.save();
    });
  }

  // --- Pending agent wakeups ---

  listPendingWakeups(): StoreSnapshot["pendingWakeups"] {
    return [...this.state.pendingWakeups];
  }

  enqueueWakeup(entry: StoreSnapshot["pendingWakeups"][number]): void {
    return this.change(() => {
      if (this.state.jobs[entry.jobId]?.notifiedAgent) return;
      const exists = this.state.pendingWakeups.some(
        (w) => w.jobId === entry.jobId,
      );
      if (exists) return;
      this.state.pendingWakeups.push(entry);
      this.save();
    });
  }

  consumeWakeup(jobId: string): void {
    return this.change(() => {
      const next = this.state.pendingWakeups.filter((w) => w.jobId !== jobId);
      if (next.length !== this.state.pendingWakeups.length) {
        this.state.pendingWakeups = next;
        this.save();
      }
    });
  }

  /** A foreground read has delivered these exact terminal outcomes. Commit the
   * flag and remove their reminders together so another writer sees both. */
  acknowledgeJobCompletions(jobs: readonly ComfyJob[]): void {
    const finished = jobs.filter(job => ["completed", "failed", "canceled"].includes(job.status));
    if (!finished.some(job => !job.notifiedAgent || this.state.pendingWakeups.some(w => w.jobId === job.id))) return;
    this.change(() => {
      const acknowledged = new Map<string, ComfyJob>();
      let changed = false;
      for (const job of finished) {
        const live = this.getJob(job.id);
        if (!live || live.status !== job.status || live.promptId !== job.promptId || live.clientId !== job.clientId ||
            live.comfyUrl !== job.comfyUrl || live.studioScope !== job.studioScope || live.conversationId !== job.conversationId ||
            live.createdAt !== job.createdAt || live.completedAt !== job.completedAt) continue;
        acknowledged.set(job.id, live);
        if (!live.notifiedAgent) {
          live.notifiedAgent = true;
          changed = true;
        }
      }
      const pending = this.state.pendingWakeups.filter(w => {
        const job = acknowledged.get(w.jobId);
        return !job || w.promptId !== job.promptId || w.conversationId !== job.conversationId || w.status !== job.status;
      });
      if (changed || pending.length !== this.state.pendingWakeups.length) {
        this.state.pendingWakeups = pending;
        this.save();
      }
    });
  }
}
