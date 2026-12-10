import { projectAssets,projectJob } from '../../merged/projection.js';
import { jobCatalogStamp, newestFirst } from '../../mcp/catalog-page.js';
import { formatJobTextView, parseJobTextView } from '../../shared/job-text-view.js';
import { studioMediaUploadLimit, studioMediaUploadIssue } from '../../shared/studio-media-upload.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { HttpError, loopbackBase } from '../engine/transport.js';
import { dispatchWithOperatorTrust, readOperator, type Operator } from './operator.js';
import { EndpointGate } from './gate.js';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID, createHash, randomBytes, createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { JobEngine, OutputRangeUnsupported, type CatalogJob, type Job } from '../engine/index.js';
import { WorkflowLibrary, normalizedParameters, validateWorkflow, applyOverrides } from '../library/index.js';
import {
  VERSION,
  KEY,
  keyOf,
  fresh,
  fail,
  atomic,
  json,
  terminal,
  authorizedDir,
  type Policy,
  type Obj,
} from './common.js';
type Settings = {
  baseUrl: string;
  requestTimeoutMs: number;
  waitTimeoutMs: number;
  notificationMode: 'off' | 'new-session' | 'existing-session';
  modelsDirectory?: string;
  workflowsDirectory?: string;
  outputDirectory?: string;
};
const defaults: Settings = {
  baseUrl: 'http://127.0.0.1:8188',
  requestTimeoutMs: 10000,
  waitTimeoutMs: 45000,
  notificationMode: 'off',
};
type Store = {
  settings: Settings;
  // Legacy display metadata; new jobs reserve it with their individual graph/job record.
  effective?: Record<string, Obj>;
  uploaded?: { relativePath: string; mime: string; baseUrl: string }[];
  // 0.1.0 armed remains readable for pending jobs. New plans live with the engine's pre-POST reservation.
  grant?: { id: string; bindingId: string; mode: 'existing-session' | 'new-session' };
  claims?: Record<string, { id: string; tag: string; at: number }>;
  hidden: string[];
  armed: Record<string, string>;
  delivered: Record<string, string>;
  deliveryReasons?: Record<string, string>;
  log?: { at: number; event: string; jobId?: string }[];
};
function activeClaim(state: Store, id: string, claimId: unknown) {
  const claim = state.claims?.[id];
  return claim && claim.id === claimId && state.delivered[id] === 'claimed' ? claim : undefined;
}
function resolvedClaim(state: Store, id: string, disposition?: string): Partial<Store> {
  const delivered = { ...state.delivered }, claims = { ...state.claims };
  delete claims[id];
  if (disposition) delivered[id] = disposition;
  else delete delivered[id];
  return { claims, delivered };
}
type Session = {
  key: string;
  dir: string;
  state: Store;
  engine: JobEngine;
  lib: WorkflowLibrary;
  rev: number;
  jobRev: Map<string, number>;
  endpointGate: EndpointGate;
  settingsGate: EndpointGate;
  bus: EventEmitter;
  saving: Promise<void>;
  touched: number;
};
const safeURL = loopbackBase;
// Advance through inspected catalog rows, not returned rows, so callers can
// continue even when a name cannot be represented within the reply budget.
function catalogNames(rows: readonly string[], offset: number, limit: number) {
  // Keep the complete catalog page (rows and continuation) in MCP text,
  // not only structuredContent. Leave room for the surrounding metadata.
  const byteLimit = 16 * 1024;
  const names: string[] = [];
  let at = offset, bytes = 0, omittedCount = 0;
  for (; at < rows.length && at - offset < limit; at++) {
    const cost = Buffer.byteLength(JSON.stringify(rows[at]), 'utf8') + 1;
    if (cost > 8192) { omittedCount++; continue; }
    if (bytes + cost > byteLimit) break;
    names.push(rows[at]);
    bytes += cost;
  }
  return { names, offset, total: rows.length,
    ...(at < rows.length ? { nextOffset: at } : {}), ...(omittedCount ? { omittedCount } : {}) };
}
function sig<T>(signal: AbortSignal | undefined, fn: () => Promise<T>) {
  if (signal?.aborted) throw Error('已取消等待。');
  return fn();
}
function wseq(b: EventEmitter, timeoutMs: number, signal?: AbortSignal, event = 'wake') {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const end = () => {
      clearTimeout(timer);
      b.off(event, end);
      b.off('closed', end);
      signal?.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, timeoutMs);
    b.once(event, end);
    b.once('closed', end);
    signal?.addEventListener('abort', end, { once: true });
  });
}

const hid = (j: string, o: string) => j + ':' + o;
const projectedDate = (t: number) => Number.isFinite(t) && t >= 0 && t <= 8.64e15 ? new Date(t).toISOString() : undefined;
const catalogStatuses = Object.fromEntries(
  ['submitting', 'queued', 'running', 'succeeded', 'failed', 'cancelled', 'unknown']
    .map(status => [status, projectJob({ status }).status]),
);
function uriSafeRelative(sub: string, name: string) {
  if (
    !name ||
    name.includes('/') ||
    name.includes('\\') ||
    [sub, name].some(
      (s) =>
        s.includes('\0') ||
        s.includes(':') ||
        s.startsWith('/') ||
        s.startsWith('\\') ||
        s.split(/[\\/]/).some((c) => c === '..'),
    )
  )
    fail('无效的媒体路径');
  return path.join(sub, name);
}
const policyFor = readOperator;
const h = (s: string) => createHash('sha256').update(s).digest('hex');
export class Runtime {
  private receiptSecret?: Promise<Buffer>;
  private pruneAt = 0;
  private sessions = new Map<string, Promise<Session>>();
  private readonly creationGate = new EndpointGate();
  private readonly bus = new EventEmitter();
  private readonly instance = fresh();
  private serial = Promise.resolve();
  private frames = new Map<
    string,
    { key: string; at: number; bytes: Buffer; mime: string; filename: string }
  >();
  private fallbackMedia?: { key: string; at: number; bytes: Buffer; mime: string; filename: string };
  private readonly calls = new Set<Promise<Obj>>();
  private readonly stopCalls = new AbortController();
  private closing = false;
  private shutdown?: Promise<void>;
  private lastSidecar = 0;
  private scanAt = 0;
  constructor(readonly base: string) {
    this.bus.setMaxListeners(150);
  }
  private async persist(s: Session, update?: Partial<Store> | ((current: Store) => Partial<Store> | undefined)) {
    s.saving = s.saving
      .catch(() => {})
      .then(async () => {
        // Serialize snapshots at write time. A log or media write enqueued
        // during a settings change must not overwrite newly committed settings.
        const patch = typeof update === 'function' ? update(s.state) : update;
        if (typeof update === 'function' && !patch) return;
        await atomic(path.join(s.dir, 'state.json'), patch ? { ...s.state, ...patch } : s.state);
        if (patch) Object.assign(s.state, patch);
      });
    await s.saving;
  }
  private noticeSeq = 0;
  private bump(s: Session, notify = false) {
    s.rev++;
    s.touched = Date.now();
    s.bus.emit('wake');
    if (notify) {
      this.noticeSeq++;
      this.bus.emit('wake');
    }
  }
  private bumpJob(s: Session, id: string, notify = false) {
    s.jobRev.set(id, (s.jobRev.get(id) || 0) + 1);
    s.bus.emit('job:' + id);
    this.bump(s, notify);
  }
  private dir(k: string) {
    return path.join(this.base, 'studios', keyOf(k));
  }
  private async open(k: string): Promise<Session> {
    if (this.closing) fail('正在退出。');
    keyOf(k);
    const found = this.sessions.get(k);
    if (found) return found;
    const p = (async () => {
      const dir = this.dir(k);
      const state = await json<Store>(path.join(dir, 'state.json')).catch((e) => {
        if (e.code === 'ENOENT') fail('未找到此工作室。请使用正确的会话键或创建新工作室。');
        throw e;
      });
      const engine = await JobEngine.open({
        dataDir: path.join(dir, 'engine'),
        baseUrl: state.settings.baseUrl,
        projectId: k,
        requestTimeoutMs: state.settings.requestTimeoutMs,
      });
      try {
        const lib = await WorkflowLibrary.open(path.join(dir, 'workflows'));
        const s: Session = {
          key: k,
          dir,
          state,
          engine,
          lib,
          rev: 1,
          jobRev: new Map(),
          endpointGate: new EndpointGate(),
          settingsGate: new EndpointGate(),
          bus: new EventEmitter(),
          saving: Promise.resolve(),
          touched: Date.now(),
        };
        s.bus.setMaxListeners(100);
        const phases = new Map<string, string>();
        let connection = '';
        const log = (event: string, jobId?: string) => {
          const rows = (s.state.log ??= []);
          rows.push({ at: Date.now(), event, jobId });
          if (rows.length > 100) rows.splice(0, rows.length - 100);
          void this.persist(s).catch(() => {});
        };
        engine.on('job', (j: Job) => {
          const phaseChanged = phases.get(j.id) !== j.status;
          if (phaseChanged) {
            phases.set(j.id, j.status);
            log('job:' + j.status, j.id);
          }
          this.bumpJob(s, j.id, phaseChanged && terminal(j.status));
        });
        engine.on('connection', () => {
          const snap = engine.connection(),
            n = String(snap.ws);
          if (n !== connection) {
            connection = n;
            log('websocket:' + n);
          }
          this.bump(s);
        });
        return s;
      } catch (e) {
        await engine.close();
        throw e;
      }
    })();
    this.sessions.set(k, p);
    try {
      return await p;
    } catch (e) {
      this.sessions.delete(k);
      throw e;
    }
  }
  private async create() {
    if (this.closing) fail('正在退出。');
    const k = fresh(),
      dir = this.dir(k);
    await fs.mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
    const dirs = await fs.readdir(path.dirname(dir));
    if (dirs.length >= 256) fail('已达到工作室上限。请使用已有会话键，或由本机操作人备份并清理旧工作室。');
    await fs.mkdir(dir, { mode: 0o700 });
    try {
      await atomic(path.join(dir, 'state.json'), {
        settings: { ...defaults },
        hidden: [],
        armed: {},
        delivered: {},
      });
    } catch (e) {
      // Only remove this operation's never-published empty directory.
      await fs.rmdir(dir).catch(() => {});
      throw e;
    }
    return this.open(k);
  }
  private grant(s: Session, p: Operator) {
    const g = s.state.grant,
      m = s.state.settings.notificationMode;
    return m !== 'off' && g && m === g.mode && p.binding === m && p.bindingId === g.bindingId
      ? m + ':' + g.bindingId + ':' + g.id
      : undefined;
  }
  private validDelivery(s: Session, p: Operator, tag: string, id: string) {
    const mode = s.state.settings.notificationMode;
    if (mode === 'off' || mode !== p.binding || !p.bindingId) return false;
    // Legacy jobs carry a target-bound plan in state. Never infer approval for a *new* job after migration.
    const active = this.grant(s, p);
    return !!active && (tag === active || (s.state.armed[id] === tag && tag === mode + ':' + p.bindingId));
  }
  private async chosenDir(root: string | undefined, selection: string | undefined) {
    if (!root) return undefined;
    try {
      const canonical = await authorizedDir(root, root);
      if (!selection) return canonical;
      const rel = path.relative(canonical, selection);
      if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return canonical; // new operator grant, not the old root
      return await authorizedDir(canonical, selection);
    } catch {
      return undefined;
    } // Do not silently widen a previously narrowed subtree if it disappeared.
  }
  private async settings(s: Session) {
    const p = await policyFor(s.dir),
      tag = this.grant(s, p),
      shown = tag ? s.state.settings.notificationMode : 'off';
    const dirs = await Promise.all(
      (['modelsDirectory', 'workflowsDirectory', 'outputDirectory'] as const).map(async (k) => [
        k,
        await this.chosenDir(p[k], s.state.settings[k]),
      ]),
    );
    return {
      ...s.state.settings,
      ...Object.fromEntries(dirs),
      notificationMode: shown,
      notificationNeedsConfirmation: s.state.settings.notificationMode !== 'off' && !tag,
      notificationBinding: p.binding || 'none',
      debugLog: (s.state.log || []).slice(-15),
      sidecarConnected: Date.now() - this.lastSidecar < 60000,
    };
  }
  private params(s: Session, j: CatalogJob) {
    return { ...(s.engine.effectiveParams(s.key, j.id) ?? s.state.effective?.[j.id] ?? {}), ...(j.params || {}) };
  }
  private job(s: Session, j: Job) {
    const hidden = new Set(s.state.hidden);
    const outputs = j.outputs.filter((o) => !hidden.has(hid(j.id, o.id)));
    return {
      ...j,
      scope: undefined,
      params: this.params(s, j),
      outputs,
    };
  }
  private summary(s: Session, j: CatalogJob, hidden = new Set(s.state.hidden)) {
    const outputs = [];
    for (const o of j.outputs) {
      if (!hidden.has(hid(j.id, o.id))) outputs.push(o);
      if (outputs.length >= 10) break;
    }
    return {
      ...j,
      scope: undefined,
      label: j.label.slice(0, 160),
      error: j.error?.slice(0, 450),
      params: Object.fromEntries(
        Object.entries(this.params(s, j))
          .slice(0, 10)
          .map(([k, v]) => [k.slice(0, 140), typeof v === 'string' ? v.slice(0, 180) : v]),
      ),
      cachedNodes: j.cachedNodes.slice(0, 8),
      outputs,
    };
  }
  private snapshotRevision(s: Session) {
    return { serverInstanceId: this.instance, revision: s.rev };
  }
  private async snapshot(s: Session) {
    const all = s.engine.catalogJobs(s.key).sort((a, b) => b.createdAt - a.createdAt);
    const hidden = new Set(s.state.hidden);
    const jobs = [];
    let used = 0;
    for (const row of all.slice(0, 100)) {
      const j = this.summary(s, row, hidden),
        n = Buffer.byteLength(JSON.stringify(j));
      if (used + n > 225000) break;
      used += n;
      jobs.push(j);
    }
    const assets = jobs
      .flatMap((j) =>
        j.outputs.map((o) => ({
          ...o,
          jobId: j.id,
          workflowId: j.workflowId,
          workflowName: j.label,
          createdAt: j.finishedAt || j.createdAt,
        })),
      )
      .slice(0, 80);
    return {
      sessionKey: s.key,
      version: VERSION,
      ...this.snapshotRevision(s),
      jobs,
      jobTotal: all.length,
      connection: s.engine.connection(),
      settings: await this.settings(s),
      assets,
    };
  }
  private catalogPage(s: Session, a: Obj) {
    const offset = a.offset, limit = a.limit, kind = a.kind;
    const query = String(a.search ?? '').toLowerCase().trim();
    if (!['assets', 'jobs'].includes(a.collection) || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 250 || query.length > 512)
      fail('无效的分页请求。');
    const hidden = new Set(s.state.hidden);
    const jobs = s.engine.catalogJobs(s.key, a.jobId);
    if (a.collection === 'jobs') {
      const keys = jobs.filter(j => !a.status || catalogStatuses[j.status] === a.status)
        .map(j => ({ id: j.id, createdAt: projectedDate(j.createdAt), job: j })).sort(newestFirst);
      return { total: keys.length, rows: keys.slice(offset, offset + limit).map(({ job }) => projectJob(this.summary(s, job, hidden))), revision: s.rev,
        ...(a.includeCatalogStamp===true?{catalogStamp:jobCatalogStamp(keys)}:{}) };
    }

    // All outputs from a job share a timestamp and a unique job-derived ID
    // prefix. Sort those groups, then sort only output IDs in intersecting
    // groups. Exact filtered totals still count all matches, without creating
    // up to 256,000 projected asset/parameter objects for every page request.
    const keys = jobs.filter(j => j.outputs.length)
      .map(j => ({ id: 'm_' + j.id, createdAt: projectedDate(j.finishedAt ?? j.createdAt), job: j }))
      .sort(newestFirst);
    const rows: Obj[] = [];
    let total = 0;
    // The common output tool can pin membership without using the broad session
    // revision, which also moves on unrelated queue/WS events.
    const stamp = a.includeCatalogStamp === true && createHash('sha256').update('legacy-output-catalog/v1');
    for (const { job } of keys) {
      const fullParams = query ? this.params(s, job) : undefined;
      const matchedJob = query && JSON.stringify([job.label, fullParams]).toLowerCase().includes(query);
      const matches = job.outputs.filter(o => !hidden.has(hid(job.id, o.id)) && (!kind || o.kind === kind) &&
        (!query || matchedJob || String(o.filename).toLowerCase().includes(query)));
      if (stamp && matches.length) stamp.update('\n').update(JSON.stringify([
        job.id,job.finishedAt??job.createdAt,matches.map(o=>o.id).sort(),
      ]));
      const startInJob = Math.max(0, offset - total);
      if (startInJob < matches.length && rows.length < limit) {
        const params = Object.fromEntries(Object.entries(fullParams ?? this.params(s, job)).slice(0, 12)
          .map(([k, v]) => [k.slice(0, 128), typeof v === 'string' ? v.slice(0, 240) : v]));
        const outputs = matches.sort((x, y) => String(x.id).localeCompare(String(y.id), 'en'))
          .slice(startInJob, startInJob + limit - rows.length);
        rows.push(...projectAssets({ ...job, params, outputs }));
      }
      total += matches.length;
    }
    return { total, rows, revision: s.rev, ...(stamp?{catalogStamp:stamp.digest('hex')}:{}) };
  }
  private async prepare(s: Session, workflowId: string, overrides: Obj, signal?: AbortSignal) {
    this.pinnedHttp(s);
    signal?.throwIfAborted();
    const w = s.lib.executionSource(workflowId),
      info: Obj = {};
    const keys = [...new Set(Object.values(w.graph).map((n) => n.class_type))];
    for (let i = 0; i < keys.length; i += 4)
      await Promise.all(
        keys.slice(i, i + 4).map(async (k) => {
          try {
            const part = await s.engine.listNodes(k, signal);
            if (part?.[k]) info[k] = part[k];
          } catch (e) {
            signal?.throwIfAborted();
            if (!(e instanceof HttpError) || e.httpStatus !== 404) throw e;
          }
        }),
      );
    const p = await policyFor(s.dir);
    signal?.throwIfAborted();
    const options = {
      trustedClasses: p.trustedClasses || [],
      uploadedMedia: (s.state.uploaded || []).filter((x) => x.baseUrl === s.state.settings.baseUrl),
    };
    const graph = applyOverrides(w.graph, overrides, info, options),
      v = validateWorkflow(graph, info, options);
    const effective = Object.fromEntries(
      normalizedParameters(graph, info)
        .filter((x) => ['model', 'seed', 'width', 'height', 'steps', 'batch'].includes(x.kind))
        .slice(0, 48)
        .map((x) => [x.key, x.value]),
    );
    return { w, p, graph, v, effective };
  }
  private replay(s: Session, key: string | undefined, workflowId: string, overrides: Obj, retryOfJobId?: string) {
    if (key === undefined) return;
    const prior = s.engine.findByKey(s.key, key);
    if (!prior) return;
    // Imported workflow IDs refer to immutable packages. A committed receipt for
    // these inputs is a read, even if today's server or node policy has changed.
    if (prior.retryOfJobId !== retryOfJobId)
      fail('此幂等键未绑定本次操作及准确的重试源任务。请用 find_submission 查询原回执；不会重新提交。');
    if (prior.workflowId !== workflowId || !isDeepStrictEqual(prior.params ?? {}, overrides))
      fail('此幂等键已用于不同的工作流或覆盖参数。');
    return prior;
  }
  private async changeEndpoint<T>(s: Session, fn: () => Promise<T>) {
    const old = s.state.settings.baseUrl;
    try {
      return await fn();
    } catch (e) {
      if (s.engine.connection().baseUrl !== old) s.engine.restoreEndpoint(old);
      throw e;
    }
  }
  private async live(s: Session, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const c = s.engine.connection();
    if (!c.connected || c.baseUrl !== s.state.settings.baseUrl)
      await s.engine.connect(s.state.settings.baseUrl, signal);
    signal?.throwIfAborted();
  }
  private pinnedHttp(s: Session) {
    // Read-only metadata uses only the already authorized HTTP address.
    // Never open a WS or implicitly follow a replacement studio/device to
    // diagnose an unavailable progress connection.
    if (s.engine.connection().baseUrl !== safeURL(s.state.settings.baseUrl))
      fail('旧工作室的设备端点未对齐；请显式重新连接原设备。');
  }
  private async issue(s: Session, id: string) {
    if (!terminal(s.engine.status(s.key, id))) fail('只对终态任务签发只读回执。');
    const dir = path.join(this.base, 'receipts');
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    this.receiptSecret ??= (async () => {
      const f = path.join(this.base, 'receipt-key-v1');
      try {
        const key = await fs.readFile(f);
        if (key.length !== 32) fail('本地回执密钥无效。');
        return key;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
      const data = randomBytes(32),
        tmp = f + '.' + fresh() + '.tmp';
      try {
        await fs.writeFile(tmp, data, { flag: 'wx', mode: 0o600 });
        await fs.rename(tmp, f);
        return data;
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
    })().catch((e) => {
      this.receiptSecret = undefined;
      throw e;
    });
    const secret = await this.receiptSecret;
    const now = Date.now(),
      day = Math.floor(now / 86400000),
      expiresAt = (day + 2) * 86400000,
      receipt = createHmac('sha256', secret)
        .update(s.key + ':' + id + ':' + day)
        .digest('hex')
        .slice(0, 48);
    await atomic(path.join(dir, h(receipt) + '.json'), { key: s.key, id, expiresAt });
    if (now - this.pruneAt > 3600000) {
      this.pruneAt = now;
      for (const name of (await fs.readdir(dir).catch(() => [])).slice(0, 5000)) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const file = path.join(dir, name);
        const existing = await fs.lstat(file).catch(() => null);
        if (existing?.isFile() && now - existing.mtimeMs > 3 * 86400000)
          await fs.rm(file, { force: true }).catch(() => {});
      }
    }
    return { receipt, expiresAt };
  }
  private async redemption(a: Obj, signal?: AbortSignal) {
    if (typeof a.receipt !== 'string' || !/^[a-f0-9]{48}$/.test(a.receipt)) fail('回执无效或已过期。');
    const r = await json<null | { key: string; id: string; expiresAt: number }>(
      path.join(this.base, 'receipts', h(a.receipt) + '.json'),
      null,
    );
    if (!r || r.expiresAt < Date.now()) fail('回执无效或已过期。');
    const s = await this.open(r.key),
      j = this.job(s, await s.engine.refreshOutputs(s.key, r.id, signal));
    const result: Obj = {
      expiresAt: r.expiresAt,
      job: {
        id: j.id,
        status: j.status,
        finishedAt: j.finishedAt,
        elapsedMs: j.startedAt && j.finishedAt ? j.finishedAt - j.startedAt : undefined,
      },
    };
    if (a.includeImage) {
      const candidates = j.outputs.filter((o) => o.kind === 'image').slice(0, 3);
      const maxBytes = 320 * 1024;
      const timeout = AbortSignal.timeout(4500);
      const budget = signal ? AbortSignal.any([timeout, signal]) : timeout;
      for (const im of candidates) {
        signal?.throwIfAborted();
        if (budget.aborted) break;
        if (s.state.hidden.includes(hid(j.id, im.id))) continue;
        try {
          let b;
          try {
            const part = await s.engine.readOutputRange(s.key, j.id, im.id, { start: 0, end: maxBytes - 1 }, budget);
            if (part.end + 1 !== part.total) continue;
            b = part;
          } catch (e) {
            if (!(e instanceof OutputRangeUnsupported)) throw e;
            b = await s.engine.readOutput(s.key, j.id, im.id, { maxBytes, signal: budget });
          }
          if (b.bytes.length && !s.state.hidden.includes(hid(j.id, im.id))) {
            result._image = { data: b.bytes.toString('base64'), mimeType: b.mime };
            break;
          }
        } catch {
          signal?.throwIfAborted();
          // An archived file can disappear after completion. The receipt's
          // job summary and permitted output types remain useful without it.
        }
      }
      if (candidates.length && !result._image) result.inlineImageUnavailable = true;
    }
    // Redemption may spend several seconds reading image bytes. Do not
    // return a stale inventory (or inline-image availability warning) for
    // an asset hidden after the initial local snapshot.
    result.job.outputs = j.outputs.filter((o) => !s.state.hidden.includes(hid(j.id, o.id)))
      .map((o) => ({ kind: o.kind, mime: o.mime }));
    if (result.inlineImageUnavailable && !result.job.outputs.some((o: Obj) => o.kind === 'image'))
      delete result.inlineImageUnavailable;
    return result;
  }
  private async notice(signal?: AbortSignal): Promise<Obj> {
    if (this.closing || signal?.aborted) return { notice: null };
    this.lastSidecar = Date.now();
    if (Date.now() - this.scanAt > 60_000) {
      this.scanAt = Date.now();
      for (const k of await fs.readdir(path.join(this.base, 'studios')).catch(() => [])) {
        if (KEY.test(k)) await this.open(k).catch(() => {});
      }
    }
    const claim = async () => {
      if (this.closing || signal?.aborted) return null;
      for (const p of this.sessions.values()) {
        if (this.closing || signal?.aborted) return null;
        const s = await p.catch(() => null);
        if (!s) continue;
        const mode = s.state.settings.notificationMode;
        if (mode === 'off') continue;
        const plans = new Map(Object.entries(s.state.armed));
        for (const { jobId, tag } of s.engine.notificationPlans(s.key, true)) plans.set(jobId, tag);
        if (!plans.size) continue;
        let policy: Operator;
        try {
          policy = await policyFor(s.dir);
        } catch {
          continue;
        } // One unreadable studio cannot stop notices for all other studios.
        if (mode !== policy.binding || !policy.bindingId) continue;
        for (const [id, armedMode] of plans) {
          if (!this.validDelivery(s, policy, armedMode, id) || s.state.delivered[id]) continue;
          let status;
          try {
            status = s.engine.status(s.key, id);
          } catch {
            continue;
          }
          if (!terminal(status)) continue;
          // Claim durably BEFORE the external hand-off. Never launch a second AI turn after an uncertain delivery.
          let receipt;
          try {
            ({ receipt } = await this.issue(s, id));
          } catch {
            continue; // A broken receipt must not block every later ready job.
          }
          if (this.closing || signal?.aborted) return null;
          const claimId = fresh();
          const reservation = { id: claimId, tag: armedMode, at: Date.now() };
          let saved = false;
          try {
            await this.persist(s, current => {
              if (this.closing || signal?.aborted || current.delivered[id] ||
                  !this.validDelivery(s, policy, armedMode, id)) return;
              saved = true;
              return {
                claims: { ...current.claims, [id]: reservation },
                delivered: { ...current.delivered, [id]: 'claimed' },
              };
            });
          } catch {
            break; // No claim for this studio can be saved; let other studios deliver.
          }
          if (!saved) continue;
          if (this.closing || signal?.aborted) {
            // The caller left during persistence. No claim has been returned
            // to a watcher yet, so releasing it cannot duplicate a delivery.
            // Keep this serialized with other takers and fail closed if the
            // release cannot be written. Never release a handed-off claim.
            try {
              await this.persist(s, current =>
                activeClaim(current, id, claimId) ? resolvedClaim(current, id) : undefined);
            } catch {
              return null;
            }
            this.bump(s, true);
            return null;
          }
          return {
            notice: {
              sessionKey: s.key,
              jobId: id,
              status,
              mode,
              receipt,
              claimId,
              conversation: policy.conversation,
              projectId: policy.projectId,
            },
          };
        }
      }
      return null;
    };
    let result: Obj | null = null;
    const locked = () => {
      const key = this.serial.then(async () => {
        result = await claim();
      });
      this.serial = key.catch(() => {});
      return key;
    };
    const before = this.noticeSeq;
    await locked();
    if (result) return result;
    if (this.closing || signal?.aborted) return { notice: null };
    if (before === this.noticeSeq) await wseq(this.bus, 15000, signal);
    if (this.closing || signal?.aborted) return { notice: null };
    await locked();
    return result || { notice: null };
  }
  async dispatch(method: string, a: Obj, signal?: AbortSignal): Promise<Obj> {
    if (this.closing) fail('正在退出。');
    const shutdown = this.stopCalls.signal;
    const call = this.dispatchActive(method, a, signal ? AbortSignal.any([signal, shutdown]) : shutdown);
    this.calls.add(call);
    try {
      return await call;
    } finally {
      this.calls.delete(call);
    }
  }
  private async dispatchActive(method: string, a: Obj, signal: AbortSignal): Promise<Obj> {
    if (method === 'internal_take_notice') return this.notice(signal);
    if (method === 'internal_run_guarded_dispatch') method = 'run_workflow';
    // Older peers can still use the exact-parent path when this newer owner
    // performs the guard itself.
    if (method === 'internal_retry_guarded_dispatch' || method === 'internal_retry_exact_parent') method = 'retry_job';
    if (signal?.aborted) fail('工作室请求已停止。');
    if (method === 'read_completion') return this.redemption(a, signal);
    if (method === 'open_session' || ['open_panel', 'studio', 'side_panel'].includes(method)) {
      const s = a.sessionKey ? await this.open(keyOf(a.sessionKey)) :
        await this.creationGate.with('write', () => this.create(), signal);
      return this.snapshot(s);
    }
    const s = await this.open(keyOf(a.sessionKey));
    s.touched = Date.now();
    const dispatch = () => this.scoped(s, method, a, signal);
    // Serialize settings patches without delaying notification-off behind a slow POST. Only a real
    // endpoint change requires excluding submitters; compare the address inside the settings gate.
    if (method === 'connect')
      return s.settingsGate.with('write', () => s.endpointGate.with('write', dispatch, signal), signal);
    if (method === 'update_settings')
      return s.settingsGate.with(
        'write',
        () =>
          a.baseUrl && safeURL(a.baseUrl) !== s.state.settings.baseUrl
            ? s.endpointGate.with('write', dispatch, signal)
            : dispatch(),
        signal,
      );
    if (
      [
        'validate_workflow',
        'run_workflow',
        'retry_job',
        'upload_media',
        'system_info',
        'list_nodes',
        'list_models',
      ].includes(method)
    )
      return s.endpointGate.with('read', dispatch, signal);
    return dispatch();
  }
  private async scoped(s: Session, method: string, a: Obj, signal?: AbortSignal): Promise<Obj> {
    if (this.closing || signal?.aborted) fail('工作室请求已停止。');
    switch (method) {
      case 'create_receipt':
        return this.issue(s, a.jobId);
      case 'debug_log':
        return { entries: s.state.log || [] };
      case 'bind_chat': {
        const p = await policyFor(s.dir);
        if (
          !p.ticketHash ||
          Date.now() > (p.ticketExpiry || 0) ||
          typeof a.ticket !== 'string' ||
          h(a.ticket) !== p.ticketHash
        )
          fail('绑定票无效或过期，请由本机操作人重新签发。');
        return {
          pendingHook: true,
          message:
            '已验证一次性绑定票；等待 Antigravity 的真实工具完成 Hook 提供会话 ID。无 Hook 的宿主不会绑定。',
        };
      }
      case 'internal_check_notice': {
        if (!activeClaim(s.state, a.jobId, a.claimId)) return { allowed: false };
        const p = await policyFor(s.dir);
        const c = activeClaim(s.state, a.jobId, a.claimId);
        if (!c || this.closing || signal?.aborted) return { allowed: false };
        if (this.validDelivery(s, p, c.tag, a.jobId)) return { allowed: true };
        let suppressed = false;
        await this.persist(s, current => {
          if (!activeClaim(current, a.jobId, a.claimId)) return;
          suppressed = true;
          return resolvedClaim(current, a.jobId, 'suppressed-after-revoke');
        });
        if (suppressed) this.bump(s);
        return { allowed: false };
      }
      case 'internal_notice_receipt': {
        let committed = false;
        await this.persist(s, current => {
          if (!activeClaim(current, a.jobId, a.claimId)) return;
          committed = true;
          const patch = resolvedClaim(current, a.jobId, a.delivered ? 'accepted-by-agentapi' : 'failed-or-uncertain');
          if (!a.delivered && [
            'project-mismatch', 'agentapi-missing', 'host-refused', 'timeout-or-interrupted', 'route-unavailable',
          ].includes(a.reason)) patch.deliveryReasons = { ...current.deliveryReasons, [a.jobId]: a.reason };
          return patch;
        });
        if (committed) this.bump(s);
        return { ok: committed };
      }
      case 'snapshot':
        return a.internalRevisionOnly === true ? this.snapshotRevision(s) : this.snapshot(s);
      case 'connect': {
        const old = s.state.settings.baseUrl,
          target = a.url ? safeURL(a.url) : old,
          hasJobs = s.engine.hasJobs(s.key);
        if (hasJobs && target !== old) fail('工作室已有任务，不能改绑端点；请创建新工作室。');
        const con = await this.changeEndpoint(s, async () => {
          const connected = await (a.detect && !hasJobs ? s.engine.detect(undefined, signal) : s.engine.connect(target, signal));
          signal?.throwIfAborted();
          if (connected.baseUrl !== old)
            await this.persist(s, current => {
              signal?.throwIfAborted();
              return { settings: { ...current.settings, baseUrl: connected.baseUrl }, uploaded: [] };
            });
          return connected;
        });
        this.bump(s);
        return {
          connection: con,
          detection: a.detect ? (hasJobs ? 'known-endpoint' : 'detected') : 'specified',
        };
      }
      case 'system_info': {
        this.pinnedHttp(s);
        return { system: await s.engine.systemInfo(signal), connection: s.engine.connection() };
      }
      case 'list_nodes': {
        this.pinnedHttp(s);
        if (a.className) return { nodes: await s.engine.listNodes(a.className, signal) };
        const all = await s.engine.listNodeNames(signal);
        const query = a.query?.toLowerCase();
        const names = query ? all.filter((name) => name.toLowerCase().includes(query)) : all;
        const { names: nodes, ...page } = catalogNames(names, a.offset || 0, a.limit || 100);
        return { nodes, ...page };
      }
      case 'list_models': {
        this.pinnedHttp(s);
        // Preserve exact server order and identifiers.
        const rows = await s.engine.listModels(a.folder, signal);
        const { names: models, ...page } = catalogNames(rows, a.offset || 0, a.limit || 100);
        return { models, ...page };
      }
      case 'list_workflows': {
        return s.lib.page(a, a.offset || 0, a.limit || 100, a.internalWorkflowIndex === true);
      }
      case 'get_workflow': {
        const w = s.lib.describe(a.id);
        return { workflow: { ...w, graph: a.includeGraph ? w.graph : undefined } };
      }
      case 'workflow_skill':
        return a.reference
          ? { reference: a.reference, text: s.lib.reference(a.id, a.reference) }
          : { skill: s.lib.skill(a.id) };
      case 'import_workflow': {
        const w = await s.lib.import({
          name: a.name,
          graph: a.graph,
          category: a.category,
          tags: a.tags,
          notes: a.notes,
          description: a.description,
          references: a.references,
        });
        this.bump(s);
        return { workflow: { ...w, graph: undefined, skill: undefined } };
      }
      case 'validate_workflow':
      case 'run_workflow': {
        const overrides = a.overrides || {};
        if (method === 'run_workflow') {
          const prior = this.replay(s, a.idempotencyKey, a.workflowId, overrides);
          if (prior) return { job: this.job(s, prior) };
          await this.live(s, signal);
        }
        const { w, p, graph, v, effective } = await this.prepare(s, a.workflowId, overrides, signal);
        if (method === 'validate_workflow') return s.engine.connection().connected ? { ...v } : {
          ...v,
          warnings: [...v.warnings, '只检查了固定设备的 HTTP 节点清单；WebSocket 未连接，不代表可以提交任务。'],
        };
        if (!v.valid || !v.liveValidated) fail('工作流验证失败：' + v.errors.slice(0, 8).join('；'));
        const tag = this.grant(s, p);
        const job = await s.engine.run({
          workflow: graph,
          workflowId: w.id,
          label: a.label || w.name,
          params: overrides,
          effectiveParams: effective,
          scope: s.key,
          idempotencyKey: a.idempotencyKey,
          notificationTag: tag,
        }, signal, (classes, start) => dispatchWithOperatorTrust(s.dir, classes, start));
        return { job: this.job(s, job) };
      }
      case 'find_submission': {
        const j = s.engine.findByKey(s.key, a.idempotencyKey);
        return { found: !!j, job: j ? this.job(s, j) : undefined };
      }
      case 'get_job': {
        if (a.textView !== undefined) {
          const request = parseJobTextView(a.textView);
          const { status, text } = await s.engine.readCapturedText(s.key, a.jobId);
          signal?.throwIfAborted();
          const { payload, isError } = formatJobTextView({
            jobId: a.jobId,
            status,
            entries: text?.entries,
            catalogEvidence: text?.evidence,
            textRetention: text && {
              olderEvictions: text.overflow,
              legacyUnknown: text.evidence !== 'authoritative_terminal_history',
            },
          }, request);
          return isError ? { ...payload, isError: true } : payload;
        }
        const j = s.engine.get(s.key, a.jobId);
        return {
          job: this.job(s, j),
          notificationDelivery: s.state.delivered[j.id] || 'none',
          notificationReason: s.state.deliveryReasons?.[j.id],
          notificationClaimedAt: s.state.claims?.[j.id]?.at,
        };
      }
      case 'internal_catalog_page':
        return this.catalogPage(s, a);
      case 'list_jobs': {
        const rows = s.engine.catalogJobs(s.key).filter((j) => !a.status || j.status === a.status)
            .sort((a, b) => b.createdAt - a.createdAt),
          offset = a.offset || 0;
        const hidden = new Set(s.state.hidden);
        let n = 0;
        const jobs = [];
        for (const row of rows.slice(offset, offset + (a.limit || 80))) {
          const v = this.summary(s, row, hidden);
          n += Buffer.byteLength(JSON.stringify(v));
          if (n > 350000) break;
          jobs.push(v);
        }
        return {
          jobs,
          offset,
          total: rows.length,
          nextOffset: offset + jobs.length < rows.length ? offset + jobs.length : undefined,
        };
      }
      case 'watch_job': {
        if (a.jobId) s.engine.status(s.key, a.jobId);
        const revision = () => (a.jobId ? s.jobRev.get(a.jobId) || 0 : s.rev);
        if (a.after === revision() && (!a.serverInstanceId || a.serverInstanceId === this.instance))
          await wseq(
            s.bus,
            Math.min(a.timeoutMs ?? 20000, 25000),
            signal,
            a.jobId ? 'job:' + a.jobId : 'wake',
          );
        signal?.throwIfAborted();
        const changed = () => a.after !== revision() || (!!a.serverInstanceId && a.serverInstanceId !== this.instance);
        if (!a.jobId && a.internalRevisionOnly === true) return { ...this.snapshotRevision(s), changed: changed() };
        return {
          ...(a.jobId
            ? {
                job: this.summary(s, s.engine.get(s.key, a.jobId)),
                serverInstanceId: this.instance,
                revision: revision(),
              }
            : await this.snapshot(s)),
          changed: changed(),
        };
      }
      case 'wait_job': {
        const deadline = Date.now() + Math.min(a.timeoutMs ?? s.state.settings.waitTimeoutMs, 110000);
        let status = s.engine.status(s.key, a.jobId);
        while (!terminal(status) && status !== 'unknown' && Date.now() < deadline) {
          if (this.closing || signal?.aborted) fail('等待已终止；ComfyUI 任务不被取消。');
          await sig(signal, () =>
            wseq(s.bus, Math.max(1, deadline - Date.now()), signal, 'job:' + a.jobId),
          );
          signal?.throwIfAborted();
          status = s.engine.status(s.key, a.jobId);
        }
        const job = s.engine.get(s.key, a.jobId);
        return { job: this.job(s, job), timedOut: !terminal(job.status) && Date.now() >= deadline };
      }
      case 'cancel_job':
        return { job: this.job(s, await s.engine.cancel(s.key, a.jobId, signal)) };
      case 'retry_job': {
        const old = s.engine.get(s.key, a.jobId);
        if (!['failed', 'cancelled'].includes(old.status) || !old.workflowId)
          fail('仅对已失败或取消的工作流重试；成功任务请明确发起一次新的 run。');
        const prior = this.replay(s, a.idempotencyKey, old.workflowId, old.params ?? {}, old.id);
        if (prior) return { job: this.job(s, prior) };
        await this.live(s, signal);
        const { p, v, graph, effective } = await this.prepare(s, old.workflowId, old.params || {}, signal);
        if (!v.valid || !v.liveValidated)
          fail('当前本机策略或节点目录未通过重新验证：' + v.errors.slice(0, 5).join('；'));
        const tag = this.grant(s, p);
        const job = await s.engine.run({
          workflow: graph,
          workflowId: old.workflowId,
          retryOfJobId: old.id,
          label: old.label,
          params: old.params || {},
          effectiveParams: effective,
          scope: s.key,
          idempotencyKey: a.idempotencyKey,
          notificationTag: tag,
        }, signal, (classes, start) => dispatchWithOperatorTrust(s.dir, classes, start));
        return { job: this.job(s, job) };
      }
      case 'get_outputs': {
        const job = a.internalVisibleOnly === true ? s.engine.get(s.key, a.jobId) :
          await s.engine.refreshOutputs(s.key, a.jobId, signal);
        return { outputs: this.job(s, job).outputs };
      }
      case 'get_preview':
      case 'get_media': {
        const checkVisible = () => {
          if (method === 'get_media' && s.state.hidden.includes(hid(a.jobId, a.outputId)))
            fail('该资产记录已移除。');
        };
        checkVisible();
        const offset = a.offset ?? 0,
          limit = Math.max(1, Math.min(a.limit ?? 384 * 1024, 384 * 1024)),
          ck = s.key + ':' + a.jobId + ':' + a.outputId;
        let media, frameId: string | undefined;
        if (method === 'get_preview') {
          if (offset > 0 && !a.frameId) fail('预览分片必须传入首块返回的 frameId。');
          if (a.frameId) {
            const stored = this.frames.get(ck + ':' + a.frameId);
            if (!stored || Date.now() - stored.at > 30000) fail('此预览帧已过期，请重新读第一块。');
            frameId = a.frameId;
            media = stored;
          } else {
            media = await s.engine.readPreview(s.key, a.jobId);
            frameId = createHash('sha256').update(media.bytes).digest('hex');
            if (media.bytes.length > limit) {
              const k = ck + ':' + frameId;
              this.frames.delete(k);
              this.frames.set(k, { ...media, key: k, at: Date.now() });
              while (this.frames.size > 4) this.frames.delete(this.frames.keys().next().value!);
            }
          }
        } else if (this.fallbackMedia?.key === ck && Date.now() - this.fallbackMedia.at < 30000)
          media = this.fallbackMedia;
        else {
          try {
            const part = await s.engine.readOutputRange(s.key, a.jobId, a.outputId, {
              start: offset,
              end: offset + limit - 1,
            }, signal);
            // The asset may have been forgotten during the upstream request.
            checkVisible();
            return {
              mime: part.mime,
              filename: part.filename,
              total: part.total,
              offset,
              nextOffset: part.end + 1 < part.total ? part.end + 1 : undefined,
              data: part.bytes.toString('base64'),
            };
          } catch (e) {
            if (!(e instanceof OutputRangeUnsupported)) throw e;
            checkVisible();
            media = await s.engine.readOutput(s.key, a.jobId, a.outputId, { signal });
            checkVisible();
            this.fallbackMedia = { ...media, key: ck, at: Date.now() };
          }
        }
        if (offset >= media.bytes.length) fail('偏移量超出结果范围。');
        const end = Math.min(media.bytes.length, offset + limit);
        return {
          mime: media.mime,
          frameId,
          filename: media.filename,
          total: media.bytes.length,
          offset,
          nextOffset: end < media.bytes.length ? end : undefined,
          data: media.bytes.subarray(offset, end).toString('base64'),
        };
      }
      case 'upload_media': {
        const {maxBytes,maxMiB}=studioMediaUploadLimit(true);
        const issue = studioMediaUploadIssue(a.data,maxBytes);
        if (issue === 'invalid_base64') fail('上传内容并非有效 base64');
        if (issue) fail(`文件必须大于零且不超过 ${maxMiB} MiB`);
        const b = Buffer.from(a.data, 'base64');
        const confirmUploadActive = () => {
          if (this.closing || signal?.aborted) fail('上传在发送前已停止；未上传文件。');
        };
        try {
          await this.live(s, signal);
        } catch (e) {
          confirmUploadActive();
          throw e;
        }
        confirmUploadActive();
        const baseUrl = s.state.settings.baseUrl; // endpoint read gate remains held through persistence
        const uploaded = await s.engine.uploadMedia({ filename: a.filename, bytes: b, mime: a.mime }, signal);
        try {
          await this.persist(s, (current) => ({
            uploaded: [
              ...(current.uploaded || []).filter((x) => x.relativePath !== uploaded.relativePath),
              { relativePath: uploaded.relativePath, mime: a.mime, baseUrl },
            ].slice(-1000),
          }));
        } catch {
          fail('设备已确认上传，但工作室未能保存上传记录。请检查写入权限；不要盲目重复上传。');
        }
        return uploaded;
      }
      case 'forget_asset': {
        if (a.confirm !== true) fail('必须明确确认移除此记录。');
        const j = s.engine.get(s.key, a.jobId);
        if (!j.outputs.some((o) => o.id === a.outputId)) fail('未找到资产');
        const k = hid(j.id, a.outputId);
        let changed = false;
        await this.persist(s, (current) => {
          if (current.hidden.includes(k)) return;
          changed = true;
          return { hidden: [...current.hidden, k] };
        });
        if (changed) {
          if (this.fallbackMedia?.key === s.key + ':' + k) this.fallbackMedia = undefined;
          // A job watch projects the same visible output list; publish its
          // new revision as well as the Studio-wide catalog revision.
          this.bumpJob(s, j.id);
        }
        return { forgotten: true, upstreamFileDeleted: false };
      }
      case 'output_path': {
        const selection = s.state.settings.outputDirectory;
        const p = await policyFor(s.dir);
        if (!p.outputDirectory) fail('请先从本地设置命令授权 ComfyUI 输出根目录。');
        const o = this.job(s, s.engine.get(s.key, a.jobId)).outputs.find((o) => o.id === a.outputId);
        if (!o || o.type !== 'output') fail('只允许当前工作室的输出记录。');
        const root = await this.chosenDir(p.outputDirectory, selection);
        if (!root) fail('已选输出目录已移动或失效，请在本机重新授权/选择。');
        const fromComfy = await authorizedDir(
          p.outputDirectory,
          path.join(p.outputDirectory, uriSafeRelative(o.subfolder, o.filename)),
        );
        const dest = await authorizedDir(root, fromComfy);
        if (!(await fs.stat(dest)).isFile()) fail('输出文件不存在');
        // The local operator may revoke or replace the grant while these
        // filesystem calls are in flight. An independent Studio call can
        // also select a different subtree, without changing the grant.
        const current = await policyFor(s.dir);
        if (current.outputDirectory !== p.outputDirectory || s.state.settings.outputDirectory !== selection)
          fail('输出目录授权或选择已更改，请重新确认后再读取。');
        // Path resolution can wait on disk while a different Studio call
        // hides the selected record. Keep path readback and Explorer scoped
        // to an asset that is still visible at the point of use.
        if (s.state.hidden.includes(hid(a.jobId, a.outputId))) fail('该资产记录已移除。');
        if (this.closing || signal?.aborted) fail('工作室请求已停止。');
        const dir = path.dirname(dest);
        if (a.openDirectory) {
          if (process.platform !== 'win32') fail('打开本地输出目录仅适用于 Windows。');
          const explorer = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
          const c = spawn(explorer, [dir], { shell: false, stdio: 'ignore', windowsHide: true });
          await new Promise<void>((ok, no) => {
            c.once('spawn', ok);
            c.once('error', no);
          });
          c.unref();
        }
        return { path: dest, directory: dir, opened: !!a.openDirectory };
      }
      case 'get_settings':
        return { settings: await this.settings(s) };
      case 'update_settings': {
        const p = await policyFor(s.dir);
        const cfg = { ...s.state.settings };
        const before = cfg.baseUrl;
        const stagedVote: { grant?: Store['grant']; clearLegacy?: boolean } = {};
        if (a.baseUrl) {
          const u = safeURL(a.baseUrl);
          if (u !== cfg.baseUrl && s.engine.hasJobs(s.key)) fail('已有任务的工作室不能改绑 ComfyUI。');
          cfg.baseUrl = u;
        }
        for (const k of ['modelsDirectory', 'workflowsDirectory', 'outputDirectory'] as const) {
          if (a[k] !== undefined && a[k] !== cfg[k]) {
            if (!a[k]) {
              delete cfg[k];
              continue;
            }
            if (!p[k]) fail('请用本机 configure 命令授权目录后再选取子目录。');
            const d = await authorizedDir(p[k]!, a[k]);
            if (!(await fs.stat(d)).isDirectory()) fail('该路径不是目录');
            cfg[k] = d;
          }
        }
        if (a.notificationMode !== undefined) {
          if (a.notificationMode !== 'off' && p.binding !== a.notificationMode)
            fail('请先用本机 configure 命令授权本工作室的通知目标。');
          cfg.notificationMode = a.notificationMode;
          if (a.notificationMode === 'off') {
            stagedVote.clearLegacy = true;
            stagedVote.grant = undefined;
          } else {
            if (!p.bindingId) fail('绑定信息不完整，请由本机操作人重新绑定。');
            stagedVote.grant = this.grant(s, p)
              ? s.state.grant
              : { id: fresh(), bindingId: p.bindingId, mode: a.notificationMode };
          }
        }
        if (a.requestTimeoutMs !== undefined) cfg.requestTimeoutMs = a.requestTimeoutMs;
        if (a.waitTimeoutMs !== undefined) cfg.waitTimeoutMs = a.waitTimeoutMs;
        const patch: Partial<Store> = { settings: cfg };
        if (cfg.baseUrl !== before) patch.uploaded = [];
        if (a.notificationMode !== undefined) {
          patch.grant = stagedVote.grant;
          if (stagedVote.clearLegacy) patch.armed = {};
        }
        await this.changeEndpoint(s, async () => {
          if (cfg.baseUrl !== before) await s.engine.connect(cfg.baseUrl, signal);
          await this.persist(s, () => {
            signal?.throwIfAborted();
            return patch;
          });
        });
        this.bump(s, true);
        return { settings: await this.settings(s), requestTimeoutApplies: 'next coordinator start' };
      }
      default:
        throw Error('未知工具。');
    }
  }
  close() {
    if (!this.shutdown) {
      this.closing = true;
      this.shutdown = Promise.resolve().then(() => this.closeSessions());
      this.stopCalls.abort(new DOMException('工作室正在退出；请求已停止。', 'AbortError'));
    }
    return this.shutdown;
  }
  private async closeSessions() {
    // Stop waits, queued operations and preflight via the runtime signal,
    // but drain admitted calls before releasing the writer lock. A durable
    // write, claim rollback, or acknowledgement of an already-dispatched
    // POST can still be in progress even if the caller stopped waiting.
    await Promise.allSettled(this.calls);
    for (const v of this.sessions.values()) {
      const s = await v.catch(() => null);
      if (s) {
        s.bus.emit('closed');
        s.bus.emit('wake');
        await s.engine.close();
        await s.saving.catch(() => {});
      }
    }
    this.sessions.clear();
  }
}
