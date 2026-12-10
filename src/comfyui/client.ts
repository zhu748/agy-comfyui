import { parseObjectInfoJson, wirePromptSeeds } from "../workflows/seed.js";
import { safePart, safeSub } from "../scoped/engine/transport.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ComfyMediaRef, ComfySystemStats } from "../shared/types.js";
import { atomicWriteJson, guessMimeType } from "../config/paths.js";
import { assertAllowedComfyUrl } from "./discovery.js";

export interface ComfyQueueResponse {
  queue_running: Array<[number, string, unknown, unknown?, unknown?]>;
  queue_pending: Array<[number, string, unknown, unknown?, unknown?]>;
}

export interface ComfyPromptResponse {
  prompt_id: string;
  number: number;
  node_errors?: Record<string, unknown>;
}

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

interface StoredUploadReceipt {
  relativePath: string;
  mime: string;
  at: number;
  endpoint: string;
  scope: string;
}

const UPLOAD_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_MEDIA_BYTES = 256 * 1024 * 1024;
const MAX_USERDATA_LIST_BYTES = 8 * 1024 * 1024;
const MAX_USERDATA_WORKFLOW_BYTES = 32 * 1024 * 1024;
const MAX_USERDATA_WORKFLOWS = 200;

export class ComfyClient {
  private baseUrl: string;
  private allowRemote: boolean;
  private apiPrefix = "";
  private routeKnown = false;
  private endpointRevision = 0;
  private endpointAbort = new AbortController();
  private uploadReceiptsFile?: string;
  private deviceUploads = new Map<string, StoredUploadReceipt>();

  setUploadReceiptsFile(filePath: string): void {
    this.uploadReceiptsFile = filePath;
    try {
      if (!fs.existsSync(filePath)) return;
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!Array.isArray(raw)) return;
      const cutoff = Date.now() - UPLOAD_RECEIPT_TTL_MS;
      for (const item of raw) {
        if (
          item &&
          typeof item.endpoint === "string" &&
          typeof item.scope === "string" &&
          typeof item.relativePath === "string" &&
          typeof item.mime === "string" &&
          typeof item.at === "number" &&
          item.at >= cutoff
        ) {
          this.deviceUploads.set(
            JSON.stringify([item.endpoint, item.scope, item.relativePath]),
            item,
          );
        }
      }
    } catch {
      // ignore corrupted optional receipt cache
    }
  }

  private persistUploadReceipts(): void {
    if (!this.uploadReceiptsFile) return;
    try {
      const cutoff = Date.now() - UPLOAD_RECEIPT_TTL_MS;
      const list = [...this.deviceUploads.values()].filter((r) => r.at >= cutoff);
      atomicWriteJson(this.uploadReceiptsFile, list);
    } catch {
      // non-critical persistence
    }
  }

  /** Only actual input upload responses from this Comfy device+Studio count as receipts. */
  recentInputMedia(scope?: string) {
    if (!scope) return [];
    const age = Date.now() - UPLOAD_RECEIPT_TTL_MS;
    return [...this.deviceUploads.values()]
      .filter(
        (r) => r.scope === scope && r.endpoint === this.baseUrl && r.at >= age,
      )
      .map(({ relativePath, mime }) => ({ relativePath, mime }));
  }
  private catalog?: { endpoint: string; at: number; info: Record<string, any> };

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
    if (next !== this.baseUrl) {
      this.endpointRevision++;
      const previousEndpoint = this.endpointAbort;
      this.endpointAbort = new AbortController();
      previousEndpoint.abort(new Error("ComfyUI output endpoint changed."));
    }
    this.allowRemote = allowRemote;
    this.baseUrl = next;
    this.catalog = undefined;
    this.apiPrefix = "";
    this.routeKnown = false;
  }

  private buildUrl(route: string): string {
    const cleanRoute = route.startsWith("/") ? route : `/${route}`;
    return `${this.baseUrl}${cleanRoute.startsWith("/api/") ? "" : this.apiPrefix}${cleanRoute}`;
  }

  async requestRaw(
    route: string,
    init: RequestInit = {},
    timeoutMs = 15000,
    allowApiPrefixFallback = true,
    onDispatch?: () => void,
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init.signal
      ? AbortSignal.any([init.signal, timeout])
      : timeout;
    const selectedBase = this.baseUrl;
    const selectedRevision = this.endpointRevision;
    const isRead = ["GET", "HEAD"].includes(
      (init.method || "GET").toUpperCase(),
    );
    if (!isRead && !this.routeKnown) {
      // Prefix negotiation is read-only: never re-POST a generation or an upload on 404.
      try {
        await this.getSystemStats();
      } catch (error) {
        if (this.endpointRevision !== selectedRevision) throw error;
        // Older proxies may only expose /queue. Verify its schema before any write.
        try {
          await this.getQueue();
        } catch {
          throw error;
        }
        if (this.endpointRevision === selectedRevision) this.routeKnown = true;
      }
      if (this.endpointRevision !== selectedRevision)
        throw Error(
          "ComfyUI target changed before write; no operation was sent.",
        );
    }
    {
      const url = this.buildUrl(route);
      signal.throwIfAborted();
      onDispatch?.();
      const res = await fetch(url, {
        ...init,
        signal,
        redirect: "error",
        credentials: "omit",
      });
      if (
        isRead &&
        res.status === 404 &&
        allowApiPrefixFallback &&
        !this.apiPrefix &&
        !route.startsWith("/api/")
      ) {
        const altUrl = `${selectedBase}/api${route.startsWith("/") ? route : `/${route}`}`;
        const altRes = await fetch(altUrl, {
          ...init,
          signal,
          redirect: "error",
          credentials: "omit",
        });
        if (altRes.ok) {
          await res.body?.cancel();
          if (this.endpointRevision === selectedRevision) this.apiPrefix = "/api";
          return altRes;
        } else {
          await altRes.body?.cancel();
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
  ): Promise<T> {
    const res = await this.requestRaw(route, init, timeoutMs);
    const text = (
      await readBounded(res, res.ok ? 32 * 1024 * 1024 : 128 * 1024)
    ).toString("utf8");
    let parsed: unknown = text;
    try {
      parsed = text ? (res.ok ? parse : JSON.parse)(text) : {};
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

  async getSystemStats(): Promise<ComfySystemStats> {
    const revision = this.endpointRevision;
    const stats = await this.requestJson<ComfySystemStats>("/system_stats");
    if (
      !stats?.system ||
      typeof stats.system !== "object" ||
      !Array.isArray(stats.devices)
    )
      throw new Error("Endpoint did not return ComfyUI system_stats");
    if (this.endpointRevision === revision) this.routeKnown = true;
    return stats;
  }

  async getFeatures(): Promise<Record<string, unknown>> {
    try {
      return await this.requestJson<Record<string, unknown>>(
        "/features",
        {},
        5000,
      );
    } catch {
      return {};
    }
  }

  async getObjectInfo(nodeType?: string): Promise<Record<string, any>> {
    if (nodeType) {
      const route = `/object_info/${encodeURIComponent(nodeType)}`;
      return this.requestJson<Record<string, any>>(route, {}, 30000, parseObjectInfoJson);
    }
    const revision = this.endpointRevision;
    const info = await this.requestJson<Record<string, any>>("/object_info", {}, 30000, parseObjectInfoJson);
    if (revision === this.endpointRevision) {
      this.catalog = { endpoint: this.baseUrl, at: Date.now(), info };
    }
    return info;
  }

  /** Accept only this client's own fresh /object_info result (never caller-provided MCP metadata). */
  async catalogForSubmit(candidate?: Record<string, unknown>) {
    if (
      candidate &&
      this.catalog?.info === candidate &&
      this.catalog.endpoint === this.baseUrl &&
      Date.now() - this.catalog.at <= 3000
    )
      return candidate;
    return this.getObjectInfo();
  }

  async getModelTypes(): Promise<string[]> {
    return this.requestJson<string[]>("/models");
  }

  async getModels(folder: string): Promise<string[]> {
    return this.requestJson<string[]>(`/models/${encodeURIComponent(folder)}`);
  }

  async getQueue(): Promise<ComfyQueueResponse> {
    const queue = await this.requestJson<ComfyQueueResponse>("/queue");
    const usable = (rows: unknown) => Array.isArray(rows) &&
      rows.every(row => Array.isArray(row) && typeof row[1] === "string" && !!row[1]);
    if (!usable(queue?.queue_running) || !usable(queue?.queue_pending))
      throw new ComfyClientError("Endpoint did not return a valid ComfyUI queue.");
    return queue;
  }

  async getHistory(promptId?: string, maxItems?: number): Promise<Record<string, any>> {
    if (maxItems !== undefined && (!Number.isSafeInteger(maxItems) || maxItems < 1))
      throw new Error("Invalid ComfyUI history limit.");
    const route = promptId
      ? `/history/${encodeURIComponent(promptId)}`
      : maxItems === undefined ? "/history" : `/history?max_items=${maxItems}`;
    const history = await this.requestJson<Record<string, any>>(route);
    if (!history || typeof history !== "object" || Array.isArray(history))
      throw new ComfyClientError("Endpoint did not return a valid ComfyUI history.");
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

    const res = await this.requestJson<ComfyPromptResponse>("/prompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!res || typeof res.prompt_id !== "string" || !res.prompt_id.trim()) {
      throw new ComfyClientError(
        "ComfyUI did not acknowledge the prompt id; check job history before retrying.",
      );
    }
    return {
      ...res,
      prompt_id: res.prompt_id || promptId,
    };
  }

  /**
   * Cancels only the target promptId safely:
   * - If present in pending queue, removes that specific item from queue_pending.
   * - If actively executing, uses a dedicated per-job cancel route, never a global interrupt.
   */
  async cancelPrompt(promptId: string): Promise<{
    action: "deleted_pending" | "interrupted_running" | "not_found";
    requestStatus: "acknowledged" | "not_needed";
  }> {
    const revision = this.endpointRevision;
    let queue: ComfyQueueResponse;
    try {
      queue = await this.getQueue();
    } catch (cause) {
      throw new ComfyQueueMutationError("not_sent", "ComfyUI queue lookup failed; no cancel was sent.", undefined, cause);
    }
    if (this.endpointRevision !== revision)
      throw new ComfyQueueMutationError("not_sent", "ComfyUI endpoint changed before cancel; no cancel was sent.");
    const pendingMatch = queue.queue_pending?.find(
      (item) => item?.[1] === promptId,
    );
    if (pendingMatch) {
      await this.queueMutation("/queue", { delete: [promptId] });
      return { action: "deleted_pending", requestStatus: "acknowledged" };
    }

    const runningMatch = queue.queue_running?.find(
      (item) => item?.[1] === promptId,
    );
    if (runningMatch) {
      // Older /interrupt handlers may ignore the JSON PID and interrupt whichever
      // job is running when they receive it. Never use that route for a scoped cancel.
      const canceled = await this.queueMutation("/api/jobs/" + encodeURIComponent(promptId) + "/cancel", {}, true);
      return { action: canceled ? "interrupted_running" : "not_found", requestStatus: "acknowledged" };
    }

    return { action: "not_found", requestStatus: "not_needed" };
  }

  async clearPendingQueue(): Promise<void> {
    await this.queueMutation("/queue", { clear: true });
  }

  private async queueMutation(route: string, body: Record<string, unknown>, targeted = false): Promise<boolean> {
    let dispatched = false;
    const noGlobal = targeted ? "；未调用全局中断。" : "";
    try {
      const response = await this.requestRaw(route, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }, targeted ? 10000 : 15000, !targeted, () => { dispatched = true; });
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
      if (!targeted) {
        // The official legacy delete/clear routes acknowledge with an empty 200.
        // A proxy login/error page is not a ComfyUI acknowledgment.
        await response.body?.cancel().catch(() => {});
        if (response.headers.get("content-type")?.toLowerCase().includes("text/html"))
          throw new ComfyQueueMutationError("unconfirmed", "Unexpected HTML response to ComfyUI queue operation.", status);
        return true;
      }
      let parsed: unknown;
      try { parsed = JSON.parse((await readBounded(response, 64 * 1024)).toString("utf8")); }
      catch (cause) {
        throw new ComfyQueueMutationError("unconfirmed", "设备未返回有效的单任务取消回执；未调用全局中断。", status, cause);
      }
      if (parsed && typeof parsed === "object" && "cancelled" in parsed && typeof parsed.cancelled === "boolean")
        return parsed.cancelled;
      throw new ComfyQueueMutationError("unconfirmed", "设备未返回有效的单任务取消回执；未调用全局中断。", status);
    } catch (cause) {
      if (cause instanceof ComfyQueueMutationError) throw cause;
      const state = dispatched ? "unconfirmed" : "not_sent";
      const message = dispatched ? "ComfyUI queue operation outcome could not be verified."
        : "ComfyUI queue preparation failed; no mutation was sent.";
      throw new ComfyQueueMutationError(state, message + noGlobal, undefined, cause);
    }
  }

  async interruptActive(promptId?: string): Promise<void> {
    await this.requestJson("/interrupt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(promptId ? { prompt_id: promptId } : {}),
    });
  }

  async freeMemory(unloadModels = true, freeMemory = true): Promise<void> {
    await this.requestJson("/free", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        unload_models: unloadModels,
        free_memory: freeMemory,
      }),
    });
  }

  async uploadMedia(
    buffer: Buffer,
    filename: string,
    options: {
      subfolder?: string;
      type?: "input" | "temp" | "output";
      overwrite?: boolean;
      studioScope?: string;
    } = {},
  ): Promise<{ name: string; subfolder: string; type: string }> {
    const endpoint = this.baseUrl;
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
    });
    const text = (
      await readBounded(res, res.ok ? 32 * 1024 * 1024 : 128 * 1024)
    ).toString("utf8");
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
      result.type !== (options.type ?? "input")
    )
      throw Error("Invalid or unexpected ComfyUI upload receipt.");
    if (endpoint !== this.baseUrl)
      throw Error(
        "ComfyUI endpoint changed; upload receipt was not used for generation.",
      );
    if (
      result.type === "input" &&
      options.studioScope &&
      guessMimeType(result.name) === mime
    ) {
      const relativePath = sub ? sub + "/" + result.name : result.name,
        scope = options.studioScope;
      this.deviceUploads.set(JSON.stringify([endpoint, scope, relativePath]), {
        endpoint,
        scope,
        relativePath,
        mime,
        at: Date.now(),
      });
      while (this.deviceUploads.size > 256)
        this.deviceUploads.delete(this.deviceUploads.keys().next().value!);
      this.persistUploadReceipts();
    }
    return {
      name: result.name as string,
      subfolder: sub as string,
      type: result.type as string,
    };
  }

  /** Retrieve a bounded range from the original Comfy output, never buffer an oversized video. */
  async viewOutputRange(ref: ComfyMediaRef, offset = 0, limit = 384 * 1024) {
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
    const res = await this.requestRaw(
      "/view?" + p.toString(),
      { headers: { Range: `bytes=${offset}-${offset + limit - 1}` } },
      15000,
    );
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
      const b = await readBounded(res, end - start + 1);
      if (b.length !== end - start + 1)
        throw Error("设备返回的媒体分片不完整。");
      return {
        data: b.toString("base64"),
        mime: guessMimeType(ref.filename),
        filename: ref.filename,
        total,
        offset,
        nextOffset: end + 1 < total ? end + 1 : undefined,
      };
    }
    if (res.status === 200) {
      // Older devices may ignore ranges. Permit a small complete response only.
      const b = await readBounded(res, 4 * 1024 * 1024);
      if (offset >= b.length) throw Error("媒体分片范围已经变化。");
      const end = Math.min(b.length, offset + limit);
      return {
        data: b.subarray(offset, end).toString("base64"),
        mime: guessMimeType(ref.filename),
        filename: ref.filename,
        total: b.length,
        offset,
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
    const headerMime = res.headers.get("content-type")?.split(";")[0]?.trim();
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

  async clearHistory(promptId?: string): Promise<void> {
    await this.requestJson("/history", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(promptId ? { delete: [promptId] } : { clear: true }),
    });
  }

  async getLogs(): Promise<{ entries?: Array<Record<string, unknown>>; raw?: string }> {
    for (const route of ["/internal/logs/raw", "/logs"]) {
      try {
        const res = await this.requestRaw(route, { method: "GET" }, 8000, true);
        if (!res.ok) continue;
        const body = (await readBounded(res, 2 * 1024 * 1024)).toString("utf8");
        try {
          const parsed = JSON.parse(body);
          if (parsed && typeof parsed === "object") {
            return {
              entries: Array.isArray((parsed as any).entries) ? (parsed as any).entries : undefined,
              raw: typeof (parsed as any).raw === "string" ? (parsed as any).raw : body,
            };
          }
        } catch {
          return { raw: body };
        }
      } catch {
        // try next endpoint
      }
    }
    return {};
  }

  async getEmbeddings(): Promise<string[]> {
    try {
      const data = await this.requestJson<unknown>("/embeddings", {}, 8000);
      return Array.isArray(data) ? data.map(String) : [];
    } catch {
      return [];
    }
  }

  async getExtensions(): Promise<string[]> {
    try {
      const data = await this.requestJson<unknown>("/extensions", {}, 8000);
      return Array.isArray(data) ? data.map(String) : [];
    } catch {
      return [];
    }
  }

  async listUserDataWorkflows(): Promise<string[]> {
    const signal = this.getEndpointSignal();
    const readListing = async (route: string, allowLegacyFallback = false) => {
      const res = await this.requestRaw(route, { signal }, 8000, false);
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        if ([400, 404, 405, 501].includes(res.status)) return undefined;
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
        if (rel.endsWith(".json") && safeSub(rel)) collected.add(rel);
        if (collected.size >= MAX_USERDATA_WORKFLOWS) break;
      }
      return [...collected];
    };

    // Upstream v2 already walks the full directory tree. Older installs need
    // the explicit recurse flag on v1; do not re-query each listed directory.
    const v2 = await readListing("/api/v2/userdata?path=workflows", true);
    if (v2) return files(v2);
    signal.throwIfAborted();
    const v1 = await readListing("/api/userdata?dir=workflows&recurse=true");
    return v1 ? files(v1) : [];
  }

  async getUserDataFile(relPath: string): Promise<string> {
    const signal = this.getEndpointSignal();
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

  async saveUserDataFile(relPath: string, content: string): Promise<string> {
    const cleanSub = relPath.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^workflows\//i, "");
    if (!cleanSub || cleanSub.includes("..") || !safeSub(path.posix.dirname(cleanSub) === "." ? "" : path.posix.dirname(cleanSub))) {
      throw new Error("Invalid userdata workflow filename.");
    }
    const base = path.posix.basename(cleanSub);
    const finalBase = base.endsWith(".json") ? base : `${base}.json`;
    if (!safePart(finalBase)) {
      throw new Error("Invalid userdata workflow filename.");
    }
    const dir = path.posix.dirname(cleanSub);
    const normalizedRel = dir === "." ? `workflows/${finalBase}` : `workflows/${dir}/${finalBase}`;
    const res = await this.requestRaw(
      `/api/userdata/${encodeURIComponent(normalizedRel)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: content,
      },
      10000,
      false,
    );
    if (!res.ok) {
      throw new ComfyClientError(
        `Failed to save userdata ${normalizedRel}: HTTP ${res.status}`,
        res.status,
      );
    }
    return normalizedRel;
  }
}
