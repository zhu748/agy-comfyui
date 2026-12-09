import { wirePromptSeeds } from "../workflows/seed.js";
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

async function readBounded(res: Response, limit: number): Promise<Buffer> {
  const err = () =>
    new Error(
      "Local ComfyUI response exceeds " +
        Math.round(limit / 1024 / 1024) +
        " MiB limit.",
    );
  if (Number(res.headers.get("content-length")) > limit) {
    await res.body?.cancel();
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
        await reader.cancel();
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

interface StoredUploadReceipt {
  relativePath: string;
  mime: string;
  at: number;
  endpoint: string;
  scope: string;
}

const UPLOAD_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;

export class ComfyClient {
  private baseUrl: string;
  private allowRemote: boolean;
  private apiPrefix = "";
  private routeKnown = false;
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

  setEndpoint(baseUrl: string, allowRemote = this.allowRemote): void {
    this.allowRemote = allowRemote;
    this.baseUrl = assertAllowedComfyUrl(baseUrl, allowRemote);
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
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init.signal
      ? AbortSignal.any([init.signal, timeout])
      : timeout;
    const selectedBase = this.baseUrl;
    const isRead = ["GET", "HEAD"].includes(
      (init.method || "GET").toUpperCase(),
    );
    if (!isRead && !this.routeKnown) {
      // Prefix negotiation is read-only: never re-POST a generation or an upload on 404.
      try {
        await this.getSystemStats();
      } catch (error) {
        if (this.baseUrl !== selectedBase) throw error;
        // Older proxies may only expose /queue. Verify its schema before any write.
        const queue = await this.getQueue();
        if (
          !Array.isArray(queue?.queue_running) ||
          !Array.isArray(queue?.queue_pending)
        )
          throw error;
        this.routeKnown = true;
      }
      if (this.baseUrl !== selectedBase)
        throw Error(
          "ComfyUI target changed before write; no operation was sent.",
        );
    }
    {
      const url = this.buildUrl(route);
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
          if (this.baseUrl === selectedBase) this.apiPrefix = "/api";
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
  ): Promise<T> {
    const res = await this.requestRaw(route, init, timeoutMs);
    const text = (
      await readBounded(res, res.ok ? 32 * 1024 * 1024 : 128 * 1024)
    ).toString("utf8");
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : {};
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
    const stats = await this.requestJson<ComfySystemStats>("/system_stats");
    if (
      !stats?.system ||
      typeof stats.system !== "object" ||
      !Array.isArray(stats.devices)
    )
      throw new Error("Endpoint did not return ComfyUI system_stats");
    this.routeKnown = true;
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
    const route = nodeType
      ? `/object_info/${encodeURIComponent(nodeType)}`
      : "/object_info";
    const base = this.baseUrl,
      info = await this.requestJson<Record<string, any>>(route, {}, 30000);
    if (!nodeType && base === this.baseUrl)
      this.catalog = { endpoint: base, at: Date.now(), info };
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
    return this.requestJson<ComfyQueueResponse>("/queue");
  }

  async getHistory(promptId?: string): Promise<Record<string, any>> {
    const route = promptId
      ? `/history/${encodeURIComponent(promptId)}`
      : "/history";
    return this.requestJson<Record<string, any>>(route);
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
      throw new ComfyClientError(`HTTP ${res.status}`, res.status);
    }
    return res.json();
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
   * - If actively executing, interrupts with { prompt_id }.
   */
  async cancelPrompt(promptId: string): Promise<{
    action: "deleted_pending" | "interrupted_running" | "not_found";
  }> {
    const queue = await this.getQueue();
    const pendingMatch = queue.queue_pending?.find(
      (item) => item?.[1] === promptId,
    );
    if (pendingMatch) {
      await this.requestJson("/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ delete: [promptId] }),
      });
      return { action: "deleted_pending" };
    }

    const runningMatch = queue.queue_running?.find(
      (item) => item?.[1] === promptId,
    );
    if (runningMatch) {
      // Older /interrupt handlers may ignore the JSON PID and interrupt whichever
      // job is running when they receive it. Never use that route for a scoped cancel.
      const r = await this.requestRaw(
        "/api/jobs/" + encodeURIComponent(promptId) + "/cancel",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        },
        10000,
        false,
      );
      let result: unknown;
      const bytes = await readBounded(r, 64 * 1024);
      try { result = JSON.parse(bytes.toString("utf8")); } catch { /* older acknowledgments may have no JSON */ }
      if (!r.ok)
        throw new ComfyClientError(
          `设备未确认单任务取消（HTTP ${r.status}）；未调用全局中断。`,
          r.status,
        );
      if (result && typeof result === "object" && "cancelled" in result && result.cancelled === false) return { action: "not_found" };
      return { action: "interrupted_running" };
    }

    return { action: "not_found" };
  }

  async clearPendingQueue(): Promise<void> {
    await this.requestJson("/queue", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clear: true }),
    });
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

  async viewMedia(
    ref: ComfyMediaRef,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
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
      { method: "GET" },
      30000,
    );
    if (!res.ok) {
      throw new ComfyClientError(
        `View failed HTTP ${res.status} for ${ref.filename}`,
        res.status,
      );
    }
    const media = await readBounded(res, 256 * 1024 * 1024);
    const headerMime = res.headers.get("content-type")?.split(";")[0]?.trim();
    return {
      buffer: media,
      mimeType:
        headerMime &&
        /^(?:image|audio|video)\/[a-zA-Z0-9.+-]+$/.test(headerMime) &&
        headerMime !== "image/svg+xml" &&
        headerMime.split("/")[0] === guessMimeType(ref.filename).split("/")[0]
          ? headerMime
          : guessMimeType(ref.filename),
    };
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
    const collected = new Set<string>();
    const visitV2 = async (dirPath: string, depth: number): Promise<boolean> => {
      if (depth > 3 || collected.size >= 200) return true;
      const v2 = await this.requestRaw(
        `/api/v2/userdata?path=${encodeURIComponent(dirPath)}`,
        { method: "GET" },
        8000,
        false,
      );
      if (!v2.ok) return false;
      const data = (await v2.json()) as
        | Array<{ path?: string; name?: string; type?: string }>
        | string[];
      if (!Array.isArray(data)) return false;
      for (const item of data) {
        if (collected.size >= 200) break;
        if (typeof item === "string") {
          if (item.endsWith(".json")) collected.add(item.replace(/^workflows\//i, ""));
          continue;
        }
        const rawPath = String(item.path || item.name || "").replace(/\\/g, "/");
        if (!rawPath) continue;
        const isDir = item.type === "dir" || item.type === "folder" || (!rawPath.includes(".") && item.type !== "file");
        if (isDir) {
          const subDir = rawPath.startsWith("workflows/")
            ? rawPath
            : dirPath === "workflows"
              ? `workflows/${rawPath}`
              : `${dirPath}/${rawPath}`;
          await visitV2(subDir, depth + 1);
        } else if (rawPath.endsWith(".json")) {
          const clean = rawPath.replace(/^workflows\//i, "");
          collected.add(clean);
        }
      }
      return true;
    };

    try {
      if (await visitV2("workflows", 0)) {
        return [...collected];
      }
    } catch {
      // fall through to v1
    }

    const v1 = await this.requestRaw(
      "/api/userdata?dir=workflows",
      { method: "GET" },
      8000,
      false,
    );
    if (v1.ok) {
      const data = (await v1.json()) as string[];
      if (Array.isArray(data)) {
        return data.filter((n) => typeof n === "string" && n.endsWith(".json"));
      }
    }
    return [];
  }

  async getUserDataFile(relPath: string): Promise<string> {
    const encoded = encodeURIComponent(relPath);
    const res = await this.requestRaw(
      `/api/userdata/${encoded}`,
      { method: "GET" },
      10000,
      false,
    );
    if (!res.ok) {
      throw new ComfyClientError(
        `Failed to read userdata ${relPath}: HTTP ${res.status}`,
        res.status,
      );
    }
    return res.text();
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
