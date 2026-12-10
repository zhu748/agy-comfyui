import http from 'node:http';
import { timingSafeEqual, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import locks from 'proper-lockfile';
import { setTimeout as delay } from 'node:timers/promises';
import { dataHome, atomic, json, fail, VERSION, type Obj } from './common.js';
import { Runtime } from './runtime.js';
const WIRE = '2';
const safeReplay = new Set([
  'internal_catalog_page',
  'find_submission',
  'get_job',
  'watch_job',
  'wait_job',
  'list_jobs',
  'snapshot',
  'get_outputs',
  'get_settings',
  'get_preview',
  'get_media',
  'read_completion',
  'debug_log',
  'get_workflow',
  'workflow_skill',
  'list_workflows',
  'system_info',
  'list_models',
  'list_nodes',
]);
const gone = (e: unknown) =>
  e instanceof TypeError &&
  ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(
    (e.cause as NodeJS.ErrnoException | undefined)?.code || '',
  );
class MixedVersion extends Error {}
type Endpoint = { port: number; token: string; pid: number; version: 1 };
export class Broker {
  private rt?: Runtime;
  private http?: http.Server;
  private unlock?: () => Promise<void>;
  private own?: Endpoint;
  private electing?: Promise<Endpoint>;
  private readonly electionStop = new AbortController();
  private stopping?: Promise<void>;
  private closing?: Promise<void>;
  private closed = false;
  constructor(readonly base = dataHome()) {}
  private desc() {
    return path.join(this.base, 'broker-v1.json');
  }
  private async descriptor() {
    try {
      return await json<Endpoint | null>(this.desc(), null);
    } catch (e) {
      // A malformed descriptor is not a healthy owner. Election still
      // requires the exclusive writer lock before replacing the descriptor.
      if (e instanceof SyntaxError) return null;
      throw e;
    }
  }
  private async endpoint(signal?: AbortSignal): Promise<Endpoint> {
    if (this.closed) fail('Broker closed');
    signal?.throwIfAborted();
    if (this.own) return this.own;
    this.electing ??= this.elect().finally(() => {
      this.electing = undefined;
    });
    const flight = this.electing;
    if (!signal) return flight;
    // Election is shared across requests. The departing caller must stop
    // waiting promptly, without tearing down the election for other callers.
    return new Promise<Endpoint>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      void flight.then(
        endpoint => { signal.removeEventListener('abort', abort); resolve(endpoint); },
        error => { signal.removeEventListener('abort', abort); reject(error); },
      );
    });
  }
  private async elect(): Promise<Endpoint> {
    await fs.mkdir(this.base, { recursive: true, mode: 0o700 });
    const end = Date.now() + 21_000;
    while (!this.closed && Date.now() < end) {
      const existing = await this.descriptor();
      this.electionStop.signal.throwIfAborted();
      if (
        existing &&
        Number.isInteger(existing.port) &&
        existing.port > 0 &&
        existing.port < 65536 &&
        /^[0-9a-f]{64}$/.test(existing.token)
      ) {
        try {
          const hello = await this.remote(existing, 'ping', {}, 1000, this.electionStop.signal);
          if (hello.ok) {
            if (hello.wire !== WIRE || hello.version !== VERSION)
              throw new MixedVersion(
                '另一个版本的 ComfyUI Studio 仍在运行。请停止旧 Sidecar、关闭旧 MCP 客户端并重载 Antigravity 后再试。没有提交任务。',
              );
            return existing;
          }
        } catch (e) {
          if (e instanceof MixedVersion) throw e;
          /* never retry a possibly submitted job here: this is just a ping */
        }
      }
      this.electionStop.signal.throwIfAborted();
      let unlock: () => Promise<void>;
      try {
        unlock = await locks.lock(this.base, {
          stale: 10000,
          update: 3000,
          lockfilePath: path.join(this.base, 'writer.lock'),
          onCompromised: () => {
            this.closed = true;
            void this.stopOwner().catch(() => {});
          },
        });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ELOCKED') throw e;
        await delay(100, undefined, { signal: this.electionStop.signal });
        continue;
      }
      try {
        if (this.closed) fail('Broker closed');
        const token = randomBytes(32).toString('hex');
        const rt = new Runtime(this.base);
        this.rt = rt;
        const srv = http.createServer(async (req, res) => {
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          const expected = Buffer.from('Bearer ' + token),
            presented = Buffer.from(req.headers.authorization || '');
          const addr = srv.address();
          if (
            !addr ||
            typeof addr === 'string' ||
            req.headers.host !== '127.0.0.1:' + addr.port ||
            req.headers.origin ||
            req.method !== 'POST' ||
            req.url !== '/rpc' ||
            req.headers['content-type'] !== 'application/json' ||
            presented.length !== expected.length ||
            !timingSafeEqual(presented, expected)
          ) {
            res.statusCode = 403;
            res.end('{}');
            return;
          }
          if (srvCurrent >= 96) {
            res.statusCode = 429;
            res.end('{}');
            return;
          }
          srvCurrent++;
          const stop = new AbortController();
          res.once('close', () => stop.abort());
          try {
            const chunks: Buffer[] = [];
            let n = 0;
            for await (const part of req) {
              n += part.length;
              if (n > 16 * 1024 * 1024) fail('请求过大');
              chunks.push(part);
            }
            const q = JSON.parse(Buffer.concat(chunks).toString());
            if (
              q === null ||
              typeof q !== 'object' ||
              typeof q.method !== 'string' ||
              q.args === null ||
              typeof q.args !== 'object' ||
              Array.isArray(q.args)
            )
              fail('无效的请求');
            if (
              q.method !== 'ping' &&
              (req.headers['x-agy-wire'] !== WIRE || req.headers['x-agy-version'] !== VERSION)
            ) {
              res.statusCode = 409;
              res.end('{}');
              return;
            }
            const result =
              q.method === 'ping'
                ? { ok: true, wire: WIRE, version: VERSION }
                : await rt.dispatch(q.method, q.args, stop.signal);
            if (!res.destroyed) res.end(JSON.stringify({ ok: true, result }));
          } catch (e) {
            if (!res.destroyed)
              res.end(JSON.stringify({ ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 1400) }));
          } finally {
            srvCurrent--;
          }
        });
        let srvCurrent = 0;
        srv.headersTimeout = 10000;
        srv.requestTimeout = 20000;
        srv.keepAliveTimeout = 3000;
        srv.maxConnections = 128;
        await new Promise<void>((ok, err) => {
          srv.once('error', err);
          srv.listen(0, '127.0.0.1', ok);
        });
        this.http = srv;
        this.unlock = unlock;
        const addr = srv.address() as { port: number };
        const ep: Endpoint = { port: addr.port, token, pid: process.pid, version: 1 };
        await atomic(this.desc(), ep);
        if (this.closed) fail('Broker closed');
        this.own = ep;
        return ep;
      } catch (e) {
        if (this.http) {
          this.http.closeAllConnections();
          await new Promise<void>((r) => this.http!.close(() => r()));
          this.http = undefined;
        }
        await this.rt?.close();
        this.rt = undefined;
        this.unlock = undefined;
        await unlock().catch(() => {});
        throw e;
      }
    }
    throw Error('本机工作室协调器暂不可用，请稍后重试（不会重复派发已有任务）。');
  }
  private async remote(ep: Endpoint, method: string, args: Obj, timeout: number, signal?: AbortSignal) {
    const reply = await fetch('http://127.0.0.1:' + ep.port + '/rpc', {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + ep.token,
        'x-agy-wire': WIRE,
        'x-agy-version': VERSION,
      },
      body: JSON.stringify({ method, args }),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeout)])
        : AbortSignal.timeout(timeout),
    });
    if (reply.status === 409)
      throw new MixedVersion('协调程序版本不匹配，请关闭旧的 MCP 客户端和 Sidecar 后再试。');
    if (!reply.ok) throw Error('本地协调器请求失败：' + reply.status);
    const v = (await reply.json()) as Obj;
    if (!v.ok) throw Error(v.error || '协调器错误');
    return v.result as Obj;
  }
  async call(method: string, args: Obj, signal?: AbortSignal): Promise<Obj> {
    if (signal?.aborted) fail('协调器请求已停止。');
    const start = Date.now();
    const invoke = (ep: Endpoint, a: Obj) => {
      if (this.own?.token === ep.token)
        return method === 'ping'
          ? Promise.resolve({ ok: true, wire: WIRE, version: VERSION })
          : this.rt!.dispatch(method, a, signal);
      // A live owner with the same declared package/wire version might
      // predate dispatch-time node authorization. Never send either of its
      // legacy mutations from a newer peer, nor fall back if it rejects these.
      const wireMethod = method === 'run_workflow' ? 'internal_run_guarded_dispatch'
        : method === 'retry_job' ? 'internal_retry_guarded_dispatch' : method;
      return this.remote(ep, wireMethod, a, 130000, signal).catch(error => {
        if (wireMethod !== method && error instanceof Error && error.message === '未知工具。')
          throw Error('旧工作室协调器缺少提交时信任校验；没有提交任务。请先关闭旧 MCP 客户端和 Sidecar 再重试。');
        throw error;
      });
    };
    const ep = await this.endpoint(signal);
    if (this.closed || signal?.aborted) fail('协调器请求已停止。');
    // Only a failed broker wire hop can suggest coordinator replacement.
    // On the owner, an upstream ComfyUI socket failure must not be reclassified
    // as a lost broker reply (nor replay even a read).
    if (this.own?.token === ep.token) return invoke(ep, args);
    try {
      return await invoke(ep, args);
    } catch (e) {
      if (signal?.aborted || this.closed || !gone(e)) throw e;
      if (!safeReplay.has(method))
        throw Error('本地协调器在答复前断开：操作结果未知，插件不会重发。请恢复工作室并查询已有记录。');
      // Only reissue side-effect-free reads. A failed run/upload/cancel is NEVER replayed.
      const replacement = await this.endpoint(signal);
      if (this.closed || signal?.aborted) fail('协调器请求已停止。');
      const next = { ...args };
      if ((method === 'watch_job' || method === 'wait_job') && typeof args.timeoutMs === 'number')
        next.timeoutMs = Math.max(0, args.timeoutMs - (Date.now() - start));
      return invoke(replacement, next);
    }
  }
  private stopOwner() {
    return this.stopping ??= this.closeOwner();
  }
  private async closeOwner() {
    const ep = this.own;
    const srv = this.http, runtime = this.rt, unlock = this.unlock;
    this.own = undefined;
    this.http = undefined;
    this.rt = undefined;
    this.unlock = undefined;
    try {
      if (srv) {
        await new Promise<void>((ok) => {
          srv.close(() => ok());
          srv.closeAllConnections();
        });
      }
      await runtime?.close();
      if (ep) {
        const current = await this.descriptor();
        if (current?.token === ep.token) await fs.rm(this.desc(), { force: true });
      }
    } finally {
      await unlock?.().catch(() => {});
    }
  }
  close() {
    this.closed = true;
    this.electionStop.abort();
    return this.closing ??= (async () => {
      await this.electing?.catch(() => {});
      await this.stopOwner();
    })();
  }
}
