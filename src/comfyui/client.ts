import { parseObjectInfoJson, wirePromptSeeds } from "../workflows/seed.js";
import { safePart, safeSub } from "../scoped/engine/transport.js";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import locks from "proper-lockfile";
import type { ComfyMediaRef, ComfySystemStats } from "../shared/types.js";
import { atomicWriteJson, guessMimeType } from "../config/paths.js";
import { assertAllowedComfyUrl, isComfyQueueRows } from "./discovery.js";
import { isCompleteCreationReply, isCompleteQueueReply, isLegacyQueueAck, isPromptAcknowledgment, targetedCancelAck, type ComfyPromptResponse } from "./queue-evidence.js";
import { hasComfySystemStats, projectComfySystemStats } from "./system-stats.js";

export interface ComfyQueueResponse {
  queue_running: Array<[number, string, unknown, unknown?, unknown?]>;
  queue_pending: Array<[number, string, unknown, unknown?, unknown?]>;
}

export type ComfyDiagnosticUnavailable =
  | { status: "unavailable"; reason: "http_error"; statusCode: number }
  | { status: "unavailable"; reason: "invalid_response" | "response_too_large" | "read_failed" | "output_budget" };
export type ComfyDiagnosticRead<T> = { status: "available"; data: T } | ComfyDiagnosticUnavailable;
export type ComfyDeviceLogs = { entries: Array<{ t: string; m: string }> } | { raw: string };

export type { ComfyPromptResponse } from "./queue-evidence.js";

export class ComfyResponseTooLargeError extends Error {
  constructor(public readonly limit: number, public readonly sizeBytes?: number) {
    super(`Local ComfyUI response exceeds the ${limit} byte limit.`);
    this.name = "ComfyResponseTooLargeError";
  }
}

async function readBounded(res: Response, limit: number): Promise<Buffer> {
  const lengthHeader = res.headers.get("content-length");
  const declared = lengthHeader && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : 0;
  const encoding = res.headers.get("content-encoding")?.toLowerCase();
  const sizeBytes = Number.isSafeInteger(declared) && declared > 0 &&
    (!encoding || encoding === "identity") ? declared : undefined;
  const err = () => new ComfyResponseTooLargeError(limit, sizeBytes);
  if (declared > limit) {
    await res.body?.cancel().catch(() => {});
    throw err();
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader(),
    chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      total += r.value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw err();
      }
      chunks.push(r.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}
export class ComfyClientError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = "ComfyClientError";
  }
}

/** Classifies the dispatch boundary without relying on error-message parsing.
 * Once fetch is entered, absence of an acknowledgment never proves no mutation. */
export class ComfyQueueMutationError extends ComfyClientError {
  constructor(
    public readonly requestStatus: "not_sent" | "unconfirmed" | "rejected",
    message: string,
    status?: number,
    public override readonly cause?: unknown,
  ) {
    super(message, status);
    this.name = "ComfyQueueMutationError";
  }
}

export class ComfyQueueIdentityError extends ComfyQueueMutationError {
  constructor() {
    super("not_sent", "ComfyUI queue identity is ambiguous or conflicts with this job; no cancel was sent.");
    this.name = "ComfyQueueIdentityError";
  }
}

export class UserDataSaveUnconfirmedError extends ComfyClientError {
  constructor(public readonly targetPath: string, status?: number) {
    super("ComfyUI 未确认目标工作流已保存。请先在原设备核对目标文件。", status);
    this.name = "UserDataSaveUnconfirmedError";
  }
}

interface StoredUploadReceipt {
  relativePath: string;
  mime: string;
  at: number;
  endpoint: string;
  scope: string;
}

const UPLOAD_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_UPLOAD_RECEIPTS = 256;
const MAX_UPLOAD_RECEIPT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_MEDIA_BYTES = 256 * 1024 * 1024;
const MAX_USERDATA_LIST_BYTES = 8 * 1024 * 1024;
const MAX_USERDATA_WORKFLOW_BYTES = 32 * 1024 * 1024;
export const MAX_USERDATA_WORKFLOWS = 200;
const contentMime = (res: Response) => res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
const isHtml = (mime?: string) => mime === "text/html" || mime === "application/xhtml+xml";
const isJson = (mime?: string) => mime === "application/json" || !!mime?.endsWith("+json");

export class ComfyClient {
  private baseUrl: string;
  private allowRemote: boolean;
  private apiPrefix = "";
  private routeKnown = false;
  private endpointRevision = 0;
  private endpointAbort = new AbortController();
  private uploadReceiptsFile?: string;
  private uploadReceiptStamp?: string;
  private deviceUploads = new Map<string, StoredUploadReceipt>();

  setUploadReceiptsFile(filePath: string): void {
    this.uploadReceiptsFile = filePath;
    this.uploadReceiptStamp = undefined;
    this.deviceUploads.clear();
  }

  private readUploadReceipts(file: string): StoredUploadReceipt[] {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return [];
    if (!stat.isFile() || stat.size > MAX_UPLOAD_RECEIPT_FILE_BYTES)
      throw Error("Invalid upload receipt store.");
    const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(raw)) throw Error("Invalid upload receipt store.");
    return raw;
  }

  private mergeUploadReceipts(receipts: StoredUploadReceipt[]): Map<string, StoredUploadReceipt> {
    const now = Date.now();
    const verified = new Map<string, StoredUploadReceipt>();
    for (const item of receipts) {
      if (!item || typeof item.endpoint !== "string" || item.endpoint.length > 2048 ||
          typeof item.scope !== "string" || !item.scope || item.scope.length > 1024 ||
          !item.relativePath || !safeSub(item.relativePath) || typeof item.mime !== "string" ||
          !/^(image|video|audio)\//.test(item.mime) || guessMimeType(item.relativePath) !== item.mime ||
          !Number.isFinite(item.at) || item.at < now - UPLOAD_RECEIPT_TTL_MS || item.at > now + 60_000) continue;
      const key = JSON.stringify([item.endpoint, item.scope, item.relativePath]);
      if ((verified.get(key)?.at ?? 0) <= item.at) verified.set(key, {
        endpoint: item.endpoint, scope: item.scope, relativePath: item.relativePath, mime: item.mime, at: item.at,
      });
    }
    return new Map([...verified].sort((a, b) => b[1].at - a[1].at).slice(0, MAX_UPLOAD_RECEIPTS));
  }

  private refreshUploadReceipts(): void {
    const file = this.uploadReceiptsFile;
    if (!file) return;
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
      if (!stat) return;
      const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      if (stamp === this.uploadReceiptStamp) return;
      this.deviceUploads = this.mergeUploadReceipts([...this.deviceUploads.values(), ...this.readUploadReceipts(file)]);
      this.uploadReceiptStamp = stamp;
    } catch { /* A damaged optional cache is not evidence of a successful upload. */ }
  }

  private async persistUploadReceipt(receipt: StoredUploadReceipt): Promise<void> {
    this.deviceUploads = this.mergeUploadReceipts([...this.deviceUploads.values(), receipt]);
    const file = this.uploadReceiptsFile;
    if (!file) return;
    try {
      const release = await locks.lock(file, { realpath: false, retries: { retries: 4, minTimeout: 20 } });
      try {
        const merged = this.mergeUploadReceipts([...this.readUploadReceipts(file), receipt]);
        atomicWriteJson(file, [...merged.values()]);
      } finally {
        await release();
      }
    } catch { /* A confirmed upload remains usable by this process. */ }
  }

  /** Only actual input upload responses from this Comfy device+Studio count as receipts. */
  recentInputMedia(scope?: string) {
    if (!scope) return [];
    this.refreshUploadReceipts();
    const age = Date.now() - UPLOAD_RECEIPT_TTL_MS;
    return [...this.deviceUploads.values()]
      .filter(
        (r) => r.scope === scope && r.endpoint === this.baseUrl && r.at >= age,
      )
      .map(({ relativePath, mime }) => ({ relativePath, mime }));
  }
  private catalogReads = new WeakSet<Record<string, unknown>>();
  private catalogRequest = 0;
  private latestCatalog?: { info: Record<string, unknown>; request: number; at: number };

  constructor(baseUrl = "http://127.0.0.1:8188", allowRemote = false) {
    this.allowRemote = allowRemote;
    this.baseUrl = assertAllowedComfyUrl(baseUrl, allowRemote);
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  /** Lifetime of this exact endpoint selection, including switch-away-and-back. */
  getEndpointSignal(): AbortSignal {
    return this.endpointAbort.signal;
  }

  setEndpoint(baseUrl: string, allowRemote = this.allowRemote): void {
    const next = assertAllowedComfyUrl(baseUrl, allowRemote);
    this.allowRemote = allowRemote;
    if (next === this.baseUrl) return;
    this.endpointRevision++;
    const previousEndpoint = this.endpointAbort;
    this.endpointAbort = new AbortController();
    this.baseUrl = next;
    this.catalogReads = new WeakSet();
    this.latestCatalog = undefined;
    this.apiPrefix = "";
    this.routeKnown = false;
    previousEndpoint.abort(new Error("ComfyUI endpoint changed."));
  }

  /** Transfer the route discovered by a successful, read-only connection probe. */
  useVerifiedEndpoint(probe: ComfyClient): void {
    if (!probe.routeKnown) throw Error("ComfyUI endpoint has not been verified.");
    this.setEndpoint(probe.baseUrl, probe.allowRemote);
    this.apiPrefix = probe.apiPrefix;
    this.routeKnown = true;
  }

  private buildUrl(route: string): string {
    const cleanRoute = route.startsWith("/") ? route : `/${route}`;
    // A user may supply the API mount itself (http://host/prefix/api).
    // Keep that base when calling legacy routes, but do not append /api
    // a second time for explicitly namespaced routes such as /api/jobs.
    if (this.baseUrl.endsWith("/api"))
      return this.baseUrl + (cleanRoute.startsWith("/api/") ? cleanRoute.slice(4) : cleanRoute);
    return `${this.baseUrl}${cleanRoute.startsWith("/api/") ? "" : this.apiPrefix}${cleanRoute}`;
  }

  async requestRaw(
    route: string,
    init: RequestInit = {},
    timeoutMs = 15000,
    allowApiPrefixFallback = true,
    onDispatch?: () => void,
    beforeDispatchSignal?: AbortSignal,
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const endpointSignal = this.getEndpointSignal();
    const signal = AbortSignal.any(init.signal ? [endpointSignal, timeout, init.signal] : [endpointSignal, timeout]);
    // Route negotiation is cancellable without detaching from an already
    // dispatched mutation and losing its acknowledgement.
    const preflight = beforeDispatchSignal ? AbortSignal.any([signal, beforeDispatchSignal]) : signal;
    const selectedBase = this.baseUrl;
    const selectedRevision = this.endpointRevision;
    const isRead = ["GET", "HEAD"].includes(
      (init.method || "GET").toUpperCase(),
    );
    preflight.throwIfAborted();
    if (!isRead && !this.routeKnown) {
      // Prefix negotiation is read-only: never re-POST a generation or an upload on 404.
      try {
        await this.getSystemStats(preflight);
      } catch (error) {
        preflight.throwIfAborted();
        // Older proxies may only expose /queue. Verify its schema before any write.
        try {
          await this.readQueue(preflight, true);
        } catch {
          throw error;
        }
      }
      if (this.endpointRevision !== selectedRevision)
        throw Error(
          "ComfyUI target changed before write; no operation was sent.",
        );
    }
    {
      const url = this.buildUrl(route);
      preflight.throwIfAborted();
      onDispatch?.();
      const res = await fetch(url, {
        ...init,
        signal,
        redirect: "error",
        credentials: "omit",
      });
      if (
        isRead &&
        (res.status === 404 || res.status === 405) &&
        allowApiPrefixFallback &&
        !this.apiPrefix &&
        !selectedBase.endsWith("/api") &&
        !route.startsWith("/api/")
      ) {
        const altUrl = `${selectedBase}/api${route.startsWith("/") ? route : `/${route}`}`;
        const altRes = await fetch(altUrl, {
          ...init,
          signal,
          redirect: "error",
          credentials: "omit",
        }).catch(async error => {
          await res.body?.cancel().catch(() => {});
          throw error;
        });
        if (altRes.ok) {
          await res.body?.cancel().catch(() => {});
          return altRes;
        } else {
          // Preserve the original HTTP status and diagnostic body on failure.
          await altRes.body?.cancel().catch(() => {});
        }
      }
      return res;
    }
  }

  async requestJson<T = unknown>(
    route: string,
    init: RequestInit = {},
    timeoutMs = 15000,
    parse: (text: string) => unknown = JSON.parse,
    onDispatch?: () => void,
    beforeDispatchSignal?: AbortSignal,
  ): Promise<T> {
    const res = await this.requestRaw(route, init, timeoutMs, true, onDispatch, beforeDispatchSignal);
    return this.readJsonResponse<T>(res, route, parse);
  }

  private async requestCompleteJson<T>(route: string, signal?: AbortSignal,
    timeoutMs = 15000, parse = JSON.parse): Promise<T> {
    const response = await this.requestRaw(route, { signal }, timeoutMs);
    if (response.ok && !isCompleteQueueReply(response)) {
      await response.body?.cancel().catch(() => {});
      throw new ComfyClientError(`ComfyUI did not return a complete response on ${route}.`, response.status);
    }
    return this.readJsonResponse<T>(response, route, parse, false);
  }

  private async readJsonResponse<T>(
    res: Response,
    route: string,
    parse: (text: string) => unknown = JSON.parse,
    allowEmpty = true,
  ): Promise<T> {
    const text = (
      await readBounded(res, res.ok ? 32 * 1024 * 1024 : 128 * 1024)
    ).toString("utf8");
    let parsed: unknown = text;
    try {
      parsed = text ? (res.ok ? parse : JSON.parse)(text) : allowEmpty ? {} : text;
    } catch {
      // leave as raw text
    }

    if (!res.ok) {
      throw new ComfyClientError(
        `ComfyUI HTTP ${res.status} on ${route}: ${typeof parsed === "string" ? parsed : JSON.stringify(parsed)}`,
        res.status,
        parsed,
      );
    }
    return parsed as T;
  }

  private rememberApiMount(route: "/system_stats" | "/queue", response: Response, revision: number): void {
    if (this.endpointRevision !== revision || this.routeKnown) return;
    // Per-route fallback can succeed for optional proxy aliases, or even
    // for a generic HTML landing page. Only a validated core response is
    // evidence to pick the namespace used for future writes.
    this.apiPrefix = response.url === this.baseUrl + "/api" + route ? "/api" : "";
    this.routeKnown = true;
  }

  private async readCoreRoute<T>(route: "/system_stats" | "/queue", signal: AbortSignal | undefined,
    validate: (value: unknown) => value is T, invalidMessage: string, remember: boolean): Promise<T> {
    const revision = this.endpointRevision;
    const endpoint = this.getEndpointSignal();
    const timeout = AbortSignal.timeout(15000);
    const active = AbortSignal.any(signal ? [signal, endpoint, timeout] : [endpoint, timeout]);
    const rootUrl = this.baseUrl + route;
    const response = await this.requestRaw(route, { signal: active });
    const read = async (res: Response) => {
      if (route === "/queue" && res.ok && !isCompleteQueueReply(res)) {
        await res.body?.cancel().catch(() => {});
        return undefined;
      }
      return this.readJsonResponse(res, route);
    };
    let current = response;
    let value: unknown = await read(response);
    active.throwIfAborted();
    // SPA proxies can return their 200 landing page for arbitrary root paths.
    // requestRaw has already handled a root HTTP 404; only try the alternate
    // here after rejecting a successful *root* response's ComfyUI shape.
    if (!validate(value) && !this.routeKnown && !this.baseUrl.endsWith("/api") && response.url === rootUrl) {
      const alternate = await this.requestRaw("/api" + route, { signal: active }, 15000, false);
      if (alternate.ok) {
        current = alternate;
        value = await read(alternate);
      } else {
        await alternate.body?.cancel().catch(() => {});
      }
      active.throwIfAborted();
    }
    if (!validate(value)) throw new ComfyClientError(invalidMessage);
    if (remember) this.rememberApiMount(route, current, revision);
    return value;
  }

  async getSystemStats(signal?: AbortSignal): Promise<ComfySystemStats> {
    const stats = await this.readCoreRoute("/system_stats", signal, hasComfySystemStats,
      "Endpoint did not return ComfyUI system_stats", true);
    return projectComfySystemStats(stats);
  }

  private async readDiagnostic<T>(route: string, valid: (value: unknown) => value is T,
    timeoutMs: number, limit: number, signal?: AbortSignal, plainText = false): Promise<ComfyDiagnosticRead<T>> {
    let bytes: Buffer, type: string | undefined;
    try {
      const response = await this.requestRaw(route, { signal }, timeoutMs);
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        signal?.throwIfAborted();
        return { status: "unavailable", reason: "http_error", statusCode: response.status };
      }
      type = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
      bytes = await readBounded(response, limit);
    } catch (error) {
      signal?.throwIfAborted();
      return { status: "unavailable", reason: error instanceof ComfyResponseTooLargeError ? "response_too_large" : "read_failed" };
    }
    signal?.throwIfAborted();
    try {
      const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const data: unknown = plainText && type === "text/plain" ? content : JSON.parse(content);
      if (valid(data)) return { status: "available", data };
    } catch {/* An empty, invalid UTF-8 or non-JSON response is not a confirmed empty catalog. */}
    return { status: "unavailable", reason: "invalid_response" };
  }

  async getFeatures(signal?: AbortSignal): Promise<ComfyDiagnosticRead<Record<string, unknown>>> {
    return this.readDiagnostic("/features", (value): value is Record<string, unknown> =>
      value !== null && typeof value === "object" && !Array.isArray(value), 5000, 128 * 1024, signal);
  }

  async getObjectInfo(nodeType?: string, signal?: AbortSignal): Promise<Record<string, any>> {
    const route = nodeType ? `/object_info/${encodeURIComponent(nodeType)}` : "/object_info";
    const revision = this.endpointRevision;
    const request = nodeType ? 0 : ++this.catalogRequest;
    const info = await this.requestCompleteJson<Record<string, any>>(route, signal, 30000, parseObjectInfoJson);
    if (!info || typeof info !== "object" || Array.isArray(info))
      throw new ComfyClientError("Endpoint did not return a valid ComfyUI node catalog.");
    if (!nodeType && revision === this.endpointRevision) {
      this.catalogReads.add(info);
      if (!this.latestCatalog || request > this.latestCatalog.request)
        this.latestCatalog = { info, request, at: performance.now() };
    }
    return info;
  }

  /** Accept only this client's own fresh /object_info result (never caller-provided MCP metadata). */
  async catalogForSubmit(candidate?: Record<string, unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const current = this.latestCatalog;
    // A concurrent fresh read may replace the preflight snapshot. Reuse the
    // newest supported evidence and check the prepared graph against it.
    if (candidate && this.catalogReads.has(candidate) && current && performance.now() - current.at <= 3000)
      return current.info;
    const loaded = await this.getObjectInfo(undefined, signal);
    signal?.throwIfAborted();
    return this.latestObservedCatalog(loaded);
  }

  /** A slower call must not displace a newer full catalog already observed. */
  latestObservedCatalog(candidate: Record<string, unknown>) {
    return this.catalogReads.has(candidate) && this.latestCatalog ? this.latestCatalog.info : candidate;
  }

  async getModelTypes(signal?: AbortSignal): Promise<string[]> {
    const types = await this.requestCompleteJson<unknown>("/models", signal);
    if (!Array.isArray(types) || types.some(type => typeof type !== "string"))
      throw new ComfyClientError("Endpoint did not return a valid ComfyUI model folder list.");
    return types;
  }

  async getModels(folder: string, signal?: AbortSignal): Promise<string[]> {
    const models = await this.requestCompleteJson<string[]>(`/models/${encodeURIComponent(folder)}`, signal);
    if (!Array.isArray(models) || models.some(model => typeof model !== "string"))
      throw new ComfyClientError("Endpoint did not return a valid ComfyUI model list.");
    return models;
  }

  async getQueue(signal?: AbortSignal): Promise<ComfyQueueResponse> {
    return this.readQueue(signal, false);
  }

  private async readQueue(signal: AbortSignal | undefined, prepareWrite: boolean): Promise<ComfyQueueResponse> {
    return this.readCoreRoute("/queue", signal, (value): value is ComfyQueueResponse => {
      const row = value as Partial<ComfyQueueResponse> | undefined;
      return isComfyQueueRows(row?.queue_running) && isComfyQueueRows(row?.queue_pending);
    }, "Endpoint did not return a valid ComfyUI queue.", prepareWrite);
  }

  async getHistory(promptId?: string, maxItems?: number, signal?: AbortSignal): Promise<Record<string, any>> {
    if (maxItems !== undefined && (!Number.isSafeInteger(maxItems) || maxItems < 1))
      throw new Error("Invalid ComfyUI history limit.");
    const route = promptId
      ? `/history/${encodeURIComponent(promptId)}`
      : maxItems === undefined ? "/history" : `/history?max_items=${maxItems}`;
    // An empty dictionary can prove absence only in a complete, final reply.
    const history = await this.requestCompleteJson<Record<string, any>>(route, signal);
    if (!history || typeof history !== "object" || Array.isArray(history))
      throw new ComfyClientError("Endpoint did not return a valid ComfyUI history.");
    if (promptId) {
      if (!Object.hasOwn(history, promptId)) {
        if (Object.keys(history).length)
          throw new ComfyClientError("ComfyUI returned unrelated history; this prompt's absence is not verified.");
      } else {
        const entry = history[promptId];
        if (!entry || typeof entry !== "object" || Array.isArray(entry))
          throw new ComfyClientError("ComfyUI returned an invalid history record for this prompt.");
      }
    }
    return history;
  }

  async getJobs(limit = 50): Promise<unknown> {
    const q = new URLSearchParams({ limit: String(limit) });
    const res = await this.requestRaw(
      `/api/jobs?${q.toString()}`,
      {},
      8000,
      false,
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new ComfyClientError(`HTTP ${res.status}`, res.status);
    }
    return JSON.parse((await readBounded(res, 32 * 1024 * 1024)).toString("utf8"));
  }

  async queuePrompt(
    prompt: Record<string, unknown>,
    options: {
      clientId: string;
      promptId?: string;
      extraData?: Record<string, unknown>;
      outputNodes?: string[];
      catalog?: Record<string, unknown>;
      front?: boolean;
      beforeDispatch?: () => void;
      beforeDispatchSignal?: AbortSignal;
    },
  ): Promise<ComfyPromptResponse> {
    const promptId = options.promptId || randomUUID();
    const payload: Record<string, unknown> = {
      prompt: wirePromptSeeds(prompt, options.catalog),
      client_id: options.clientId,
      prompt_id: promptId,
    };
    if (options.front) payload.front = true;
    if (options.outputNodes?.length) payload.partial_execution_targets = options.outputNodes;
    if (options.extraData) {
      payload.extra_data = options.extraData;
    }

    const response = await this.requestRaw("/prompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }, 15000, false, options.beforeDispatch, options.beforeDispatchSignal);

    if (response.ok && !isCompleteCreationReply(response)) {
      await response.body?.cancel().catch(() => {});
      throw new ComfyClientError(
        "ComfyUI did not return a complete prompt acknowledgment.", response.status,
      );
    }
    const result = await this.readJsonResponse<unknown>(response, "/prompt");
    if (!isPromptAcknowledgment(result))
      throw new ComfyClientError("ComfyUI did not acknowledge the prompt ID; check the original job.");
    return result;
  }

  /**
   * Cancels only the target promptId safely:
   * - If present in pending queue, removes that specific item from queue_pending.
   * - If actively executing, uses a dedicated per-job cancel route, never a global interrupt.
   */
  async cancelPrompt(promptId: string, guard: {
    matchesRow?: (row: ComfyQueueResponse["queue_pending"][number]) => boolean;
    beforeDispatch?: () => void;
    readSignal?: AbortSignal;
  } = {}): Promise<{
    action: "deleted_pending" | "interrupted_running" | "not_found";
    requestStatus: "acknowledged" | "not_needed";
  }> {
    const revision = this.endpointRevision;
    let queue: ComfyQueueResponse;
    try {
      queue = await this.getQueue(guard.readSignal);
      guard.readSignal?.throwIfAborted();
    } catch (cause) {
      throw new ComfyQueueMutationError("not_sent", "ComfyUI queue lookup failed; no cancel was sent.", undefined, cause);
    }
    if (this.endpointRevision !== revision)
      throw new ComfyQueueMutationError("not_sent", "ComfyUI endpoint changed before cancel; no cancel was sent.");
    const pending = queue.queue_pending.filter(
      (item) => item?.[1] === promptId,
    );
    const running = queue.queue_running.filter(
      (item) => item?.[1] === promptId,
    );
    const live = pending[0] ?? running[0];
    if (pending.length + running.length > 1 || (live && guard.matchesRow?.(live) === false))
      throw new ComfyQueueIdentityError();
    if (pending.length) {
      await this.queueMutation("/queue", { delete: [promptId] }, undefined, guard.beforeDispatch, guard.readSignal);
      return { action: "deleted_pending", requestStatus: "acknowledged" };
    }
    if (running.length) {
      const canceled = await this.cancelRunningPrompt(promptId, guard.beforeDispatch, guard.readSignal);
      return { action: canceled ? "interrupted_running" : "not_found", requestStatus: "acknowledged" };
    }

    return { action: "not_found", requestStatus: "not_needed" };
  }

  /** The device checks the prompt ID at dispatch, even if it just finished. */
  async cancelRunningPrompt(promptId: string, beforeDispatch?: () => void, signal?: AbortSignal): Promise<boolean> {
    return this.queueMutation("/api/jobs/" + encodeURIComponent(promptId) + "/cancel", {}, promptId, beforeDispatch, signal);
  }

  async clearPendingQueue(beforeDispatch?: () => void, signal?: AbortSignal): Promise<void> {
    await this.queueMutation("/queue", { clear: true }, undefined, beforeDispatch, signal);
  }

  private async queueMutation(route: string, body: Record<string, unknown>, targetedPromptId?: string, beforeDispatch?: () => void, beforeDispatchSignal?: AbortSignal): Promise<boolean> {
    const targeted = targetedPromptId !== undefined;
    let dispatched = false;
    const noGlobal = targeted ? "；未调用全局中断。" : "";
    try {
      const response = await this.requestRaw(route, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }, targeted ? 10000 : 15000, !targeted, () => {
        beforeDispatch?.();
        dispatched = true;
      }, beforeDispatchSignal);
      const status = response.status;
      if (!response.ok) {
        // Keep the original HTTP status and a bounded body for internal callers,
        // without putting backend-controlled content into the public receipt.
        let original: unknown;
        try { original = (await readBounded(response, 64 * 1024)).toString("utf8"); }
        catch (cause) { original = cause; }
        const operation = targeted ? "设备未确认单任务取消" : "ComfyUI did not acknowledge the queue operation";
        const message = `${operation} (HTTP ${status})${noGlobal}`;
        const cause = new ComfyClientError(message, status, original);
        const rejected = [400, 401, 403, 404, 405, 409, 413, 415, 422, 501].includes(status);
        throw new ComfyQueueMutationError(rejected ? "rejected" : "unconfirmed", message, status, cause);
      }
      if (!isCompleteQueueReply(response, !targeted)) {
        await response.body?.cancel().catch(() => {});
        throw new ComfyQueueMutationError("unconfirmed", "Unexpected acknowledgment for the ComfyUI queue operation." + noGlobal, status);
      }
      if (!targeted) {
        // The official legacy delete/clear/interrupt routes send an empty
        // 200. A mislabeled proxy error, accepted-for-later 202, or arbitrary
        // JSON must not promote a later absent row to a canceled job.
        try {
          if (isLegacyQueueAck(await readBounded(response, 4096))) return true;
        } catch (cause) {
          throw new ComfyQueueMutationError("unconfirmed", "Could not read the ComfyUI queue acknowledgment.", status, cause);
        }
        throw new ComfyQueueMutationError("unconfirmed", "Unexpected acknowledgment for the ComfyUI queue operation.", status);
      }
      let parsed: unknown;
      try { parsed = JSON.parse((await readBounded(response, 64 * 1024)).toString("utf8")); }
      catch (cause) {
        throw new ComfyQueueMutationError("unconfirmed", "设备未返回有效的单任务取消回执；未调用全局中断。", status, cause);
      }
      const ack = targetedPromptId === undefined ? undefined : targetedCancelAck(parsed, targetedPromptId);
      if (ack !== undefined) return ack;
      throw new ComfyQueueMutationError("unconfirmed", "设备未返回有效的单任务取消回执；未调用全局中断。", status);
    } catch (cause) {
      if (cause instanceof ComfyQueueMutationError) throw cause;
      const state = dispatched ? "unconfirmed" : "not_sent";
      const message = dispatched ? "ComfyUI queue operation outcome could not be verified."
        : "ComfyUI queue preparation failed; no mutation was sent.";
      throw new ComfyQueueMutationError(state, message + noGlobal, undefined, cause);
    }
  }

  async interruptActive(promptId?: string, beforeDispatch?: () => void, signal?: AbortSignal): Promise<void> {
    await this.queueMutation("/interrupt", promptId ? { prompt_id: promptId } : {}, undefined, beforeDispatch, signal);
  }

  async freeMemory(unloadModels = true, freeMemory = true, guard: {
    beforeDispatch?: () => void;
    signal?: AbortSignal;
  } = {}): Promise<{
    requestStatus: "acknowledged" | "not_sent" | "unconfirmed" | "rejected";
    reason: "device_ack" | "preflight_failed" | "transport_failed" | "unexpected_ack" | "device_rejected";
    httpStatus?: number;
  }> {
    let dispatched = false, httpStatus: number | undefined;
    try {
      const response = await this.requestRaw("/free", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ unload_models: unloadModels, free_memory: freeMemory }),
      }, 15000, false, () => {
        guard.signal?.throwIfAborted();
        guard.beforeDispatch?.();
        dispatched = true;
      }, guard.signal);
      httpStatus = response.status;
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if ([400, 401, 403, 404, 405, 409, 413, 415, 422, 501].includes(httpStatus))
          return { requestStatus: "rejected", reason: "device_rejected", httpStatus };
        return { requestStatus: "unconfirmed", reason: "transport_failed", httpStatus };
      }
      // Stock ComfyUI only acknowledges setting worker flags, with an empty
      // 200. Also allow 204 and wrappers returning an empty JSON object. A
      // reverse-proxy login/landing page (even when mislabeled) is not an ACK.
      if (!isCompleteQueueReply(response, true)) {
        await response.body?.cancel().catch(() => {});
        return { requestStatus: "unconfirmed", reason: "unexpected_ack", httpStatus };
      }
      const body = (await readBounded(response, 4096)).toString("utf8").trim();
      if (body && !/^\{\s*\}$/.test(body))
        return { requestStatus: "unconfirmed", reason: "unexpected_ack", httpStatus };
      return { requestStatus: "acknowledged", reason: "device_ack", httpStatus };
    } catch {
      return dispatched
        ? { requestStatus: "unconfirmed", reason: "transport_failed", httpStatus }
        : { requestStatus: "not_sent", reason: "preflight_failed" };
    }
  }

  async uploadMedia(
    buffer: Buffer,
    filename: string,
    options: {
      subfolder?: string;
      type?: "input" | "temp" | "output";
      overwrite?: boolean;
      studioScope?: string;
      signal?: AbortSignal;
      beforeDispatch?: () => void;
    } = {},
  ): Promise<{ name: string; subfolder: string; type: string }> {
    const endpoint = this.baseUrl;
    const selection = this.getEndpointSignal();
    const cleanName = path.basename(filename);
    if (/^agy-comfyui(?:[/\\]|$)/i.test(options.subfolder ?? ""))
      throw Error("该输入目录由旧版隔离工作室管理。");
    if (!safePart(cleanName) || !safeSub(options.subfolder ?? ""))
      throw new Error("Invalid upload filename or subfolder.");
    const mime = guessMimeType(cleanName);
    const form = new FormData();
    const blob = new Blob([new Uint8Array(buffer)], { type: mime });
    form.append("image", blob, cleanName);
    form.append("type", options.type || "input");
    form.append("overwrite", options.overwrite ? "true" : "false");
    if (options.subfolder) {
      form.append("subfolder", options.subfolder);
    }

    const res = await this.requestRaw("/upload/image", {
      method: "POST",
      body: form,
      signal: options.signal,
    }, 15000, true, options.beforeDispatch);
    if (res.ok && !isCompleteCreationReply(res)) {
      await res.body?.cancel().catch(() => {});
      throw new ComfyClientError("ComfyUI did not return a complete upload acknowledgment.", res.status);
    }
    const text = (await readBounded(res, res.ok ? 8192 : 128 * 1024)).toString("utf8");
    if (!res.ok) {
      throw new ComfyClientError(
        `Upload failed HTTP ${res.status}: ${text}`,
        res.status,
        text,
      );
    }
    const result = JSON.parse(text);
    const sub = result.subfolder ?? "";
    if (
      !safePart(result.name) ||
      !safeSub(sub) ||
      sub !== (options.subfolder ?? "") ||
      result.type !== (options.type ?? "input") ||
      guessMimeType(result.name) !== mime
    )
      throw Error("Invalid or unexpected ComfyUI upload receipt.");
    selection.throwIfAborted();
    if (result.type === "input" && options.studioScope) {
      const relativePath = sub ? sub + "/" + result.name : result.name,
        scope = options.studioScope;
      await this.persistUploadReceipt({
        endpoint,
        scope,
        relativePath,
        mime,
        at: Date.now(),
      });
      selection.throwIfAborted();
    }
    return {
      name: result.name as string,
      subfolder: sub as string,
      type: result.type as string,
    };
  }

  /** Retrieve a bounded range from the original Comfy output, never buffer an oversized video. */
  async viewOutputRange(ref: ComfyMediaRef, offset = 0, limit = 384 * 1024,
    options: { mediaRevision?: string; signal?: AbortSignal } = {}) {
    if (
      !safePart(ref.filename) ||
      !safeSub(ref.subfolder || "") ||
      ref.type !== "output" ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 384 * 1024 ||
      !Number.isSafeInteger(offset + limit)
    )
      throw Error("无效的本机输出或分片。");
    const p = new URLSearchParams({
      filename: ref.filename,
      subfolder: ref.subfolder || "",
      type: "output",
    });
    const endpoint = this.getEndpointSignal();
    const signal = options.signal ? AbortSignal.any([options.signal, endpoint]) : endpoint;
    const res = await this.requestRaw(
      "/view?" + p.toString(),
      { headers: { Range: `bytes=${offset}-${offset + limit - 1}`, "Accept-Encoding": "identity" }, signal },
      15000,
    );
    const revision = (proof: string | Buffer) => createHash("sha256")
      .update(JSON.stringify(["device-output", this.baseUrl, ref.subfolder || "", ref.filename]))
      .update(proof).digest("hex");
    const verifyRevision = async (current?: string) => {
      if (options.mediaRevision !== undefined && current !== options.mediaRevision) {
        await res.body?.cancel().catch(() => {});
        throw Error("媒体版本已变化或无法核实；请从首块重新读取。");
      }
    };
    const mime = contentMime(res);
    const encoding = res.headers.get("content-encoding")?.toLowerCase();
    if (isHtml(mime) || isJson(mime) || (encoding && encoding !== "identity")) {
      await res.body?.cancel().catch(() => {});
      throw Error("设备返回了文档或非原始媒体字节，无法读取媒体分片。");
    }
    if (res.status === 206) {
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
        res.headers.get("content-range") || "",
      );
      const start = Number(m?.[1]),
        end = Number(m?.[2]),
        total = Number(m?.[3]);
      if (
        !m ||
        !Number.isSafeInteger(total) ||
        !Number.isSafeInteger(end) ||
        start !== offset ||
        end !== Math.min(total - 1, offset + limit - 1) ||
        end < start
      ) {
        await res.body?.cancel();
        throw Error("设备没有返回所请求的媒体分片。");
      }
      const etag = res.headers.get("etag");
      const mediaRevision = etag && /^"[^"\r\n]+"$/.test(etag) ? revision(JSON.stringify([etag,total])) : undefined;
      await verifyRevision(mediaRevision);
      const b = await readBounded(res, end - start + 1);
      signal.throwIfAborted();
      if (b.length !== end - start + 1)
        throw Error("设备返回的媒体分片不完整。");
      return {
        data: b.toString("base64"),
        mime: guessMimeType(ref.filename),
        filename: ref.filename,
        total,
        offset,
        ...(mediaRevision ? {mediaRevision} : {}),
        nextOffset: end + 1 < total ? end + 1 : undefined,
      };
    }
    if (res.status === 200 && !res.headers.has("content-range")) {
      // Older devices may ignore ranges. Permit a small complete response only.
      const b = await readBounded(res, 4 * 1024 * 1024);
      signal.throwIfAborted();
      const mediaRevision = revision(b);
      await verifyRevision(mediaRevision);
      if (offset >= b.length) throw Error("媒体分片范围已经变化。");
      const end = Math.min(b.length, offset + limit);
      return {
        data: b.subarray(offset, end).toString("base64"),
        mime: guessMimeType(ref.filename),
        filename: ref.filename,
        total: b.length,
        offset,
        mediaRevision,
        nextOffset: end < b.length ? end : undefined,
      };
    }
    await res.body?.cancel();
    throw Error("设备输出不再可读，或不支持指定分片。");
  }

  private async fetchMedia(ref: ComfyMediaRef, init: RequestInit = {}) {
    if (
      !safePart(ref.filename) ||
      !safeSub(ref.subfolder || "") ||
      !["output", "temp", "input"].includes(ref.type || "output")
    )
      throw new Error("Invalid media reference.");
    const params = new URLSearchParams({
      filename: ref.filename,
      subfolder: ref.subfolder || "",
      type: ref.type || "output",
    });
    const res = await this.requestRaw(
      `/view?${params.toString()}`,
      { ...init, method: "GET" },
      30000,
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new ComfyClientError(
        `View failed HTTP ${res.status} for ${ref.filename}`,
        res.status,
      );
    }
    const headerMime = contentMime(res);
    // Do not infer image/video/audio from a plausible filename when the
    // requested /view returned a proxy page instead of artifact bytes.
    if (isHtml(headerMime)) {
      await res.body?.cancel().catch(() => {});
      throw new ComfyClientError("ComfyUI returned a page instead of media.", res.status);
    }
    if (isJson(headerMime)) {
      await res.body?.cancel().catch(() => {});
      throw new ComfyClientError("ComfyUI returned a JSON document instead of media.", res.status);
    }
    if (res.status !== 200 || res.headers.has("content-range")) {
      await res.body?.cancel().catch(() => {});
      throw new ComfyClientError("ComfyUI did not return a complete media response.", res.status);
    }
    return {
      res,
      mimeType:
        headerMime &&
        /^(?:image|audio|video)\/[a-zA-Z0-9.+-]+$/.test(headerMime) &&
        headerMime !== "image/svg+xml" &&
        headerMime.split("/")[0] === guessMimeType(ref.filename).split("/")[0]
          ? headerMime
          : guessMimeType(ref.filename),
    };
  }

  async viewMedia(
    ref: ComfyMediaRef,
    maxBytes = MAX_MEDIA_BYTES,
    signal?: AbortSignal,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
      throw new Error("Invalid ComfyUI media byte limit.");
    const endpoint = this.getEndpointSignal();
    const active = signal ? AbortSignal.any([signal, endpoint]) : endpoint;
    active.throwIfAborted();
    const { res, mimeType } = await this.fetchMedia(ref, { signal: active });
    const buffer = await readBounded(res, Math.min(maxBytes, MAX_MEDIA_BYTES));
    active.throwIfAborted();
    if (!buffer.length) throw new ComfyClientError("ComfyUI returned empty media.", res.status);
    return { buffer, mimeType };
  }

  /** Backpressured full output transfer. Callers must not publish the sink until
   * this resolves; a short body or interrupted write is not a complete file. */
  async streamMedia(
    ref: ComfyMediaRef,
    options: {
      signal?: AbortSignal;
      maxBytes?: number;
      write: (chunk: Uint8Array) => Promise<void>;
    },
  ): Promise<{ sizeBytes: number; mimeType: string }> {
    const requested = options.maxBytes ?? MAX_MEDIA_BYTES;
    if (!Number.isSafeInteger(requested) || requested < 1)
      throw new Error("Invalid ComfyUI media byte limit.");
    const limit = Math.min(requested, MAX_MEDIA_BYTES);
    const endpointSignal = this.getEndpointSignal();
    const signal = options.signal
      ? AbortSignal.any([options.signal, endpointSignal])
      : endpointSignal;
    signal.throwIfAborted();
    const { res, mimeType } = await this.fetchMedia(ref, {
      headers: { "Accept-Encoding": "identity" },
      signal,
    });
    const declared = res.headers.get("content-length");
    const expected = declared === null || !/^\d+$/.test(declared) ? undefined : Number(declared);
    const encoding = res.headers.get("content-encoding")?.toLowerCase();
    const oversize = () => new Error("ComfyUI media exceeds the archive byte limit.");
    if (
      signal.aborted || !res.body || res.status !== 200 ||
      (encoding && encoding !== "identity") ||
      (declared !== null && (!Number.isSafeInteger(expected) || expected === 0)) ||
      (expected !== undefined && expected > limit)
    ) {
      await res.body?.cancel().catch(() => {});
      signal.throwIfAborted();
      if (expected !== undefined && expected > limit) throw oversize();
      throw new Error("ComfyUI did not provide a complete archive response.");
    }
    const reader = res.body.getReader();
    let sizeBytes = 0;
    let complete = false;
    try {
      for (;;) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        if (!value.byteLength) continue;
        sizeBytes += value.byteLength;
        if (sizeBytes > limit) throw oversize();
        if (expected !== undefined && sizeBytes > expected)
          throw new Error("ComfyUI media differs from its declared size.");
        await options.write(value);
      }
      signal.throwIfAborted();
      if (!sizeBytes || (expected !== undefined && sizeBytes !== expected))
        throw new Error("ComfyUI media is empty or incomplete.");
      complete = true;
      return { sizeBytes, mimeType };
    } finally {
      if (!complete) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async clearHistory(promptId?: string, guard: { signal?: AbortSignal; beforeDispatch?: () => void } = {}): Promise<boolean> {
    const response = await this.requestRaw("/history", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(promptId === undefined ? { clear: true } : { delete: [promptId] }),
    }, 10000, false, guard.beforeDispatch, guard.signal);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ComfyClientError("ComfyUI HTTP " + response.status + " on /history", response.status);
    }
    if (!isCompleteQueueReply(response, true)) {
      await response.body?.cancel().catch(() => {});
      return false;
    }
    return isLegacyQueueAck(await readBounded(response, 4096));
  }

  async getLogs(signal?: AbortSignal): Promise<ComfyDiagnosticRead<ComfyDeviceLogs>> {
    const limit = 2 * 1024 * 1024;
    // Stock builds use /internal/logs/raw JSON and /internal/logs JSON
    // text. Keep the old plain /logs fallback, but never treat an HTML
    // index or an unexpected JSON object as device log evidence.
    const raw = await this.readDiagnostic("/internal/logs/raw",
      (value): value is { entries: Array<{ t: string; m: string }> } => {
        if (!value || typeof value !== "object" || !("entries" in value) || !Array.isArray(value.entries)) return false;
        return value.entries.every(entry => entry && typeof entry === "object" &&
          typeof entry.t === "string" && typeof entry.m === "string");
      }, 4000, limit, signal);
    if (raw.status === "available") return { status: "available", data: {
      entries: raw.data.entries.map(({ t, m }) => ({ t, m })),
    } };
    let failure = raw;
    for (const route of ["/internal/logs", "/logs"]) {
      const text = await this.readDiagnostic(route, (value): value is string => typeof value === "string",
        4000, limit, signal, true);
      if (text.status === "available") return { status: "available", data: { raw: text.data } };
      if (failure.reason === "http_error" && failure.statusCode === 404) failure = text;
    }
    return failure;
  }

  private readDiagnosticNames(route: "/embeddings" | "/extensions", signal?: AbortSignal) {
    return this.readDiagnostic(route, (value): value is string[] =>
      Array.isArray(value) && value.every(name => typeof name === "string" && name.length > 0),
    8000, 1024 * 1024, signal);
  }

  async getEmbeddings(signal?: AbortSignal): Promise<ComfyDiagnosticRead<string[]>> {
    return this.readDiagnosticNames("/embeddings", signal);
  }

  async getExtensions(signal?: AbortSignal): Promise<ComfyDiagnosticRead<string[]>> {
    return this.readDiagnosticNames("/extensions", signal);
  }

  async listUserDataWorkflows(requestSignal?: AbortSignal): Promise<string[]> {
    const selection = this.getEndpointSignal();
    const signal = requestSignal ? AbortSignal.any([requestSignal, selection]) : selection;
    const readListing = async (route: string, version: "v2" | "v1") => {
      const allowLegacyFallback = version === "v2";
      const res = await this.requestRaw(route, { signal }, 8000, false);
      if (!res.ok) {
        if (res.status === 404) {
          // Official UserManager distinguishes a missing directory from a
          // generic route/proxy 404. Do not invent an empty listing for the latter.
          const miss = await readBounded(res, 128).catch(error => {
            signal.throwIfAborted();
            if (!(error instanceof ComfyResponseTooLargeError)) throw error;
            return undefined;
          });
          signal.throwIfAborted();
          if (miss?.toString("utf8").trim() === (version === "v2" ? "Requested path not found" : "Directory not found")) return [];
        } else {
          await res.body?.cancel().catch(() => {});
        }
        if (allowLegacyFallback && [400, 404, 405, 501].includes(res.status)) return undefined;
        throw new ComfyClientError(`ComfyUI workflow listing failed (HTTP ${res.status}).`, res.status);
      }
      const body = await readBounded(res, MAX_USERDATA_LIST_BYTES);
      signal.throwIfAborted();
      let data: unknown;
      try {
        data = JSON.parse(body.toString("utf8"));
      } catch {
        if (!allowLegacyFallback) throw new ComfyClientError("ComfyUI did not return valid workflow listing JSON.");
        return undefined; // older app proxies can serve a fallback HTML page
      }
      if (allowLegacyFallback && !Array.isArray(data)) return undefined;
      if (!Array.isArray(data)) throw new ComfyClientError("ComfyUI did not return a workflow listing.");
      return data as unknown[];
    };
    const files = (data: unknown[]) => {
      const collected = new Set<string>();
      for (const item of data) {
        let name: unknown = item;
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const entry = item as { path?: unknown; name?: unknown; type?: unknown };
          if (entry.type !== undefined && entry.type !== "file") continue;
          name = entry.path ?? entry.name;
        }
        if (typeof name !== "string") continue;
        const rel = name.replace(/\\/g, "/").replace(/^workflows\//i, "");
        if (/\.json$/i.test(rel) && safeSub(rel)) collected.add(rel);
        if (collected.size >= MAX_USERDATA_WORKFLOWS) break;
      }
      return [...collected];
    };

    // Upstream v2 already walks the full directory tree. Older installs need
    // the explicit recurse flag on v1; do not re-query each listed directory.
    const v2 = await readListing("/api/v2/userdata?path=workflows", "v2");
    if (v2) return files(v2);
    signal.throwIfAborted();
    const v1 = await readListing("/api/userdata?dir=workflows&recurse=true", "v1");
    if (!v1) throw new ComfyClientError("ComfyUI workflow listing is unavailable.");
    return files(v1);
  }

  async getUserDataFile(relPath: string, requestSignal?: AbortSignal): Promise<string> {
    if (!relPath.startsWith("workflows/") || !/\.json$/i.test(relPath) || !safeSub(relPath))
      throw Error("Invalid ComfyUI userdata workflow path.");
    const selection = this.getEndpointSignal();
    const signal = requestSignal ? AbortSignal.any([requestSignal, selection]) : selection;
    const encoded = encodeURIComponent(relPath);
    const res = await this.requestRaw(
      `/api/userdata/${encoded}`,
      { signal },
      10000,
      false,
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new ComfyClientError(
        `Failed to read userdata ${relPath}: HTTP ${res.status}`,
        res.status,
      );
    }
    const content = await readBounded(res, MAX_USERDATA_WORKFLOW_BYTES);
    signal.throwIfAborted();
    return content.toString("utf8");
  }

  async saveUserDataFile(relPath: string, content: string, options: {
    overwrite?: boolean;
    signal?: AbortSignal;
    beforeDispatch?: () => void;
  } = {}): Promise<string> {
    const cleanSub = relPath.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^workflows\//i, "");
    if (!cleanSub || cleanSub.includes("..") || !safeSub(path.posix.dirname(cleanSub) === "." ? "" : path.posix.dirname(cleanSub))) {
      throw new Error("Invalid userdata workflow filename.");
    }
    const base = path.posix.basename(cleanSub);
    const finalBase = /\.json$/i.test(base) ? base : `${base}.json`;
    if (!safePart(finalBase)) {
      throw new Error("Invalid userdata workflow filename.");
    }
    const dir = path.posix.dirname(cleanSub);
    const normalizedRel = dir === "." ? `workflows/${finalBase}` : `workflows/${dir}/${finalBase}`;
    const selection = this.getEndpointSignal();
    let dispatched = false;
    let res: Response;
    try {
      res = await this.requestRaw(
        `/api/userdata/${encodeURIComponent(normalizedRel)}${options.overwrite === false ? "?overwrite=false" : ""}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: content,
          signal: options.signal,
        },
        10000,
        false,
        () => {
          options.beforeDispatch?.();
          dispatched = true;
        },
      );
    } catch (error) {
      if (dispatched) throw new UserDataSaveUnconfirmedError(normalizedRel);
      throw error;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      if (res.status >= 500 || res.status === 408)
        throw new UserDataSaveUnconfirmedError(normalizedRel, res.status);
      throw new ComfyClientError(
        `Failed to save userdata ${normalizedRel}: HTTP ${res.status}`,
        res.status,
      );
    }
    if (!isCompleteCreationReply(res)) {
      await res.body?.cancel().catch(() => {});
      throw new UserDataSaveUnconfirmedError(normalizedRel, res.status);
    }
    try {
      const receipt: unknown = JSON.parse((await readBounded(res, 8192)).toString("utf8"));
      selection.throwIfAborted();
      options.signal?.throwIfAborted();
      if (typeof receipt === "string" && receipt.replace(/\\/g, "/") === normalizedRel) return normalizedRel;
    } catch {
      // The device may have written the file even when the response was lost.
    }
    throw new UserDataSaveUnconfirmedError(normalizedRel, res.status);
  }
}
