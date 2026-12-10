import { wirePromptSeeds } from "../../workflows/seed.js";
import { isCompleteCreationReply, isPromptAcknowledgment, targetedCancelAck } from '../../comfyui/queue-evidence.js';
import { terminalEvidence } from '../../shared/terminal-evidence.js';
import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import WebSocket, { type RawData } from 'ws';
import { Store, type IndexedStoredJob } from './store.js';
import { addScopedTextOutput, completeScopedTextOutputs, type ScopedTextArchive } from './text-output.js';
import { readPortLocks } from '../../comfyui/discovery.js';
import { hasComfySystemStats, projectComfySystemStats } from '../../comfyui/system-stats.js';
import { LOCAL_NODE_CLASSES, nodeTrustMetadata } from '../library/graph.js';
import {
  fetchBytes,
  coherentMediaFields,
  json,
  queueJson,
  deletePending,
  postJson,
  HttpError,
  plausibleMedia,
  isObj,
  loopbackBase,
  mediaMime,
  outputs,
  parsePreview,
  rejectNonMediaResponse,
  safeError,
  safePart,
} from './transport.js';
import type {
  EngineOptions,
  Job,
  OutputRef,
  RunInput,
  StoredJob,
  WaitOptions,
  Workflow,
  BytesMedia,
} from './types.js';
import { validNotificationTag } from './types.js';
export * from './types.js';
export { loopbackBase };
/** A plain HTTP 200 means the local server ignored the Range request. */
export class OutputRangeUnsupported extends Error {}
const clone = <T>(x: T): T => structuredClone(x);
const done = (s: Job['status']) => ['succeeded', 'failed', 'cancelled'].includes(s);
const active = (s: IndexedStoredJob) => !done(s.job.status);
const witnessedRunning = (s: IndexedStoredJob) => s.job.status === 'running' || s.job.startedAt !== undefined;
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** Cancel only this caller's wait for a coalesced operation. */
function waitForCaller<T>(operation: Promise<T>, stop?: AbortSignal): Promise<T> {
  if (!stop) return operation;
  let abort: () => void;
  return new Promise<T>((resolve, reject) => {
    abort = () => reject(stop.reason);
    stop.addEventListener('abort', abort, { once: true });
    if (stop.aborted) abort();
    operation.then(resolve, reject);
  }).finally(() => stop.removeEventListener('abort', abort));
}
const RECOVERY_HISTORY_LIMIT = 4;
const ARCHIVE_HISTORY_LIMIT = 2;
const ARCHIVE_BATCH = 16;
const ARCHIVE_RECHECK_MS = 30000;
const QUEUE_DRAIN_RETRY_MS = 140;
type RecoveryOptions = { target?: IndexedStoredJob; offline?: boolean; explicit?: boolean; scope?: string };
type HistoryObservation = 'terminal' | 'present' | 'absent' | 'unverified';
// Internal coordinator hook: hold the local operator's grant lock through the
// synchronous start of the POST, never through the device acknowledgement.
type DispatchGuard = (classes: readonly string[], start: () => void) => Promise<void>;
const idOk = (x: unknown): x is string =>
  typeof x === 'string' && /^[a-zA-Z0-9._-]{1,160}$/.test(x) && x !== '.' && x !== '..';
const validQueueRows = (value: unknown) =>
  Array.isArray(value) && value.every(row => Array.isArray(row) && idOk(row[1]));
// Node IDs are not paths. Exported ComfyUI subgraphs may use colon-delimited identifiers.
const nodeOk = (x: unknown): x is string =>
  typeof x === 'string' &&
  /^[a-zA-Z0-9._:-]{1,240}$/.test(x) &&
  !['.', '..', '__proto__', 'prototype', 'constructor'].includes(x);
const eventNodeId = (value: unknown): string | undefined => {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return nodeOk(id) ? id : undefined;
};
const classOk = (x: unknown): x is string =>
  typeof x === 'string' &&
  x.trim().length > 0 &&
  x.length <= 200 &&
  !/[\/\\\x00-\x1f\x7f]/.test(x) &&
  !['.', '..', '__proto__', 'prototype', 'constructor'].includes(x);
const requireScope = (v: unknown) => {
  if (typeof v !== 'string' || v.length === 0 || v.length > 256 || /[\x00-\x1f\x7f]/.test(v))
    throw Error('Invalid studio scope.');
};
function fingerprint(s: unknown): string {
  const sorted = (v: any, depth = 0): any => {
    if (depth > 60) throw Error('Workflow data is too deeply nested.');
    if (Array.isArray(v)) return v.map((x) => sorted(x, depth + 1));
    if (isObj(v))
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .map((k) => [k, sorted(v[k], depth + 1)]),
      );
    return v;
  };
  return createHash('sha256')
    .update(JSON.stringify(sorted(s)))
    .digest('hex');
}
function checkGraph(graph: Workflow) {
  if (
    !isObj(graph) ||
    Array.isArray(graph.nodes) ||
    !Object.keys(graph).length ||
    Object.keys(graph).length > 2500
  )
    throw Error('Expected a ComfyUI API-format workflow (not a canvas graph).');
  const serialized = JSON.stringify(graph);
  if (Buffer.byteLength(serialized) > 4 * 1024 * 1024) throw Error('Workflow exceeds 4 MiB.');
  for (const [id, n] of Object.entries(graph)) {
    if (
      !nodeOk(id) ||
      !isObj(n) ||
      typeof n.class_type !== 'string' ||
      !n.class_type ||
      n.class_type.length > 200 ||
      !isObj(n.inputs)
    )
      throw Error('Invalid API node: ' + safeError(id));
    for (const [k, v] of Object.entries(n.inputs)) {
      if (typeof v !== 'string') continue;
      if (/(?:^|_)(?:url|uri|endpoint|api_key|access_token)(?:$|_)/i.test(k) && v.trim())
        throw Error('Network/credential inputs are disabled for local workflows: ' + id + '.' + k);
      if (
        /(?:path|directory|filename|file_name|filename_prefix|^image$|^audio$|^video$|ckpt_name|model_name|lora_name)/i.test(
          k,
        ) &&
        (/^(?:[a-z][a-z0-9+.-]*:|[\/\\])/i.test(v) ||
          v.split(/[\\/]/).some((p) => p === '..') ||
          v.includes('\0'))
      )
        throw Error('Media and model inputs must be local relative names.');
    }
  }
}
export interface Connection {
  baseUrl: string;
  ws: 'disconnected' | 'connecting' | 'connected';
  connected: boolean;
  clientId: string;
  queueRemaining?: number;
  lastEventAt?: number;
  lastError?: string;
}
/** Internal, clone-free catalog rows. Callers may project, not mutate these views. */
export type CatalogJob = Readonly<Omit<Job, 'outputs' | 'params' | 'cachedNodes'>> & {
  readonly outputs: readonly Readonly<OutputRef>[];
  readonly params?: Readonly<Record<string, unknown>>;
  readonly cachedNodes: readonly string[];
};
export class JobEngine extends EventEmitter {
  private jobs = new Map<string, IndexedStoredJob>();
  private keys = new Map<string, string>();
  private prompts = new Map<string, string>();
  private reserving = 0;
  private revisions = new WeakMap<IndexedStoredJob, number>();
  private pendingHttp = new Set<string>();
  private submitFlights = new Map<string, { signature: string; promise: Promise<Job> }>();
  private cancelFlights = new Map<string, Promise<Job>>();
  private readonly shutdownAdmission = new AbortController();
  private previews = new Map<string, BytesMedia>();
  private previewWriters = new Map<string, Promise<void>>();
  private dirty = new Map<string, NodeJS.Timeout>();
  private saves = new Map<string, Promise<void>>();
  private terminalChecks = new Map<string, { hint: boolean; selection: AbortSignal; promise: Promise<void> }>();
  private outputRefreshes = new WeakMap<IndexedStoredJob, { selection: AbortSignal; stop: AbortController; readers: number; promise: Promise<void> }>();
  private checks = new Map<string, { promise: Promise<void>; signal: AbortSignal }>();
  private recoveryAbort = new AbortController();
  private reconnectRecoveryAbort = new AbortController();
  private recoveryUrgent: (() => void)[] = [];
  private recoveryArchive: (() => void)[] = [];
  private historyRunning = 0;
  private archiveRunning = 0;
  private archiveFlights = new WeakSet<IndexedStoredJob>();
  private archiveCheckedAt = new WeakMap<IndexedStoredJob, number>();
  private early = new Map<string, { at: number; messages: any[] }>();
  private graphBytes = 0;
  private readonly submissions = new Set<Promise<Job>>();
  private lastOfflineCheck = 0;
  private base: string;
  private socket?: WebSocket;
  private opening?: { promise: Promise<void>; abandon: AbortController; readers: number };
  private reconnect?: NodeJS.Timeout;
  private pulse?: NodeJS.Timeout;
  private tries = 0;
  private alive = true;
  private closed = false;
  private shutdown?: Promise<void>;
  private auto = false;
  private lastError?: string;
  private queueRemaining?: number;
  private queueDrainRevision = 0;
  private queueDrainReads = new WeakMap<IndexedStoredJob, { revision: number; signal: AbortSignal }>();
  private lastEventAt?: number;
  private nodeCache?: { base: string; at: number; names: readonly string[] };
  private nodeFlight?: Promise<readonly string[]>;
  private readonly maxPreview: number;
  private readonly httpMs: number;
  private readonly wsMs: number;
  private constructor(
    private store: Store,
    opts: EngineOptions,
  ) {
    super();
    this.setMaxListeners(0);
    this.base = loopbackBase(opts.baseUrl ?? 'http://127.0.0.1:8188');
    this.httpMs = Math.max(500, Math.min(60000, opts.requestTimeoutMs ?? 10000));
    this.wsMs = Math.max(300, Math.min(30000, opts.connectTimeoutMs ?? 3500));
    this.maxPreview = Math.max(1024, Math.min(8 * 1024 * 1024, opts.previewLimit ?? 4 * 1024 * 1024));
  }
  static async open(opts: EngineOptions): Promise<JobEngine> {
    const store = await Store.open(opts.dataDir, opts.projectId ?? 'default');
    const e = new JobEngine(store, opts);
    for (const { row: s, graphBytes } of await store.loadIndex()) {
      e.index(s);
      e.graphBytes += graphBytes;
      if (s.job.hasPreview) {
        s.job.hasPreview = await store.hasPreview(s.job.id, e.maxPreview);
      }
    }
    if ([...e.jobs.values()].some((s) => s.server === e.base && active(s))) {
      e.auto = true;
      e.schedule(0);
    }
    return e;
  }
  private index(s: IndexedStoredJob) {
    this.jobs.set(s.job.id, s);
    if (s.job.promptId) this.prompts.set(s.server + '|' + s.job.promptId, s.job.id);
    if (s.key) this.keys.set(this.k(s.job.scope, s.key), s.job.id);
  }
  private k(scope: string, key: string) {
    return JSON.stringify([scope, key]);
  }
  private byPrompt(pid: any) {
    return typeof pid === 'string'
      ? this.jobs.get(this.prompts.get(this.base + '|' + pid) ?? '')
      : undefined;
  }
  private identify(s: IndexedStoredJob, pid: string): boolean {
    const target = s.server + '|' + pid,
      other = this.prompts.get(target);
    if (other && other !== s.job.id) return false;
    if (s.job.promptId !== pid) {
      this.prompts.delete(s.server + '|' + s.job.promptId);
      s.job.promptId = pid;
      this.prompts.set(target, s.job.id);
    }
    return true;
  }
  private matchingMeta(s: IndexedStoredJob, meta: any) {
    return (
      (meta === undefined || isObj(meta) &&
        (!Object.hasOwn(meta, 'client_id') || meta.client_id === this.store.clientId) &&
        (!Object.hasOwn(meta, 'agy_comfyui_job_id') || meta.agy_comfyui_job_id === s.job.id))
    );
  }
  private provesSubmission(s: IndexedStoredJob, meta: unknown) {
    return isObj(meta) && meta.client_id === this.store.clientId && meta.agy_comfyui_job_id === s.job.id;
  }
  notificationPlans(scope: string, terminalOnly = false): { jobId: string; tag: string }[] {
    requireScope(scope);
    return [...this.jobs.values()]
      .filter((s) => s.job.scope === scope && (!terminalOnly || done(s.job.status)) && validNotificationTag(s.notificationTag))
      .map((s) => ({ jobId: s.job.id, tag: s.notificationTag! }));
  }
  /** Only committed local reservations; a miss is not permission to submit again. */
  findByKey(scope: string, key: string): Job | undefined {
    requireScope(scope);
    if (typeof key !== 'string' || !key.length || key.length > 160) throw Error('Invalid idempotency key.');
    const id = this.keys.get(this.k(scope, key));
    return id ? clone(this.owned(scope, id).job) : undefined;
  }
  private owned(scope: string, id: string) {
    requireScope(scope);
    const s = this.jobs.get(id);
    if (!s || s.job.scope !== scope) throw Error('Job not found in this studio.');
    return s;
  }
  private enforceOpen() {
    if (this.closed || this.shutdownAdmission.signal.aborted) throw Error('Job engine has closed.');
  }
  get(scope: string, id: string) {
    return clone(this.owned(scope, id).job);
  }
  status(scope: string, id: string) {
    return this.owned(scope, id).job.status;
  }
  async readCapturedText(scope: string, id: string) {
    const stored = this.owned(scope, id);
    const text = stored.textCaptureVersion === 1
      ? stored.localText ?? await this.store.readText(id) : undefined;
    return { status: stored.job.status, text: stored.localText ?? text };
  }
  hasJobs(scope: string) {
    requireScope(scope);
    for (const s of this.jobs.values()) if (s.job.scope === scope) return true;
    return false;
  }
  catalogJobs(scope: string, onlyId?: string): CatalogJob[] {
    requireScope(scope);
    if (onlyId) {
      const s = this.jobs.get(onlyId);
      return s?.job.scope === scope ? [s.job] : [];
    }
    const views: CatalogJob[] = [];
    for (const s of this.jobs.values()) if (s.job.scope === scope) views.push(s.job);
    return views;
  }
  effectiveParams(scope: string, id: string) {
    return clone(this.owned(scope, id).effectiveParams);
  }
  list(scope: string) {
    return this.catalogJobs(scope)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((j) => this.get(scope, j.id));
  }
  connection(): Connection {
    const connected = this.socket?.readyState === WebSocket.OPEN;
    return {
      baseUrl: this.base,
      ws:
        connected
          ? 'connected'
          : this.opening
            ? 'connecting'
            : 'disconnected',
      connected,
      clientId: this.store.clientId,
      queueRemaining: connected ? this.queueRemaining : undefined,
      lastEventAt: this.lastEventAt,
      lastError: this.lastError,
    };
  }
  private sendJob(s: IndexedStoredJob) {
    this.revisions.set(s, (this.revisions.get(s) ?? 0) + 1);
    s.job.updatedAt = Date.now();
    this.emit('job', clone(s.job));
  }
  private save(s: IndexedStoredJob) {
    const prev = this.saves.get(s.job.id) ?? Promise.resolve();
    const p = prev.catch(() => {}).then(() => this.store.save(s));
    this.saves.set(s.job.id, p);
    p.catch(() => {
      this.lastError = 'Local job state could not be saved; check the studio data directory.';
      this.emit('connection', this.connection());
    }).finally(() => {
      if (this.saves.get(s.job.id) === p) this.saves.delete(s.job.id);
    });
    return p;
  }
  private changed(s: IndexedStoredJob, immediate = false) {
    this.sendJob(s);
    if (this.closed) return;
    if (immediate) {
      clearTimeout(this.dirty.get(s.job.id));
      this.dirty.delete(s.job.id);
      return this.save(s);
    }
    if (!this.dirty.has(s.job.id)) {
      const t = setTimeout(() => {
        this.dirty.delete(s.job.id);
        void this.save(s).catch(() => {});
      }, 350);
      t.unref();
      this.dirty.set(s.job.id, t);
    }
  }
  private updatePreview(s: IndexedStoredJob, p: BytesMedia) {
    if (this.previews.size >= 16 && !this.previews.has(s.job.id))
      this.previews.delete(this.previews.keys().next().value!);
    this.previews.set(s.job.id, p);
    s.job.hasPreview = true;
    s.job.previewRevision = (s.job.previewRevision ?? 0) + 1;
    this.changed(s);
    if (this.previewWriters.has(s.job.id)) return;
    const id = s.job.id;
    const persist = async () => {
      let previous: BytesMedia | undefined;
      do {
        previous = this.previews.get(id);
        if (!previous) break;
        await this.store.savePreview(id, previous.bytes);
        // No further WS frames are accepted after close; flush a newer cached preview
        // immediately so the restored bytes agree with the persisted preview revision.
        if (!this.closed && previous !== this.previews.get(id)) await delay(150);
      } while (previous !== this.previews.get(id));
    };
    const task = persist()
      .catch(() => {
        this.lastError = 'Preview persistence unavailable.';
      })
      .finally(() => this.previewWriters.delete(id));
    this.previewWriters.set(id, task);
  }
  private setTerminal(s: IndexedStoredJob, status: 'succeeded' | 'failed' | 'cancelled', message?: string) {
    if (done(s.job.status)) return;
    s.job.status = status;
    s.job.finishedAt = Date.now();
    s.job.error = message;
    delete s.job.cancelRequested;
    // Progress and node types are now durable metadata; the input lives on disk.
    delete s.graph;
    this.changed(s, true);
  }
  private mergeOutputs(s: IndexedStoredJob, refs: OutputRef[]) {
    const set = new Set(s.job.outputs.map((o) => o.id));
    for (const o of refs) {
      if (!set.has(o.id) && s.job.outputs.length < 256) {
        s.job.outputs.push(o);
        set.add(o.id);
      }
    }
  }
  private setNode(s: IndexedStoredJob, node: unknown, reportedClass?: unknown) {
    const id = eventNodeId(node);
    if (id === undefined) return;
    const j = s.job;
    if (j.nodeId !== id) {
      j.nodeId = id;
      j.nodeType = s.graph?.[id]?.class_type;
      delete j.step;
      delete j.totalSteps;
      delete j.nodePercent;
    }
    // An expanded subgraph node need not appear in the submitted graph.
    if (!j.nodeType && classOk(reportedClass)) j.nodeType = reportedClass;
  }
  private schedule(ms?: number) {
    if (!this.auto || this.closed || this.reconnect || this.socket?.readyState === WebSocket.OPEN) return;
    this.reconnect = setTimeout(
      () => {
        this.reconnect = undefined;
        if (!this.closed) {
          void this.ensureWs().catch(() => {});
        }
      },
      ms ?? Math.min(12000, 250 * 2 ** Math.min(6, this.tries++)) + Math.floor(Math.random() * 100),
    );
    this.reconnect.unref();
  }
  private resetReconnectRecovery() {
    this.reconnectRecoveryAbort.abort();
    this.reconnectRecoveryAbort = new AbortController();
  }
  private ensureWs(caller?: AbortSignal): Promise<void> {
    this.enforceOpen();
    caller?.throwIfAborted();
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve();
    let flight = this.opening;
    if (!flight || flight.abandon.signal.aborted) {
      if (this.reconnect) {
        clearTimeout(this.reconnect);
        this.reconnect = undefined;
      }
      const base = this.base;
      const abandon = new AbortController();
      const stop = AbortSignal.any([this.recoveryAbort.signal, this.shutdownAdmission.signal, abandon.signal]);
      const promise = this.verifiedWs(base, stop, (sock, welcome) => this.attachWs(sock, welcome));
      const current = flight = this.opening = { promise, abandon, readers: 0 };
      promise.then(() => {
        if (this.opening === current) this.opening = undefined;
      }, (e) => {
        if (this.opening === current) this.opening = undefined;
        if (stop.aborted) return;
        this.lastError = safeError(e instanceof Error ? e.message : String(e));
        this.emit('connection', this.connection());
        this.schedule();
        if (this.tries >= 2 && Date.now() - this.lastOfflineCheck >= 3000) {
          this.lastOfflineCheck = Date.now();
          void this.recover({ offline: true }).catch(() => {});
        }
      }).catch(() => {});
    }
    // A startup recovery or previously verified route owns reconnects even
    // when no individual RPC is waiting. An idle studio doesn't: if all
    // first-connect readers leave before the welcome, close that handshake.
    if (!caller) return flight.promise;
    const current = flight;
    current.readers++;
    return waitForCaller(current.promise, caller).finally(() => {
      if (--current.readers === 0 && !this.auto && this.opening === current) {
        this.opening = undefined;
        current.abandon.abort();
        this.emit('connection', this.connection());
      }
    });
  }
  private createWs(base: string) {
    const u = new URL('/ws', base);
    u.protocol = 'ws:';
    u.searchParams.set('clientId', this.store.clientId);
    return new WebSocket(u, {
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: Math.max(2 * 1024 * 1024, this.maxPreview + 65544),
      handshakeTimeout: this.wsMs,
    });
  }
  private verifiedWs(base: string, signal: AbortSignal, accept: (sock: WebSocket, welcome: RawData) => void) {
    signal.throwIfAborted();
    const sock = this.createWs(base);
    return new Promise<void>((resolve, reject) => {
      const clear = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        sock.off('error', error);
        sock.off('close', close);
        sock.off('message', welcome);
      };
      const fail = (cause: unknown) => {
        clear();
        // Terminating an in-progress handshake emits an asynchronous ws error.
        sock.on('error', () => {});
        sock.terminate();
        reject(cause);
      };
      const abort = () => fail(signal.reason);
      const error = (cause: Error) => fail(Error('WebSocket unavailable: ' + safeError(cause.message)));
      const close = () => fail(Error('Comfy WebSocket closed before confirming the client identifier.'));
      const welcome = (raw: RawData, binary: boolean) => {
        if (binary) return;
        const data = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
        if (data.length > 64 * 1024) return;
        let m: unknown;
        try { m = JSON.parse(data.toString('utf8')); } catch { return; }
        if (!isObj(m) || m.type !== 'status' || !isObj(m.data) || !Object.hasOwn(m.data, 'sid')) return;
        if (m.data.sid !== this.store.clientId) {
          fail(Error('ComfyUI returned a different WebSocket client identifier.'));
          return;
        }
        try {
          signal.throwIfAborted();
          clear();
          // Adopt synchronously: subsequent frames from this packet now
          // belong to the verified route and can reach the live handlers.
          accept(sock, raw);
          resolve();
        } catch (e) {
          fail(e);
        }
      };
      const timer = setTimeout(() => fail(Error('Comfy WebSocket did not confirm the client identifier.')), this.wsMs);
      timer.unref();
      signal.addEventListener('abort', abort, { once: true });
      sock.once('error', error);
      sock.once('close', close);
      sock.on('message', welcome);
    });
  }
  private attachWs(sock: WebSocket, welcome: RawData) {
    this.auto = true;
    this.socket = sock;
    this.lastError = undefined;
    this.tries = 0;
    this.alive = true;
    sock.on('pong', () => {
      if (this.socket === sock) this.alive = true;
    });
    sock.on('message', (data, isBinary) => {
      if (this.socket === sock && !this.closed) this.message(data, isBinary);
    });
    sock.on('error', (err) => {
      if (this.socket === sock) this.lastError = 'WebSocket unavailable: ' + safeError(err.message);
    });
    sock.once('close', () => {
      if (this.socket !== sock) return;
      this.socket = undefined;
      this.queueRemaining = undefined;
      clearInterval(this.pulse);
      this.pulse = undefined;
      if (!this.closed && !this.shutdownAdmission.signal.aborted) {
        this.emit('connection', this.connection());
        this.schedule();
      }
    });
    sock.send(JSON.stringify({ type: 'feature_flags', data: { supports_preview_metadata: true } }));
    this.pulse = setInterval(() => {
      if (!this.alive) return sock.terminate();
      this.alive = false;
      if (sock.readyState === WebSocket.OPEN) sock.ping();
    }, 25000);
    this.pulse.unref();
    // Do not join a pre-disconnect pass that captured an older job list; a
    // verified new WS can be the first chance to recover jobs submitted since.
    this.resetReconnectRecovery();
    this.message(welcome, false);
    void this.recover().catch(() => {});
  }
  private switchBase(target: string) {
    const old = this.socket;
    this.socket = undefined;
    this.opening = undefined;
    old?.terminate();
    clearInterval(this.pulse);
    this.pulse = undefined;
    clearTimeout(this.reconnect);
    this.reconnect = undefined;
    this.recoveryAbort.abort();
    this.recoveryAbort = new AbortController();
    this.resetReconnectRecovery();
    this.early.clear();
    this.base = target;
    this.nodeCache = undefined;
    this.nodeFlight = undefined;
    this.queueRemaining = undefined;
    this.lastEventAt = undefined;
    this.lastError = undefined;
  }
  /** The caller's durable settings are authoritative even when that device has gone offline. */
  restoreEndpoint(baseUrl: string) {
    const target = loopbackBase(baseUrl);
    if (target === this.base) return;
    this.switchBase(target);
    this.emit('connection', this.connection());
    if (!this.shutdownAdmission.signal.aborted) this.schedule(0);
  }
  async connect(baseUrl?: string, signal?: AbortSignal): Promise<Connection> {
    this.enforceOpen();
    signal?.throwIfAborted();
    const before = this.base;
    const selection = this.recoveryAbort.signal;
    const target = baseUrl ? loopbackBase(baseUrl) : before;
    const permitSwitch = () => {
      if (
        [...this.jobs.values()].some(
          (s) => s.server === this.base && active(s) && s.job.status !== 'unknown',
        )
      )
        throw Error('An unfinished job is bound to the current ComfyUI server.');
    };
    if (target !== before) permitSwitch();
    const stop = AbortSignal.any(signal
      ? [selection, this.shutdownAdmission.signal, signal] : [selection, this.shutdownAdmission.signal]);
    // Validate HTTP and WebSocket on the proposed device before replacing the current WS.
    // A generic JSON page is not device evidence, even if /ws is present.
    await this.systemInfoAt(target, stop);
    const verify = () => {
      this.enforceOpen();
      if (selection.aborted || before !== this.base) throw Error('ComfyUI connection changed during verification.');
      stop.throwIfAborted();
    };
    verify();
    if (target !== before) {
      permitSwitch();
      await this.verifiedWs(target, stop, (sock, welcome) => {
        verify();
        permitSwitch();
        this.switchBase(target);
        this.attachWs(sock, welcome);
      });
      return this.connection();
    }
    const alreadyConnected = this.socket?.readyState === WebSocket.OPEN;
    // Reconnect/recovery can be shared. Leaving this call only drops its
    // own interest in a first handshake; active recovery is never canceled.
    await this.ensureWs(stop);
    if (alreadyConnected) await waitForCaller(this.recover(), stop);
    verify();
    return this.connection();
  }
  async detect(ports?: number[], signal?: AbortSignal): Promise<Connection> {
    // Shared Desktop discovery, but never inherit a shared remote endpoint or use the lock as proof of service.
    // Keep four slots for common ports. Explicit port selection remains an exclusive allow-list.
    ports ??= [...new Set([...readPortLocks().map(x => x.port).filter(p => ![8188,8000,8189,8190].includes(p))])].slice(0,4).concat([8188,8000,8189,8190]);
    this.enforceOpen();
    const stop = signal ? AbortSignal.any([signal, this.shutdownAdmission.signal]) : this.shutdownAdmission.signal;
    stop.throwIfAborted();
    if (
      !Array.isArray(ports) ||
      !ports.length ||
      ports.length > 8 ||
      ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)
    )
      throw Error('Specify up to 8 local TCP ports.');
    for (const p of new Set(ports)) {
      const b = 'http://127.0.0.1:' + p;
      try {
        const x = await json(b, '/system_stats', { signal: stop }, Math.min(1200, this.httpMs), 1024 * 1024);
        stop.throwIfAborted();
        if (hasComfySystemStats(x)) return await this.connect(b, stop);
      } catch {
        stop.throwIfAborted();
      }
    }
    throw Error('No local ComfyUI HTTP + WebSocket service found on the selected ports.');
  }
  async systemInfo(signal?: AbortSignal) {
    this.enforceOpen();
    const endpoint = this.recoveryAbort.signal;
    return this.systemInfoAt(this.base, signal ? AbortSignal.any([signal, endpoint]) : endpoint);
  }
  private async systemInfoAt(target: string, signal?: AbortSignal) {
    const x = await json(target, '/system_stats', { signal }, this.httpMs, 1024 * 1024);
    return projectComfySystemStats(x);
  }
  async listNodes(className: string, signal?: AbortSignal): Promise<Record<string, any>> {
    this.enforceOpen();
    signal?.throwIfAborted();
    if (!classOk(className)) throw Error('Invalid node class name.');
    const selection = this.recoveryAbort.signal;
    return await json(
      this.base,
      '/object_info/' + encodeURIComponent(className),
      { signal: signal ? AbortSignal.any([signal, selection]) : selection },
      this.httpMs,
      4 * 1024 * 1024,
    );
  }
  async listNodeNames(signal?: AbortSignal): Promise<readonly string[]> {
    this.enforceOpen();
    signal?.throwIfAborted();
    if (this.nodeCache?.base === this.base && Date.now() - this.nodeCache.at < 120000)
      return this.nodeCache.names;
    if (!this.nodeFlight) {
      const b = this.base;
      const endpoint = this.recoveryAbort.signal;
      const p = json(b, '/object_info', { signal: endpoint }, Math.max(this.httpMs, 20000), 40 * 1024 * 1024).then((x) => {
        endpoint.throwIfAborted();
        if (!isObj(x)) throw Error('Invalid node catalog.');
        // The name page never uses node definitions. Project once before
        // caching/coalescing so several studios need not hold entire schemas.
        const names = Object.freeze(Object.keys(x).sort());
        this.nodeCache = { base: b, at: Date.now(), names };
        return names;
      });
      this.nodeFlight = p;
      p.finally(() => {
        if (this.nodeFlight === p) this.nodeFlight = undefined;
      }).catch(() => {});
    }
    // A caller that drops its read must release the endpoint gate even if a
    // different caller still needs the coalesced catalog.
    const names = await waitForCaller(this.nodeFlight, signal);
    signal?.throwIfAborted();
    return names;
  }
  async listModels(folder?: string, signal?: AbortSignal): Promise<string[]> {
    if (folder !== undefined && !safePart(folder)) throw Error('Invalid model folder.');
    const v = await json(
      this.base,
      folder === undefined ? '/models' : '/models/' + encodeURIComponent(folder),
      { signal },
      this.httpMs,
      4 * 1024 * 1024,
    );
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw Error('Invalid model list.');
    // Transport already bounds the raw catalog to 4 MiB. Preserve its exact
    // length here; the service emits only a bounded page.
    return v;
  }
  async uploadMedia(input: { filename: string; bytes: Uint8Array; mime?: string; kind?: string }, signal?: AbortSignal) {
    this.enforceOpen();
    signal?.throwIfAborted();
    if (
      !safePart(input.filename) ||
      !(input.bytes instanceof Uint8Array) ||
      input.bytes.length < 1 ||
      input.bytes.length > 64 * 1024 * 1024
    )
      throw Error('Invalid upload filename or size (limit 64 MiB).');
    const mime = mediaMime(input.filename);
    if (mime === 'application/octet-stream' || (input.mime && input.mime !== mime))
      throw Error('Unsupported or mismatched upload format.');
    const b = Buffer.from(input.bytes);
    if (!plausibleMedia(b, mime))
      throw Error('Media header does not match its supported container/extension.');
    const subfolder = 'agy-comfyui/' + this.store.clientId;
    const form = new FormData();
    form.append('image', new Blob([new Uint8Array(b)], { type: mime }), input.filename);
    form.append('subfolder', subfolder);
    form.append('type', 'input');
    form.append('overwrite', 'false');
    // A caller may stop before dispatch, but stopping after the POST cannot undo it.
    // Keep observing the device acknowledgement so the coordinator can record it.
    signal?.throwIfAborted();
    const result = await json(
      this.base,
      '/upload/image',
      { method: 'POST', body: form },
      Math.max(this.httpMs, 30000),
      1024 * 1024,
      isCompleteCreationReply,
    );
    if (
      !isObj(result) ||
      !safePart(result.name) ||
      mediaMime(result.name) !== mime ||
      result.subfolder !== subfolder ||
      result.type !== 'input'
    )
      throw Error('Invalid upload response from ComfyUI.');
    return {
      name: result.name,
      subfolder,
      type: 'input' as const,
      relativePath: subfolder + '/' + result.name,
    };
  }
  async run(input: RunInput, signal?: AbortSignal, guard?: DispatchGuard): Promise<Job> {
    this.enforceOpen();
    signal?.throwIfAborted();
    requireScope(input.scope);
    if (
      input.idempotencyKey !== undefined &&
      (typeof input.idempotencyKey !== 'string' ||
        !input.idempotencyKey.length ||
        input.idempotencyKey.length > 160)
    )
      throw Error('Invalid idempotency key.');
    if (input.notificationTag !== undefined && !validNotificationTag(input.notificationTag))
      throw Error('Invalid host notification tag.');
    if (
      (input.label !== undefined && (typeof input.label !== 'string' || input.label.length > 200)) ||
      (input.workflowId !== undefined &&
        (typeof input.workflowId !== 'string' || input.workflowId.length > 300))
    )
      throw Error('Invalid workflow ID/label.');
    if (
      input.params !== undefined &&
      (!isObj(input.params) || Buffer.byteLength(JSON.stringify(input.params)) > 65536)
    )
      throw Error('Invalid or oversized workflow parameters.');
    if (
      input.effectiveParams !== undefined &&
      (!isObj(input.effectiveParams) || Buffer.byteLength(JSON.stringify(input.effectiveParams)) > 65536)
    )
      throw Error('Invalid or oversized effective workflow parameters.');
    checkGraph(input.workflow);
    // Keep historical ordinary-run signatures readable; retries also bind the
    // precise failed/cancelled parent, not just its often identical parameters.
    const identity = [input.workflow, input.workflowId ?? null, input.params ?? {}];
    if (input.retryOfJobId !== undefined) {
      const parent = this.owned(input.scope, input.retryOfJobId);
      if (!['failed', 'cancelled'].includes(parent.job.status) || parent.server !== this.base)
        throw Error('Cannot retry a job outside its original device or terminal state.');
      identity.push(input.retryOfJobId);
    }
    const sig = fingerprint(identity);
    const key = input.idempotencyKey && this.k(input.scope, input.idempotencyKey);
    if (key) {
      const flight = this.submitFlights.get(key);
      if (flight) {
        if (flight.signature !== sig) throw Error('Idempotency key conflict.');
        return clone(await waitForCaller(flight.promise, signal));
      }
      const mapped = this.keys.get(key);
      if (mapped) {
        const old = this.owned(input.scope, mapped);
        if (old.signature !== sig) throw Error('Idempotency key was already used with different inputs.');
        return clone(old.job);
      }
    }
    const p = this.submit(clone(input), sig, signal, guard);
    this.submissions.add(p);
    if (key) this.submitFlights.set(key, { signature: sig, promise: p });
    try {
      return await p;
    } finally {
      this.submissions.delete(p);
      if (key) this.submitFlights.delete(key);
    }
  }
  private async submit(input: RunInput, sig: string, signal?: AbortSignal, guard?: DispatchGuard): Promise<Job> {
    const target = this.base;
    const admission = AbortSignal.any(signal
      ? [this.shutdownAdmission.signal, this.recoveryAbort.signal, signal]
      : [this.shutdownAdmission.signal, this.recoveryAbort.signal]);
    // Installed node catalogs may be tens of MiB. Check only the distinct classes in this
    // specific submission, including retries, with bounded fan-out and no whole-catalog clone.
    const classes = [...new Set(Object.values(input.workflow).map((n) => n.class_type))];
    const needsGrant = new Set<string>();
    for (let i = 0; i < classes.length; i += 4) {
      await Promise.all(
        classes.slice(i, i + 4).map(async (name) => {
          const part = await this.listNodes(name, admission);
          const def = isObj(part) && Object.hasOwn(part, name) ? part[name] : undefined;
          if (!isObj(def)) throw Error('Missing local ComfyUI node: ' + safeError(name));
          const { cloud, custom } = nodeTrustMetadata(def, name);
          if (cloud)
            throw Error('Cloud/API nodes are not enabled in this local-only studio: ' + safeError(name));
          if (!LOCAL_NODE_CLASSES.has(name) || custom) needsGrant.add(name);
        }),
      );
    }
    admission.throwIfAborted();
    if (this.base !== target) throw Error('ComfyUI endpoint changed; nothing was submitted.');
    await this.ensureWs(admission);
    this.enforceOpen();
    admission.throwIfAborted();
    if (this.base !== target) throw Error('ComfyUI endpoint changed; nothing was submitted.');
    if (
      this.jobs.size + this.reserving >= 1000 ||
      [...this.jobs.values()].filter((s) => active(s) && s.job.status !== 'unknown').length +
        this.reserving >=
        64
    )
      throw Error('Studio job quota reached (1,000 stored or 64 active).');
    const graphSize = Buffer.byteLength(JSON.stringify(input.workflow));
    if (this.graphBytes + graphSize > 192 * 1024 * 1024)
      throw Error('Studio workflow storage quota reached.');
    const id = randomUUID();
    const body = postJson({
      client_id: this.store.clientId,
      prompt_id: id,
      prompt: wirePromptSeeds(input.workflow),
      extra_data: { agy_comfyui_job_id: id },
    });
    this.graphBytes += graphSize;
    const s: StoredJob = {
      job: {
        id,
        scope: input.scope,
        promptId: id,
        label: input.label ?? input.workflowId ?? 'ComfyUI workflow',
        workflowId: input.workflowId,
        retryOfJobId: input.retryOfJobId,
        params: input.params,
        status: 'submitting',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        hasPreview: false,
        cachedNodes: [],
        outputs: [],
      },
      graph: input.workflow,
      key: input.idempotencyKey,
      signature: sig,
      server: this.base,
      requestSent: true,
      textCaptureVersion: 1,
      effectiveParams: input.effectiveParams,
      notificationTag: input.notificationTag,
    };
    // A creating record is not an accepted job: never expose an ID/grant until reservation succeeds.
    this.reserving++;
    try {
      await this.store.initial(s);
    } catch {
      this.graphBytes -= graphSize;
      throw Error('Failed to durably reserve the job; nothing was submitted.');
    } finally {
      this.reserving--;
    }
    this.index(s);
    this.pendingHttp.add(id);
    let drainAtDispatch: number | undefined;
    try {
      // Reserve the request identity before POST. A crash or timeout never
      // replays it. Recheck admission after waiting for the operator lock.
      let post: Promise<unknown> | undefined;
      let stopped = 'Request stopped before dispatch; no workflow was submitted.';
      const startPost = () => {
        if (post || this.closed || admission.aborted || this.base !== target) return;
        this.sendJob(s);
        drainAtDispatch = this.queueDrainRevision;
        // Do not tie an already-dispatched POST to cancellation of its caller.
        post = json(s.server, '/prompt', body, this.httpMs, 1024 * 1024, isCompleteCreationReply);
        // The policy lock may be releasing while the device replies.
        void post.catch(() => {});
      };
      if (!this.closed && !admission.aborted && this.base === target) {
        if (guard && needsGrant.size) {
          try {
            await guard([...needsGrant].sort(), startPost);
          } catch {
            stopped = '自定义节点的本机信任已撤销或无法确认；没有提交任务。';
          }
        } else startPost();
      }
      if (!post) {
        s.requestSent = false;
        delete s.notificationTag;
        this.setTerminal(s, 'failed', stopped);
        await this.save(s).catch(() => {});
        return clone(s.job);
      }
      try {
        const result = await post;
        if (!isPromptAcknowledgment(result))
          throw Error('Missing valid prompt ID in acknowledgment.');
        if (!this.identify(s, result.prompt_id)) throw Error('ComfyUI returned a duplicate prompt ID.');
        s.acknowledged = true;
        if (s.job.status === 'submitting') s.job.status = 'queued';
        this.replay(result.prompt_id);
      } catch (e) {
        if (
          isObj(e) &&
          e instanceof HttpError &&
          [400, 401, 403, 404, 405, 413, 415, 422].includes(e.httpStatus)
        )
          this.setTerminal(s, 'failed', safeError(e.message));
        else if (s.job.status === 'submitting') {
          s.job.status = 'unknown';
          s.job.error =
            'Submission acknowledgment unavailable; do not resubmit automatically. Reconnect to reconcile this job.';
        }
      }
      // The initial reservation already survived disk before the POST. If a
      // later status write fails, still return the same identity and observed
      // outcome; a restart reconciles the reservation through queue/history.
      // save() exposes the storage warning through connection diagnostics.
      const persisted = done(s.job.status) ? this.save(s) : (this.changed(s, true) ?? this.save(s));
      await persisted.catch(() => {});
      return clone(s.job);
    } finally {
      this.pendingHttp.delete(id);
      if (s.job.status === 'unknown' && !this.closed) void this.recover({ target: s }).catch(() => {});
      else if (drainAtDispatch !== undefined && drainAtDispatch !== this.queueDrainRevision && this.queueRemaining === 0)
        this.readDrainedJob(s);
    }
  }
  private replay(pid: string) {
    const saved = this.early.get(pid);
    if (saved) {
      this.early.delete(pid);
      for (const m of saved.messages) this.event(m.type, m.data);
    }
  }
  private rememberEarly(m: { type: string; data: Record<string, any> }) {
    const now = Date.now(),
      pid = m.data.prompt_id;
    // Bound both the number of candidate prompts and their messages. Drop intermediate
    // sampler updates first; never let routine progress displace the only terminal frame.
    const rank = (e: { type: string; data: Record<string, any> }) =>
      ['execution_success', 'execution_error', 'execution_interrupted'].includes(e.type) ||
      (e.type === 'executing' && e.data.node === null)
        ? 3
        : e.type === 'executed'
          ? 2
          : ['progress', 'progress_state', 'executing', 'execution_start', 'execution_cached'].includes(e.type)
            ? 1
            : 0;
    const priority = rank(m);
    if (!priority) return;
    for (const [k, v] of this.early) if (now - v.at > 20000) this.early.delete(k);
    let slot = this.early.get(pid);
    if (!slot) {
      if (this.early.size >= 24) this.early.delete(this.early.keys().next().value!);
      slot = { at: now, messages: [] };
    }
    if (m.type === 'progress' || m.type === 'progress_state') {
      const old = slot.messages.findIndex((x) => x.type === m.type && x.data.node === m.data.node);
      if (old >= 0) slot.messages.splice(old, 1);
    }
    if (slot.messages.length >= 16) {
      const lowest = Math.min(...slot.messages.map(rank));
      if (lowest > priority) return;
      const old = slot.messages.findIndex((x) => rank(x) === lowest);
      slot.messages.splice(old, 1);
    }
    slot.at = now;
    slot.messages.push(m);
    this.early.set(pid, slot);
  }
  private message(data: RawData, binary: boolean) {
    this.lastEventAt = Date.now();
    const b = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    if (binary) {
      const p = parsePreview(b, this.maxPreview);
      // Old type-1 previews have NO prompt ID and can be broadcast by other clients.
      // Never disclose them across studios, even when only one of our own jobs is active.
      if (!p?.promptId) return;
      const s = this.byPrompt(p.promptId);
      if (s && active(s)) this.updatePreview(s, p.media);
      return;
    }
    if (b.length > 2 * 1024 * 1024) return;
    let m: any;
    try {
      m = JSON.parse(b.toString('utf8'));
    } catch {
      return;
    }
    if (!isObj(m) || typeof m.type !== 'string' || !isObj(m.data)) return;
    if (m.type === 'status') {
      if (Object.hasOwn(m.data, 'sid') && m.data.sid !== this.store.clientId) {
        this.lastError = 'ComfyUI returned a different WebSocket client identifier.';
        this.socket?.terminate();
        return;
      }
      const q = m.data.status?.exec_info?.queue_remaining ?? m.data.exec_info?.queue_remaining;
      if (Number.isSafeInteger(q) && q >= 0) {
        const drained = q === 0 && (this.queueRemaining ?? 0) > 0;
        this.queueRemaining = q;
        if (drained) {
          this.queueDrainRevision++;
          for (const s of this.jobs.values()) this.readDrainedJob(s);
        }
      }
      this.emit('connection', this.connection());
      return;
    }
    if (!idOk(m.data.prompt_id)) return;
    if (!this.byPrompt(m.data.prompt_id) && this.pendingHttp.size) {
      // Older servers may assign a different prompt ID and execute before HTTP acknowledgment.
      // Buffer bounded structured events only; never expose an event until its owner is known.
      if (b.length <= 32 * 1024) this.rememberEarly({ type: m.type, data: m.data });
      return;
    }
    this.event(m.type, m.data);
  }
  private event(type: string, d: Record<string, any>) {
    const s = this.byPrompt(d.prompt_id);
    if (!s || done(s.job.status)) return;
    const j = s.job;
    const running = () => {
      j.status = 'running';
      j.startedAt ??= Date.now();
      delete j.error;
    };
    switch (type) {
      case 'execution_start':
        running();
        break;
      case 'execution_cached':
        running();
        if (Array.isArray(d.nodes))
          j.cachedNodes = [...new Set([...j.cachedNodes, ...d.nodes.filter(nodeOk)])].slice(0, 2500);
        break;
      case 'executing':
        if (d.node === null) {
          this.checkTerminal(s, false);
          return;
        }
        if (eventNodeId(d.node) === undefined) return;
        running();
        this.setNode(s, d.node);
        break;
      case 'progress':
        if (
          eventNodeId(d.node) === undefined ||
          !Number.isFinite(d.value) ||
          !Number.isFinite(d.max) ||
          d.value < 0 ||
          d.max <= 0 ||
          d.value > d.max
        )
          return;
        running();
        this.setNode(s, d.node);
        j.step = d.value;
        j.totalSteps = d.max;
        j.nodePercent = Math.round((d.value / d.max) * 100);
        break;
      case 'progress_state': {
        // Official ComfyUI publishes a map of non-pending nodes (including
        // finished ones), not a percentage of the submitted graph.
        if (!isObj(d.nodes)) return;
        let chosen: { id: string; value: number; max: number } | undefined;
        let count = 0, qualifying = 0;
        for (const id in d.nodes) {
          if (!Object.hasOwn(d.nodes, id)) continue;
          if (++count > 2500) return;
          const row = d.nodes[id];
          if (!nodeOk(id) || !isObj(row) || row.state !== 'running' ||
              (row.prompt_id !== undefined && row.prompt_id !== d.prompt_id) ||
              (row.node_id !== undefined && eventNodeId(row.node_id) !== id) ||
              !Number.isFinite(row.value) || !Number.isFinite(row.max) ||
              row.value < 0 || row.max <= 0 || row.value > row.max) continue;
          qualifying++;
          if (!chosen || id === j.nodeId) chosen = { id, value: row.value, max: row.max };
        }
        // Parallel nodes cannot identify one current step unless the
        // previously attributed active node is explicitly present.
        if (!chosen || (qualifying > 1 && chosen.id !== j.nodeId)) return;
        if (j.status === 'running' && j.nodeId === chosen.id &&
            j.step === chosen.value && j.totalSteps === chosen.max) return;
        running();
        this.setNode(s, chosen.id);
        j.step = chosen.value;
        j.totalSteps = chosen.max;
        j.nodePercent = Math.round((chosen.value / chosen.max) * 100);
        break;
      }
      case 'executed': {
        const nodeId = eventNodeId(d.node);
        if (nodeId === undefined || !isObj(d.output)) return;
        running();
        this.setNode(s, nodeId);
        this.mergeOutputs(s, outputs(nodeId, d.output));
        if (s.textCaptureVersion === 1)
          s.localText = addScopedTextOutput(s.localText, nodeId, d.output);
        break;
      }
      case 'execution_success':
        this.checkTerminal(s, true);
        return;
      case 'execution_interrupted':
        s.pendingTerminalOutputs = true;
        this.setTerminal(s, 'cancelled', 'Execution interrupted.');
        return;
      case 'execution_error':
        s.pendingTerminalOutputs = true;
        this.setNode(s, d.node_id, d.node_type);
        this.setTerminal(
          s,
          'failed',
          safeError(d.exception_type ?? 'Execution error') +
            ': ' +
            safeError(d.exception_message ?? 'Check ComfyUI for details.'),
        );
        return;
      default:
        return;
    }
    this.changed(s);
  }
  private readDrainedJob(s: IndexedStoredJob) {
    const signal = this.reconnectRecoveryAbort.signal;
    const eligible = () => !this.closed && !signal.aborted && s.server === this.base &&
      s.acknowledged && !this.pendingHttp.has(s.job.id) &&
      (s.job.status === 'queued' || s.job.status === 'running') &&
      !this.terminalChecks.has(s.job.id);
    if (!eligible() || this.queueDrainReads.get(s)?.signal === signal) return;
    // The verified socket's busy→idle change is only a prompt to check.
    // Do not infer completion from a global count, nor query history at idle.
    const observation = { revision: this.queueDrainRevision, signal };
    this.queueDrainReads.set(s, observation);
    const currentDrain = () => eligible() && this.queueRemaining === 0 &&
      this.queueDrainRevision === observation.revision;
    const read = () => this.recoveryHistory(false, () => currentDrain()
      ? this.history(s, false, this.httpMs, signal, true)
      : Promise.resolve('unverified' as const), signal);
    const observe = async () => {
      const first = await read();
      // A quiet device/proxy can publish history just after the idle status.
      // Only an exact empty response gets one more chance. Never hold a
      // recovery slot during the grace period, and don't trust missing rows.
      if (first !== 'absent' || !currentDrain()) return;
      await pause(QUEUE_DRAIN_RETRY_MS, undefined, { signal });
      if (currentDrain()) await read();
    };
    void observe().catch(() => {}).finally(() => {
      if (this.queueDrainReads.get(s) !== observation) return;
      this.queueDrainReads.delete(s);
      // Coalesce bursts to the most recent actual transition, not a retry loop.
      if (eligible() && this.queueRemaining === 0 && this.queueDrainRevision !== observation.revision)
        this.readDrainedJob(s);
    });
  }
  private async history(s: IndexedStoredJob, enrich = false, timeoutMs = this.httpMs, signal?: AbortSignal,
    requireOwnership = false): Promise<HistoryObservation> {
    if (!s.job.promptId || (done(s.job.status) && !enrich) || s.server !== this.base)
      return done(s.job.status) ? 'terminal' : 'unverified';
    const pid = s.job.promptId;
    const result = await queueJson(
      s.server,
      '/history/' + encodeURIComponent(pid),
      { signal },
      timeoutMs,
      12 * 1024 * 1024,
    );
    if (signal?.aborted || this.base !== s.server || s.job.promptId !== pid)
      return done(s.job.status) ? 'terminal' : 'unverified';
    if (!isObj(result)) return 'unverified';
    // A sole exact HTTP query cannot establish absence if the proxy returned
    // some other record, an array, or a present but nonterminal/mismatched row.
    if (!Object.hasOwn(result, pid)) return Object.keys(result).length ? 'unverified' : 'absent';
    const entry = result[pid];
    if (requireOwnership && !this.ownsOutputHistory(s, pid, entry)) return 'unverified';
    // An explicit output refresh can run after a terminal save or restart,
    // when partial WS text is no longer in memory. Preserve those earlier
    // observations if the newly materialized history omits a text node.
    const previousText = enrich && s.textCaptureVersion === 1 &&
      isObj(entry?.outputs) && this.ownsOutputHistory(s, pid, entry)
      ? s.localText ?? await this.store.readText(s.job.id) : undefined;
    if (signal?.aborted) return done(s.job.status) ? 'terminal' : 'unverified';
    return this.applyHistory(
      s,
      pid,
      entry,
      enrich,
      previousText,
    ) ? 'terminal' : 'present';
  }
  private ownsOutputHistory(s: IndexedStoredJob, pid: string, h: unknown): boolean {
    if (!isObj(h) || !Array.isArray(h.prompt)) return false;
    return h.prompt[1] === pid && this.provesSubmission(s, h.prompt[3]);
  }
  private applyHistory(
    s: IndexedStoredJob, pid: string, h: unknown, enrich = false, previousText?: ScopedTextArchive,
  ): boolean {
    if (
      this.closed ||
      this.base !== s.server ||
      s.job.promptId !== pid ||
      !isObj(h) ||
      (done(s.job.status) && !enrich)
    )
      return done(s.job.status);
    // Reject history explicitly assigned to another client, even if a stale prompt ID happens to match.
    if (
      Object.hasOwn(h, 'prompt') &&
      (!Array.isArray(h.prompt) || h.prompt[1] !== pid || !this.matchingMeta(s, h.prompt[3]))
    )
      return false;
    const evidence = terminalEvidence(h.status, pid);
    if (!evidence) return false;
    const historyStatus = evidence.outcome === 'completed' ? 'succeeded' :
      evidence.outcome === 'canceled' ? 'cancelled' : evidence.outcome;
    // A legacy status can still resolve the local job, but output attribution
    // needs the exact submitted request and client, even on successful jobs.
    // An unmarked empty map must not permanently suppress later verified media.
    const owned = this.ownsOutputHistory(s, pid, h);
    // The client-minted ID in an unacknowledged reservation is not an
    // acceptance receipt. Legacy unmarked history remains usable only
    // after the original submission identity has been established.
    if (!s.acknowledged && !owned) return false;
    if (done(s.job.status) && enrich && (historyStatus !== s.job.status || !owned)) return false;
    if (owned && historyStatus) s.acknowledged = true;
    const count = s.job.outputs.length;
    const observedOutputs = owned && isObj(h.outputs) ? Object.entries(h.outputs) : undefined;
    const missingKnownMedia = new Set(s.job.outputs.map(o => o.id));
    for (const [n, v] of observedOutputs ?? []) {
      if (!nodeOk(n)) continue;
      const refs = outputs(n, v);
      if (missingKnownMedia.size) for (const ref of refs) missingKnownMedia.delete(ref.id);
      this.mergeOutputs(s, refs);
    }
    const verifiedOutputMap = !!observedOutputs &&
      observedOutputs.every(([n, v]) => nodeOk(n) && isObj(v) && coherentMediaFields(v)) &&
      // Previously attributed WS media cannot be erased by a shorter
      // snapshot which claims success but omits those known outputs.
      missingKnownMedia.size === 0;
    if (done(s.job.status)) {
      if (enrich) {
        const changed = s.job.outputs.length > count;
        const verified = verifiedOutputMap && !s.historyComplete;
        if (verified) {
          s.historyComplete = true;
          delete s.pendingTerminalOutputs;
          const priorText = s.localText ?? previousText;
          if (s.textCaptureVersion === 1 && priorText?.evidence !== 'authoritative_terminal_history') {
            s.localText = completeScopedTextOutputs(priorText, h.outputs);
          }
        }
        if (changed) {
          if (s.job.status === 'succeeded' && s.job.outputs.length) delete s.job.error;
          this.changed(s, true);
        } else if (verified) {
          // Captured text has its own revision and is intentionally not
          // broadcast on job/notice events.
          void this.save(s).catch(() => {});
        }
      }
      return true;
    }
    if (s.textCaptureVersion === 1 && observedOutputs) {
      if (verifiedOutputMap) s.localText = completeScopedTextOutputs(s.localText, h.outputs);
      else for (const [n, v] of observedOutputs) s.localText = addScopedTextOutput(s.localText, n, v);
    }
    if (historyStatus === 'failed' || historyStatus === 'cancelled') {
      if (verifiedOutputMap) s.historyComplete = true;
      else s.pendingTerminalOutputs = true;
    }
    if (historyStatus === 'cancelled') this.setTerminal(s, 'cancelled', 'Execution interrupted.');
    else if (historyStatus === 'failed') {
      this.setNode(s, evidence.error?.node_id, evidence.error?.node_type);
      this.setTerminal(
        s,
        'failed',
        safeError(evidence.error?.exception_message ?? 'ComfyUI reported an execution error.'),
      );
    } else if (historyStatus === 'succeeded') {
      if (verifiedOutputMap) s.historyComplete = true;
      this.setTerminal(s, 'succeeded');
    } else return false;
    return true;
  }
  private checkTerminal(s: IndexedStoredJob, hint: boolean) {
    if (done(s.job.status) || this.closed) return;
    const selection = this.recoveryAbort.signal;
    const current = () => !selection.aborted && !this.closed && s.server === this.base && !done(s.job.status);
    const prior = this.terminalChecks.get(s.job.id);
    if (prior?.selection === selection) {
      if (hint) prior.hint = true;
      return;
    }
    const rec = { hint, selection, promise: Promise.resolve() };
    this.terminalChecks.set(s.job.id, rec);
    rec.promise = (async () => {
      // execution_success is often sent just BEFORE /history is committed.
      const deadline = Date.now() + 1500;
      for (const ms of [0, 70, 180, 420, 650]) {
        if (ms) await pause(Math.min(ms, Math.max(0, deadline - Date.now())), undefined, { signal: selection }).catch(() => {});
        if (!current()) return;
        const remain = deadline - Date.now();
        if (remain <= 0) break;
        try {
          if (await this.history(s, false, Math.max(1, Math.min(this.httpMs, 550, remain)), selection) === 'terminal') return;
        } catch {
          /* one bounded window, even if HTTP itself stalls */
        }
      }
      if (!current()) return;
      if (rec.hint)
        this.setTerminal(
          s,
          'succeeded',
          s.job.outputs.length
            ? undefined
            : 'ComfyUI reported success; no media was available in history or executed events.',
        );
      else {
        s.job.status = 'unknown';
        s.job.error = 'Execution ended without confirmed outcome. Reconnect to verify history.';
        this.changed(s, true);
      }
    })().finally(() => {
      if (this.terminalChecks.get(s.job.id) === rec) this.terminalChecks.delete(s.job.id);
    });
  }
  private drainRecoveryHistory() {
    while (this.historyRunning < RECOVERY_HISTORY_LIMIT) {
      const start = this.recoveryUrgent.shift() ??
        (this.archiveRunning < ARCHIVE_HISTORY_LIMIT ? this.recoveryArchive.shift() : undefined);
      if (!start) break;
      start();
    }
  }
  private recoveryHistory<T>(archive: boolean, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const queue = archive ? this.recoveryArchive : this.recoveryUrgent;
      const cancel = () => {
        const i = queue.indexOf(start);
        if (i >= 0) queue.splice(i, 1);
        reject(signal?.reason);
      };
      const start = () => {
        signal?.removeEventListener('abort', cancel);
        this.historyRunning++;
        if (archive) this.archiveRunning++;
        void Promise.resolve().then(work).then(resolve, reject).finally(() => {
          this.historyRunning--;
          if (archive) this.archiveRunning--;
          this.drainRecoveryHistory();
        });
      };
      queue.push(start);
      signal?.addEventListener('abort', cancel, { once: true });
      this.drainRecoveryHistory();
    });
  }
  private async recover(options: RecoveryOptions = {}): Promise<void> {
    if (this.closed) return;
    const coalesce = !options.target && !options.explicit;
    const base = this.base;
    const { signal } = coalesce ? this.reconnectRecoveryAbort : this.recoveryAbort;
    const existing = coalesce ? this.checks.get(base) : undefined;
    if (existing?.signal === signal) return existing.promise;
    const group = (options.target ? [options.target] : [...this.jobs.values()]).filter(
      (s) => s.server === base && active(s) && !this.pendingHttp.has(s.job.id) &&
        (options.scope === undefined || s.job.scope === options.scope),
    );
    if (!group.length || (options.offline && group.every(s => s.job.status === 'unknown'))) return;
    const current = () => !this.closed && this.base === base && !signal.aborted;
    const observed = new Map(group.map((s) => [s, this.revisions.get(s) ?? 0]));
    const unchanged = (s: IndexedStoredJob) => current() && active(s) && !this.pendingHttp.has(s.job.id) &&
      observed.get(s) === (this.revisions.get(s) ?? 0) && this.terminalChecks.get(s.job.id)?.selection !== this.recoveryAbort.signal;
    const promise = (async () => {
      let queue: any;
      try {
        queue = await queueJson(base, '/queue', { signal }, this.httpMs, 24 * 1024 * 1024);
      } catch {
        /* history can still reconcile terminal jobs */
      }
      if (!current()) return;
      const valid = Array.isArray(queue?.queue_running) && Array.isArray(queue?.queue_pending);
      const provesAbsence = validQueueRows(queue?.queue_running) && validQueueRows(queue?.queue_pending);
      type QueueRow = { pid: string; meta: unknown; state: 'running' | 'queued' };
      const byPid = new Map<string, QueueRow | null>(), byJobMarker = new Map<string, QueueRow | null>();
      const index = (map: Map<string, QueueRow | null>, id: string, row: QueueRow) => {
        // Duplicates cannot prove which live queue slot owns this identity.
        map.set(id, map.has(id) ? null : row);
      };
      if (valid) {
        for (const [state, rows] of [['running', queue.queue_running], ['queued', queue.queue_pending]] as const) {
          for (const e of rows) {
            if (!Array.isArray(e) || !idOk(e[1])) continue;
            const row = { pid: e[1], meta: e[3], state };
            index(byPid, row.pid, row);
            if (isObj(row.meta) && row.meta.client_id === this.store.clientId && idOk(row.meta.agy_comfyui_job_id))
              index(byJobMarker, row.meta.agy_comfyui_job_id, row);
          }
        }
      }
      // Match current queue entries first. No slow history lookup (including
      // legacy ID recovery) should hide that another job is already running.
      const missing: IndexedStoredJob[] = [];
      const absent = new Set<IndexedStoredJob>();
      const stalePending = new Set<IndexedStoredJob>();
      for (const s of group) {
        if (!unchanged(s)) continue;
        const fromPrompt = byPid.get(s.job.promptId ?? '');
        const fromMarker = byJobMarker.get(s.job.id);
        const exact = fromPrompt && this.matchingMeta(s, fromPrompt.meta) &&
          (s.acknowledged || this.provesSubmission(s, fromPrompt.meta)) ? fromPrompt : undefined;
        const marked = fromMarker && byPid.get(fromMarker.pid) === fromMarker ? fromMarker : undefined;
        const conflicting = fromPrompt === null || fromMarker === null ||
          (fromMarker && !marked) || (exact && marked && exact !== marked) ||
          (s.acknowledged && marked && marked.pid !== s.job.promptId);
        // Alternate IDs are recovery candidates only until the original
        // job's server-issued prompt ID has been established.
        const ent = conflicting ? undefined : exact ?? (s.acknowledged ? undefined : marked);
        // A pending row can be cached or captured before prompt-specific WS
        // progress. The same job cannot go back to pending after it started.
        // Retain the current status (including an existing unknown) until
        // fresh running or terminal evidence arrives.
        if (ent?.state === 'queued' && witnessedRunning(s)) {
          stalePending.add(s);
          missing.push(s);
          continue;
        }
        if (ent && this.identify(s, ent.pid)) {
          s.acknowledged = true;
          s.job.status = ent.state;
          if (ent.state === 'running') s.job.startedAt ??= Date.now();
          delete s.job.error;
          this.changed(s, true);
          this.replay(ent.pid);
        } else {
          missing.push(s);
          if (fromPrompt === undefined && fromMarker === undefined) absent.add(s);
        }
      }
      // Old servers may mint a different ID, finish, and lose the POST acknowledgement.
      // Check only a few exact IDs observed on this client's WS and require BOTH original
      // request marker and client, never time proximity, queue position, or a global history scan.
      const uncertain = new Map(missing
        .filter((s) => !s.acknowledged && (!options.offline || s.job.status !== 'unknown'))
        .map((s) => [s.job.id, s]));
      const legacy = (async () => {
        if (!uncertain.size || !this.early.size) return;
        const ids = [...this.early]
          .filter(
            ([pid, slot]) =>
              Date.now() - slot.at <= 20000 && !byPid.has(pid),
          )
          .reverse()
          .slice(0, 8)
          .map(([pid]) => pid);
        for (let i = 0; i < ids.length && uncertain.size; i += 2) {
          await Promise.all(
            ids.slice(i, i + 2).map((pid) => this.recoveryHistory(false, async () => {
              if (!current() || !uncertain.size) return;
              try {
                const response = await queueJson(
                  base,
                  '/history/' + encodeURIComponent(pid),
                  { signal },
                  Math.min(this.httpMs, 1000),
                  6 * 1024 * 1024,
                );
                const h = isObj(response) && Object.hasOwn(response, pid) ? response[pid] : undefined,
                  tuple = h?.prompt,
                  meta = Array.isArray(tuple) ? tuple[3] : undefined;
                if (
                  !isObj(h) ||
                  !Array.isArray(tuple) ||
                  tuple[1] !== pid ||
                  meta?.client_id !== this.store.clientId ||
                  typeof meta?.agy_comfyui_job_id !== 'string'
                )
                  return;
                const s = uncertain.get(meta.agy_comfyui_job_id);
                if (
                  !s ||
                  s.acknowledged ||
                  !unchanged(s) ||
                  !this.identify(s, pid)
                )
                  return;
                s.acknowledged = true;
                uncertain.delete(s.job.id);
                if (this.applyHistory(s, pid, h)) {
                  this.early.delete(pid);
                } else {
                  this.replay(pid);
                  this.changed(s, true);
                }
              } catch {
                /* Unverifiable identity stays unknown; never replay the POST. */
              }
            })),
          );
        }
      })();
      const probe = async (s: IndexedStoredJob, archive: boolean) => {
        // Original IDs for unknown legacy jobs are only definitive after an
        // observed alternate ID is considered; known jobs need not wait on it.
        if (uncertain.has(s.job.id)) await legacy;
        await this.recoveryHistory(archive, async () => {
          if (!unchanged(s)) return;
          if (archive) this.archiveCheckedAt.set(s, Date.now());
          let history: HistoryObservation;
          try {
            history = await this.history(s, false, archive ? Math.min(this.httpMs, 2000) : this.httpMs, signal, stalePending.has(s));
          } catch {
            return;
          }
          if (history === 'terminal' || stalePending.has(s) || !provesAbsence || !unchanged(s)) return;
          if (history === 'absent' && absent.has(s) && s.job.cancelRequested && s.queuedCancel && !witnessedRunning(s)) {
            this.setTerminal(s, 'cancelled', 'Job removed from queue.');
            return;
          }
          const error = history === 'absent' && absent.has(s)
            ? 'Not in the current ComfyUI queue or history; it may have been cleared. No generation was repeated.'
            : 'ComfyUI queue or history did not verify this job. No generation was repeated.';
          if (s.job.status !== 'unknown' || s.job.error !== error) {
            s.job.status = 'unknown';
            s.job.error = error;
            this.changed(s, true);
          }
        });
      };
      const urgent = missing.filter(s => options.target || s.job.status !== 'unknown').map(s => probe(s, false));
      // Reconnecting is an event, not a polling loop. Give old unknown records
      // a bounded best-effort pass without delaying the current queue or waits.
      // Least-recently-checked first gives a later reconnect a different batch.
      const now = Date.now();
      const archive = options.offline || options.target ? [] : missing
        .filter(s => s.job.status === 'unknown' && !this.archiveFlights.has(s) &&
          (options.explicit || now - (this.archiveCheckedAt.get(s) ?? 0) >= ARCHIVE_RECHECK_MS))
        .sort((a, b) => (this.archiveCheckedAt.get(a) ?? 0) - (this.archiveCheckedAt.get(b) ?? 0) ||
          b.job.createdAt - a.job.createdAt)
        .slice(0, ARCHIVE_BATCH)
        .map(s => {
          this.archiveFlights.add(s);
          return probe(s, true).finally(() => this.archiveFlights.delete(s));
        });
      const archived = Promise.all(archive);
      if (!options.explicit) void archived.catch(() => {});
      await Promise.all([legacy, ...urgent, ...(options.explicit ? [archived] : [])]);
    })();
    const check = { promise, signal };
    if (coalesce) this.checks.set(base, check);
    try {
      await promise;
    } finally {
      if (this.checks.get(base) === check) this.checks.delete(base);
    }
  }
  /** An explicit asset request can recover media if /history was published only after WS completion. */
  async refreshOutputs(scope: string, id: string, signal?: AbortSignal): Promise<Job> {
    signal?.throwIfAborted();
    const s = this.owned(scope, id);
    // Only failures observed during device execution can have earlier outputs.
    // A local admission failure, a rejected POST or a queue-only cancellation
    // does not justify contacting the device for a nonexistent execution.
    if (!this.closed && (s.job.status === 'succeeded' || s.pendingTerminalOutputs === true) &&
        !s.historyComplete && s.server === this.base) {
      // History enrichment is opportunistic. Previously recorded outputs
      // remain readable metadata even when the source server is now offline.
      const selection = this.recoveryAbort.signal;
      let pending = this.outputRefreshes.get(s);
      if (pending?.selection !== selection || pending.stop.signal.aborted) {
        const stop = new AbortController();
        const observation = AbortSignal.any([selection, stop.signal]);
        // Explicit output/receipt reads share the bounded archive slots, leaving
        // capacity for live queue recovery. An abandoned queued read never goes out.
        const promise = this.recoveryHistory(true, () => this.history(s, true, this.httpMs, observation), observation)
          .then(() => {}, () => {})
          .finally(() => {
            if (this.outputRefreshes.get(s)?.promise === promise) this.outputRefreshes.delete(s);
          });
        pending = { selection, stop, readers: 0, promise };
        this.outputRefreshes.set(s, pending);
      }
      pending.readers++;
      try {
        await waitForCaller(pending.promise, signal);
        signal?.throwIfAborted();
      } finally {
        // Other callers (including a completion receipt) still own their read.
        if (--pending.readers === 0 && this.outputRefreshes.get(s) === pending) pending.stop.abort();
      }
    }
    return clone(s.job);
  }
  /** User-triggered reconciliation; not a polling API used by the agent. */
  async reconcile(scope?: string) {
    if (scope !== undefined) requireScope(scope);
    await this.recover({ explicit: true, scope });
  }
  async wait(scope: string, id: string, opts: WaitOptions = {}): Promise<Job> {
    const initial = this.get(scope, id);
    if (done(initial.status) || initial.status === 'unknown') return initial;
    this.enforceOpen();
    if (opts.signal?.aborted) throw Error('Wait aborted; generation was not cancelled.');
    const ms = opts.timeoutMs ?? 180000;
    if (!Number.isFinite(ms) || ms < 1 || ms > 24 * 60 * 60 * 1000)
      throw Error('Wait timeout must be 1 ms to 24 hours.');
    return new Promise<Job>((resolve, reject) => {
      const finish = (j?: Job, e?: Error) => {
        clearTimeout(t);
        this.off('job', f);
        this.off('closed', closed);
        opts.signal?.removeEventListener('abort', abort);
        if (e) reject(e);
        else resolve(j!);
      };
      const f = (j: Job) => {
        if (j.id !== id || j.scope !== scope) return;
        try {
          opts.onProgress?.(clone(j));
        } catch {}
        if (done(j.status) || j.status === 'unknown') finish(j);
      };
      const abort = () => finish(undefined, Error('Wait aborted; generation was not cancelled.'));
      const closed = () => finish(undefined, Error('Engine closed; wait ended.'));
      // A time-limited wait returns the current nonterminal job, never a fabricated failure or success.
      const t = setTimeout(() => finish(this.get(scope, id)), ms);
      this.on('job', f);
      this.once('closed', closed);
      opts.signal?.addEventListener('abort', abort, { once: true });
      f(this.get(scope, id));
    });
  }
  async cancel(scope: string, id: string, signal?: AbortSignal): Promise<Job> {
    const s = this.owned(scope, id);
    signal?.throwIfAborted();
    if (done(s.job.status)) return clone(s.job);
    this.enforceOpen();
    const running = this.cancelFlights.get(id);
    if (running) return clone(await waitForCaller(running, signal));
    // Closing stops ownership probes and prevents a second (legacy fallback)
    // dispatch, but must not abandon an already-sent cancellation.
    const admission = this.shutdownAdmission.signal;
    const cancel = this.cancelOnce(s, signal ? AbortSignal.any([signal, admission]) : admission);
    this.cancelFlights.set(id, cancel);
    try {
      return await cancel;
    } finally {
      this.cancelFlights.delete(id);
    }
  }
  private async cancelOnce(s: IndexedStoredJob, signal?: AbortSignal): Promise<Job> {
    const id = s.job.id;
    if (!s.job.promptId || s.server !== this.base || this.pendingHttp.has(id))
      throw Error('Cannot cancel a job with unconfirmed server or identity.');
    const pid = s.job.promptId;
    const selection = this.recoveryAbort.signal;
    const current = () => !selection.aborted && !this.closed && s.server === this.base && s.job.promptId === pid;
    const preflight = signal ? AbortSignal.any([signal, selection]) : selection;
    const checkPreDispatch = () => {
      if (!current()) throw Error('Job identity changed before cancellation.');
      signal?.throwIfAborted();
    };
    const checkReadback = () => {
      if (!current()) throw Error('Device selection changed after the cancellation was sent. Check the original job before trying again.');
    };
    let queuedOnly = false;
    const mentions = (x: any) => Array.isArray(x) && x[1] === pid;
    const mine = (x: any) =>
      mentions(x) &&
      this.matchingMeta(s, x[3]) &&
      (s.acknowledged
        ? x[3]?.client_id === this.store.clientId || x[3]?.agy_comfyui_job_id === s.job.id
        : this.provesSubmission(s, x[3]));
    const liveState = async () => {
      // A durable local record is not enough to authorize a current ComfyUI
      // queue mutation. Recheck ownership on both the initial and fallback path.
      checkPreDispatch();
      const queue = await queueJson(s.server, '/queue', { signal: preflight }, this.httpMs, 24 * 1024 * 1024)
        .catch(error => { checkPreDispatch(); throw error; });
      if (done(s.job.status)) return 'terminal';
      checkPreDispatch();
      if (!validQueueRows(queue?.queue_running) || !validQueueRows(queue?.queue_pending))
        throw Error('Cannot verify live queue ownership. No cancellation was sent.');
      const running = queue.queue_running.filter(mentions), pending = queue.queue_pending.filter(mentions);
      const live = [...running, ...pending];
      if (!live.length) {
        if (await this.history(s, false, this.httpMs, preflight) === 'terminal') return 'terminal';
        checkPreDispatch();
        throw Error('No live queue entry confirms this job identity. No cancellation was sent.');
      }
      if (live.length !== 1 || !mine(live[0]))
        throw Error('Cannot verify live queue ownership. No cancellation was sent.');
      return running.length ? 'running' : 'queued';
    };
    const before = await liveState();
    if (before === 'terminal' || done(s.job.status)) return clone(s.job);
    checkPreDispatch();
    const unconfirmed = async () => {
      // A timeout, broken reply, or server-side failure is not evidence that
      // the mutation did not reach ComfyUI. Read back once, never repeat it.
      checkReadback();
      await this.recover({ target: s });
      checkReadback();
      if (done(s.job.status)) return clone(s.job);
      throw Error('ComfyUI did not confirm cancellation. Check the job status; no cancellation was retried.');
    };
    const possiblyDispatched = (e: unknown) => !(e instanceof HttpError) || e.httpStatus >= 500 || e.httpStatus === 408;
    let declined = false;
    try {
      // Do not pass the caller's signal to a dispatched mutation. The
      // coordinator must still reconcile what the server actually accepted.
      const res = await queueJson(
        s.server,
        '/api/jobs/' + encodeURIComponent(pid) + '/cancel',
        postJson({}),
        this.httpMs,
        64 * 1024,
      );
      checkReadback();
      const ack = targetedCancelAck(res, pid);
      if (ack === undefined)
        throw Error('ComfyUI did not confirm targeted cancellation.');
      declined = !ack;
      if (ack && !done(s.job.status)) {
        s.queuedCancel = before === 'queued' && !witnessedRunning(s);
        s.job.cancelRequested = true;
        this.changed(s, true);
      }
    } catch (e) {
      if (possiblyDispatched(e)) return unconfirmed();
      if (!(e instanceof HttpError) || ![404, 405].includes(e.httpStatus)) throw e;
      const fallback = await liveState();
      if (fallback === 'terminal' || done(s.job.status)) return clone(s.job);
      checkPreDispatch();
      if (fallback === 'queued' && !witnessedRunning(s)) {
        try {
          await deletePending(s.server, pid, this.httpMs);
          checkReadback();
        } catch (e) {
          if (possiblyDispatched(e)) return unconfirmed();
          throw e;
        }
        if (!done(s.job.status)) {
          queuedOnly = true;
          s.queuedCancel = !witnessedRunning(s);
          s.job.cancelRequested = true;
          this.changed(s, true);
        }
      } else {
        throw Error(
          'This ComfyUI version has no confirmed per-job interrupt API; global interrupt is disabled. Cancel the job in ComfyUI.',
        );
      }
    }
    checkReadback();
    await this.recover({ target: s });
    checkReadback();
    if (declined && !done(s.job.status))
      throw Error('ComfyUI did not confirm cancellation. Check the job status before trying again.');
    if (queuedOnly && !done(s.job.status) && witnessedRunning(s)) {
      delete s.job.cancelRequested;
      delete s.queuedCancel;
      this.changed(s, true);
      throw Error(
        'The queued job started before removal; GPU execution was not interrupted. Cancel it in ComfyUI.',
      );
    }
    return clone(s.job);
  }
  async retry(scope: string, id: string, idempotencyKey?: string, notificationTag?: string): Promise<Job> {
    const s = this.owned(scope, id);
    if (!['failed', 'cancelled'].includes(s.job.status))
      throw Error(
        'Retry only a confirmed failed/cancelled job. Unknown jobs are never replayed; for a successful job use an explicit new run.',
      );
    return this.run({
      scope,
      workflow: s.graph ?? await this.store.readGraph(id),
      workflowId: s.job.workflowId,
      retryOfJobId: s.job.id,
      label: s.job.label,
      params: s.job.params,
      effectiveParams: s.effectiveParams,
      idempotencyKey,
      notificationTag,
    });
  }
  async readPreview(scope: string, id: string): Promise<BytesMedia> {
    const s = this.owned(scope, id);
    if (!s.job.hasPreview) throw Error('No attributable preview is available for this job.');
    const cached = this.previews.get(id);
    return cached
      ? { ...cached, bytes: Buffer.from(cached.bytes) }
      : this.store.preview(id, this.maxPreview);
  }
  private output(scope: string, id: string, ref: string) {
    const s = this.owned(scope, id);
    const file = s.job.outputs.find((o) => o.id === ref);
    if (!file) throw Error('Unknown output reference for this job.');
    if (s.server !== this.base)
      throw Error('Reconnect to the original ComfyUI server to retrieve this output.');
    return {
      file,
      base: s.server,
      path:
        '/view?' +
        new URLSearchParams({
          filename: file.filename,
          subfolder: file.subfolder,
          type: file.type,
        }),
    };
  }
  async readOutput(scope: string, id: string, ref: string, options?: { maxBytes?: number; signal?: AbortSignal }): Promise<BytesMedia> {
    const { file, base, path } = this.output(scope, id, ref);
    const { buffer } = await fetchBytes(
      base, path, { signal: options?.signal }, options?.maxBytes ?? 64 * 1024 * 1024, Math.max(20000, this.httpMs), true,
    );
    return { bytes: buffer, mime: file.mime, filename: file.filename };
  }
  async readOutputRange(
    scope: string,
    id: string,
    ref: string,
    range: { start: number; end: number },
    signal?: AbortSignal,
  ): Promise<BytesMedia & { total: number; start: number; end: number }> {
    const { file, base, path } = this.output(scope, id, ref),
      { start, end } = range;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end - start + 1 > 4 * 1024 * 1024
    )
      throw Error('Invalid range; request at most 4 MiB.');
    const timeout = AbortSignal.timeout(this.httpMs);
    const res = await fetch(base + path, {
      headers: { range: 'bytes=' + start + '-' + end, 'accept-encoding': 'identity' },
      credentials: 'omit',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (res.status !== 206) {
      if (res.status === 200) await rejectNonMediaResponse(res);
      await res.body?.cancel().catch(() => {});
      if (res.status === 200) throw new OutputRangeUnsupported('ComfyUI does not support media byte ranges.');
      if (res.status === 416) throw Error('Requested byte offset is outside the output file.');
      throw new HttpError(res.status, '/view');
    }
    await rejectNonMediaResponse(res);
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range') ?? '');
    const encoding = res.headers.get('content-encoding')?.toLowerCase();
    if (
      !m ||
      Number(m[1]) !== start ||
      Number(m[2]) < start ||
      !Number.isSafeInteger(+m[3]) ||
      Number(m[2]) !== Math.min(end, Number(m[3]) - 1) ||
      (encoding && encoding !== 'identity')
    ) {
      await res.body?.cancel().catch(() => {});
      throw Error('ComfyUI did not return the requested safe byte range.');
    }
    const max = Number(m[2]) - start + 1;
    if (Number(res.headers.get('content-length')) > max) {
      await res.body?.cancel();
      throw Error('Range body too large.');
    }
    const reader = res.body?.getReader();
    if (!reader) throw Error('Missing range body.');
    const parts: Buffer[] = [];
    let len = 0;
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        len += r.value.length;
        if (len > max) {
          await reader.cancel();
          throw Error('Range body exceeds declared size.');
        }
        parts.push(Buffer.from(r.value));
      }
    } finally {
      reader.releaseLock();
    }
    if (len !== max) throw Error('Incomplete range response.');
    return {
      bytes: Buffer.concat(parts, len),
      filename: file.filename,
      mime: file.mime,
      total: Number(m[3]),
      start,
      end: Number(m[2]),
    };
  }
  close(): Promise<void> {
    if (!this.shutdown) {
      // Publish the barrier before emitting any close event. Every caller,
      // including a reentrant listener, waits for the same persistence flush.
      this.shutdown = Promise.resolve().then(() => this.finishClose());
      this.auto = false;
      clearTimeout(this.reconnect);
      this.shutdownAdmission.abort();
    }
    return this.shutdown;
  }
  private async finishClose() {
    // Keep device readback, WS evidence and local saves available through a
    // previously dispatched exact cancel. Each upstream hop has a timeout.
    if (this.cancelFlights.size) await Promise.allSettled(this.cancelFlights.values());
    this.closed = true;
    this.recoveryAbort.abort();
    this.reconnectRecoveryAbort.abort();
    this.emit('closed');
    clearTimeout(this.reconnect);
    clearInterval(this.pulse);
    const ws = this.socket;
    this.socket = undefined;
    if (ws) ws.terminate();
    await Promise.allSettled(this.submissions);
    const flush: Promise<unknown>[] = [];
    for (const [id, t] of this.dirty) {
      clearTimeout(t);
      const s = this.jobs.get(id);
      if (s) flush.push(this.save(s));
    }
    this.dirty.clear();
    flush.push(...this.saves.values(), ...this.previewWriters.values());
    await Promise.allSettled(flush);
    this.previews.clear();
    this.early.clear();
  }
}
