import { randomUUID } from "node:crypto";
import path from "node:path";
import type { ComfyMediaRef, ComfySystemStats } from "../shared/types.js";
import { guessMimeType } from "../config/paths.js";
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

export class ComfyClient {
  private baseUrl: string;
  private allowRemote: boolean;
  private apiPrefix = "";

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
    this.apiPrefix = "";
  }

  private buildUrl(route: string): string {
    const cleanRoute = route.startsWith("/") ? route : `/${route}`;
    return `${this.baseUrl}${this.apiPrefix}${cleanRoute}`;
  }

  async requestRaw(
    route: string,
    init: RequestInit = {},
    timeoutMs = 15000,
    allowApiPrefixFallback = true,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal = init.signal
      ? AbortSignal.any([init.signal, controller.signal])
      : controller.signal;

    try {
      const url = this.buildUrl(route);
      const res = await fetch(url, { ...init, signal });
      if (
        res.status === 404 &&
        allowApiPrefixFallback &&
        !this.apiPrefix &&
        !route.startsWith("/api/")
      ) {
        const altUrl = `${this.baseUrl}/api${route.startsWith("/") ? route : `/${route}`}`;
        const altRes = await fetch(altUrl, { ...init, signal });
        if (altRes.ok) {
          this.apiPrefix = "/api";
          return altRes;
        }
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async requestJson<T = unknown>(
    route: string,
    init: RequestInit = {},
    timeoutMs = 15000,
  ): Promise<T> {
    const res = await this.requestRaw(route, init, timeoutMs);
    const text = await res.text();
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
    return this.requestJson<ComfySystemStats>("/system_stats");
  }

  async getFeatures(): Promise<Record<string, unknown>> {
    try {
      return await this.requestJson<Record<string, unknown>>("/features", {}, 5000);
    } catch {
      return {};
    }
  }

  async getObjectInfo(nodeType?: string): Promise<Record<string, any>> {
    const route = nodeType
      ? `/object_info/${encodeURIComponent(nodeType)}`
      : "/object_info";
    return this.requestJson<Record<string, any>>(route, {}, 30000);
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
    const route = promptId ? `/history/${encodeURIComponent(promptId)}` : "/history";
    return this.requestJson<Record<string, any>>(route);
  }

  async getJobs(limit = 50): Promise<unknown> {
    const q = new URLSearchParams({ limit: String(limit) });
    const res = await this.requestRaw(`/api/jobs?${q.toString()}`, {}, 8000, false);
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
    },
  ): Promise<ComfyPromptResponse> {
    const promptId = options.promptId || randomUUID();
    const payload: Record<string, unknown> = {
      prompt,
      client_id: options.clientId,
      prompt_id: promptId,
    };
    if (options.extraData) {
      payload.extra_data = options.extraData;
    }

    const res = await this.requestJson<ComfyPromptResponse>("/prompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (res.node_errors && Object.keys(res.node_errors).length > 0) {
      throw new ComfyClientError(
        `ComfyUI prompt validation failed: ${JSON.stringify(res.node_errors)}`,
        400,
        res,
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
  async cancelPrompt(promptId: string): Promise<{ action: "deleted_pending" | "interrupted_running" | "not_found" }> {
    const queue = await this.getQueue();
    const pendingMatch = queue.queue_pending?.find((item) => item?.[1] === promptId);
    if (pendingMatch) {
      await this.requestJson("/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ delete: [promptId] }),
      });
      return { action: "deleted_pending" };
    }

    const runningMatch = queue.queue_running?.find((item) => item?.[1] === promptId);
    if (runningMatch) {
      await this.requestJson("/interrupt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt_id: promptId }),
      });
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
      body: JSON.stringify({ unload_models: unloadModels, free_memory: freeMemory }),
    });
  }

  async uploadMedia(
    buffer: Buffer,
    filename: string,
    options: { subfolder?: string; type?: "input" | "temp" | "output"; overwrite?: boolean } = {},
  ): Promise<{ name: string; subfolder: string; type: string }> {
    const cleanName = path.basename(filename);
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
    const text = await res.text();
    if (!res.ok) {
      throw new ComfyClientError(`Upload failed HTTP ${res.status}: ${text}`, res.status, text);
    }
    return JSON.parse(text) as { name: string; subfolder: string; type: string };
  }

  async viewMedia(ref: ComfyMediaRef): Promise<{ buffer: Buffer; mimeType: string }> {
    const params = new URLSearchParams({
      filename: ref.filename,
      subfolder: ref.subfolder || "",
      type: ref.type || "output",
    });
    const res = await this.requestRaw(`/view?${params.toString()}`, { method: "GET" }, 30000);
    if (!res.ok) {
      throw new ComfyClientError(`View failed HTTP ${res.status} for ${ref.filename}`, res.status);
    }
    const arrayBuf = await res.arrayBuffer();
    const headerMime = res.headers.get("content-type")?.split(";")[0]?.trim();
    return {
      buffer: Buffer.from(arrayBuf),
      mimeType: headerMime || guessMimeType(ref.filename),
    };
  }

  async listUserDataWorkflows(): Promise<string[]> {
    const v2 = await this.requestRaw("/api/v2/userdata?path=workflows", { method: "GET" }, 8000, false);
    if (v2.ok) {
      const data = (await v2.json()) as Array<{ path?: string; name?: string; type?: string }> | string[];
      if (Array.isArray(data)) {
        return data
          .map((item) => (typeof item === "string" ? item : item.path || item.name || ""))
          .filter((n) => n.endsWith(".json"));
      }
    }
    const v1 = await this.requestRaw("/api/userdata?dir=workflows", { method: "GET" }, 8000, false);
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
    const res = await this.requestRaw(`/api/userdata/${encoded}`, { method: "GET" }, 10000, false);
    if (!res.ok) {
      throw new ComfyClientError(`Failed to read userdata ${relPath}: HTTP ${res.status}`, res.status);
    }
    return res.text();
  }
}
