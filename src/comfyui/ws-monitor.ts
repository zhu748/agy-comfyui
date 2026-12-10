import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { logger } from "../shared/logger.js";
import { isTextOutputNodeId, TEXT_OUTPUT_LIMITS } from "../shared/text-output.js";
import type { WsStatusSnapshot } from "../shared/types.js";
import { assertAllowedComfyUrl } from "./discovery.js";

// ComfyUI protocol.py BinaryEventTypes
const BINARY_PREVIEW_IMAGE = 1;
const BINARY_TEXT = 3;
const BINARY_PREVIEW_IMAGE_WITH_METADATA = 4;
const MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024;
// A UTF-16 unit needs at most three UTF-8 bytes; leave room to detect a
// complete boundary and disclose that any undisclosed bytes existed.
const MAX_BINARY_TEXT_READ_BYTES = TEXT_OUTPUT_LIMITS.maxUnits * 3 + 4;
const promptIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

function readBinaryId(frame: Buffer, offset: number, limit: number) {
  if (frame.length - offset < 4) return;
  const length = frame.readUInt32BE(offset);
  const end = offset + 4 + length;
  if (!length || length > limit || end > frame.length) return;
  return { value: frame.toString("utf8", offset + 4, end), end };
}

export interface ComfyWsEventMap {
  open: [];
  initial_open: [];
  close: [{ code?: number; reason?: string }];
  reconnected: [];
  error: [Error];
  status: [{ queueRemaining: number; sid?: string }];
  execution_start: [{ promptId: string; timestamp?: number }];
  execution_cached: [{ promptId: string; nodes: string[]; timestamp?: number }];
  executing: [
    { promptId?: string; nodeId: string | null; displayNodeId?: string },
  ];
  progress: [
    { promptId?: string; nodeId?: string; value: number; max: number },
  ];
  progress_state: [
    {
      promptId: string;
      nodes: Record<
        string,
        {
          value: number;
          max: number;
          state: string;
          display_node_id?: string;
          real_node_id?: string;
        }
      >;
    },
  ];
  executed: [
    {
      promptId: string;
      nodeId: string;
      displayNodeId?: string;
      output: Record<string, unknown>;
    },
  ];
  execution_success: [{ promptId: string; timestamp?: number }];
  execution_error: [
    {
      promptId: string;
      nodeId?: string;
      nodeType?: string;
      exceptionMessage?: string;
      exceptionType?: string;
      traceback?: string[];
    },
  ];
  execution_interrupted: [
    {
      promptId: string;
      nodeId?: string;
      nodeType?: string;
      executed?: string[];
    },
  ];
  preview: [
    {
      promptId?: string;
      nodeId?: string;
      mimeType: string;
      data: Buffer;
      metadata?: Record<string, unknown>;
    },
  ];
  text_output: [{ promptId?: string; nodeId: string; text: string; sourceTruncated?: boolean }];
  feature_flags: [Record<string, unknown>];
}

export class ComfyWsMonitor extends EventEmitter {
  private readonly clientId: string;
  private httpUrl: string;
  private allowRemote: boolean;
  private apiWs = false;
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private pongTimeoutTimer: NodeJS.Timeout | null = null;
  private closedExplicitly = false;
  private connected = false;
  private reconnecting = false;
  private hasEverConnected = false;
  private reconnectAttempt = 0;
  private maxReconnectDelayMs: number;
  private heartbeatIntervalMs: number;
  private handshakeTimeoutMs: number;
  private pongTimeoutMs: number;
  private supportsPong = false;
  private lastActivityAtMs = 0;
  private queueRemaining = 0;
  private lastEventAt?: string;
  private lastError?: string;
  private serverFeatures?: Record<string, unknown>;
  private runningIds = new Set<string>();
  private runningRevision = 0;
  private unambiguous(): string | undefined {
    return this.runningIds.size === 1
      ? this.runningIds.values().next().value
      : undefined;
  }
  private finishPrompt(id: string) {
    if (!id) return;
    this.runningRevision++;
    this.runningIds.delete(id);
  }
  syncRunningIds(ids: string[]): void {
    this.runningRevision++;
    this.runningIds.clear();
    for (const id of ids) {
      if (id) this.runningIds.add(id);
    }
  }

  /** A reconnect's HTTP snapshot may seed identity only if its socket and
   * running-state revision survived the round trip unchanged. */
  async refreshRunningIds(load: () => Promise<string[]>): Promise<void> {
    const socket = this.ws;
    const revision = this.runningRevision;
    if (!socket || !this.connected) return;
    const ids = await load();
    if (socket === this.ws && this.connected && revision === this.runningRevision)
      this.syncRunningIds(ids);
  }
  async ready(timeoutMs = 5000, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.connected) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(t);
        this.off("open", done);
        signal?.removeEventListener("abort", aborted);
      };
      const done = () => {
        cleanup();
        resolve();
      };
      const aborted = () => {
        cleanup();
        reject(signal?.reason);
      };
      const t = setTimeout(() => {
        cleanup();
        reject(new Error("WebSocket not ready; no workflow was submitted."));
      }, timeoutMs);
      this.once("open", done);
      signal?.addEventListener("abort", aborted, { once: true });
      this.start();
    });
  }

  constructor(
    options: {
      httpUrl?: string;
      allowRemote?: boolean;
      clientId?: string;
      maxReconnectDelayMs?: number;
      heartbeatIntervalMs?: number;
      handshakeTimeoutMs?: number;
      pongTimeoutMs?: number;
    } = {},
  ) {
    super();
    this.clientId = options.clientId || randomUUID();
    this.allowRemote = options.allowRemote ?? false;
    this.httpUrl = assertAllowedComfyUrl(
      options.httpUrl || "http://127.0.0.1:8188",
      this.allowRemote,
    );
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 15000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 25000;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 5000;
    this.pongTimeoutMs = options.pongTimeoutMs ?? 10000;
  }

  getClientId(): string {
    return this.clientId;
  }

  getStatus(): WsStatusSnapshot {
    return {
      connected: this.connected,
      reconnecting: this.reconnecting,
      url: this.buildWsUrl(),
      clientId: this.clientId,
      queueRemaining: this.queueRemaining,
      lastEventAt: this.lastEventAt,
      lastError: this.lastError,
      reconnectAttempt: this.reconnectAttempt,
      serverFeatures: this.serverFeatures,
    };
  }

  setEndpoint(httpUrl: string, allowRemote = this.allowRemote): void {
    const nextUrl = assertAllowedComfyUrl(httpUrl, allowRemote);
    this.allowRemote = allowRemote;
    if (nextUrl === this.httpUrl && (this.connected || this.ws)) {
      return;
    }
    if (nextUrl !== this.httpUrl) this.emit("endpoint_changing");
    this.httpUrl = nextUrl;
    if (!this.closedExplicitly) {
      this.reconnectNow();
    }
  }

  private buildWsUrl(): string {
    const parsed = new URL(this.httpUrl);
    const proto = parsed.protocol === "https:" ? "wss:" : "ws:";
    const basePath =
      parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    const route = this.apiWs ? "/api/ws" : "/ws";
    return `${proto}//${parsed.host}${basePath}${route}?clientId=${encodeURIComponent(this.clientId)}`;
  }

  start(): void {
    this.closedExplicitly = false;
    if (this.ws || this.reconnectTimer) return;
    this.openSocket();
  }

  reconnectNow(): void {
    this.closedExplicitly = false;
    this.clearReconnectTimer();
    this.teardownSocket();
    this.reconnectAttempt = 0;
    this.apiWs = false;
    this.openSocket();
  }

  stop(): void {
    this.emit("stopped");
    this.closedExplicitly = true;
    this.reconnecting = false;
    this.clearReconnectTimer();
    this.teardownSocket();
    this.connected = false;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearHeartbeatTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pongTimeoutTimer) {
      clearTimeout(this.pongTimeoutTimer);
      this.pongTimeoutTimer = null;
    }
  }

  private startHeartbeat(sock: WebSocket): void {
    this.clearHeartbeatTimers();
    if (this.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== sock || sock.readyState !== WebSocket.OPEN) return;
      try {
        sock.ping();
      } catch {
        return;
      }
      if (this.pongTimeoutTimer) clearTimeout(this.pongTimeoutTimer);
      const pingSentAt = Date.now();
      this.pongTimeoutTimer = setTimeout(() => {
        this.pongTimeoutTimer = null;
        if (this.ws !== sock || sock.readyState !== WebSocket.OPEN) return;
        // Terminate silent dead connections if server supports pong OR zero messages arrived since ping
        if (this.supportsPong || this.lastActivityAtMs < pingSentAt) {
          logger.warn("ws-monitor", "WebSocket heartbeat timeout; terminating stale socket");
          try {
            sock.terminate();
          } catch {
            sock.close();
          }
        }
      }, this.pongTimeoutMs);
      this.pongTimeoutTimer.unref?.();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private teardownSocket(): void {
    this.clearHeartbeatTimers();
    this.connected = false;
    this.runningIds.clear();
    this.queueRemaining = 0;
    this.serverFeatures = undefined;
    this.lastEventAt = undefined;
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      sock.removeAllListeners();
      sock.on("error", () => {});
      try {
        if (sock.readyState === WebSocket.CONNECTING) {
          sock.terminate();
        } else {
          sock.close();
        }
      } catch {
        // ignore close errors
      }
    }
  }

  private openSocket(): void {
    if (this.closedExplicitly) return;
    this.teardownSocket();

    const wsUrl = this.buildWsUrl();
    logger.debug("ws-monitor", `Connecting to ${wsUrl}`);

    let sock: WebSocket;
    try {
      sock = new WebSocket(wsUrl, {
        followRedirects: false,
        handshakeTimeout: this.handshakeTimeoutMs,
        maxPayload: MAX_WS_MESSAGE_BYTES,
      });
      sock.binaryType = "arraybuffer";
    } catch (err: any) {
      this.lastError = err?.message || String(err);
      this.scheduleReconnect();
      return;
    }

    this.ws = sock;
    let rejectedStatus: number | undefined;

    sock.on("unexpected-response", (_request, response) => {
      rejectedStatus = response.statusCode;
      if (this.ws !== sock) {
        response.destroy();
        return;
      }
      if (!this.apiWs && !new URL(this.httpUrl).pathname.endsWith("/api") &&
          (rejectedStatus === 404 || rejectedStatus === 405)) {
        // Some reverse proxies expose only the official /api/* aliases.
        // Never follow redirects or retry authorization failures at another route.
        this.apiWs = true;
        this.openSocket();
      } else {
        sock.terminate();
      }
      response.destroy();
    });

    sock.on("open", () => {
      if (this.ws !== sock) return;
      const wasReconnect = this.hasEverConnected;
      this.hasEverConnected = true;
      this.connected = true;
      this.reconnecting = false;
      this.reconnectAttempt = 0;
      this.supportsPong = false;
      this.lastActivityAtMs = Date.now();
      this.lastError = undefined;
      this.lastEventAt = new Date().toISOString();

      // Negotiate preview metadata support per ComfyUI feature_flags protocol
      try {
        sock.send(
          JSON.stringify({
            type: "feature_flags",
            data: {
              supports_preview_metadata: true,
              supports_progress_text_metadata: true,
              max_upload_size: 100 * 1024 * 1024,
            },
          }),
        );
      } catch {
        // older servers ignore or don't support client messages
      }

      this.startHeartbeat(sock);

      logger.info(
        "ws-monitor",
        wasReconnect ? "WebSocket reconnected" : "WebSocket connected",
        {
          url: wsUrl,
        },
      );
      this.emit("open");
      if (wasReconnect) {
        this.emit("reconnected");
      } else {
        this.emit("initial_open");
      }
    });

    sock.on("pong", () => {
      if (this.ws !== sock) return;
      this.supportsPong = true;
      this.lastActivityAtMs = Date.now();
      if (this.pongTimeoutTimer) {
        clearTimeout(this.pongTimeoutTimer);
        this.pongTimeoutTimer = null;
      }
    });

    sock.on("message", (data, isBinary) => {
      if (this.ws !== sock) return;
      this.lastActivityAtMs = Date.now();
      this.lastEventAt = new Date().toISOString();
      if (this.pongTimeoutTimer) {
        clearTimeout(this.pongTimeoutTimer);
        this.pongTimeoutTimer = null;
      }
      if (!isBinary) {
        const text = typeof data === "string"
          ? data
          : Buffer.isBuffer(data)
            ? data.toString("utf8")
            : Array.isArray(data)
              ? Buffer.concat(data).toString("utf8")
              : Buffer.from(data).toString("utf8");
        this.handleTextMessage(text);
      } else if (Buffer.isBuffer(data)) {
        this.handleBinaryMessage(data);
      } else if (data instanceof ArrayBuffer) {
        this.handleBinaryMessage(Buffer.from(data));
      } else if (Array.isArray(data)) {
        this.handleBinaryMessage(Buffer.concat(data));
      } else {
        this.handleBinaryMessage(Buffer.from(data as any));
      }
    });

    sock.on("error", (err) => {
      if (this.ws !== sock) return;
      this.lastError = rejectedStatus === undefined
        ? err?.message || `WebSocket error connecting to ${wsUrl}`
        : `Unexpected server response: ${rejectedStatus}`;
      logger.warn("ws-monitor", this.lastError);
    });

    sock.on("close", (code, reasonBuf) => {
      if (this.ws !== sock) return;
      const reason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString("utf8") : String(reasonBuf || "");
      const wasConnected = this.connected;
      this.clearHeartbeatTimers();
      this.connected = false;
      this.runningIds.clear();
      this.queueRemaining = 0;
      this.serverFeatures = undefined;
      this.ws = null;
      this.emit("close", { code, reason });
      if (!this.closedExplicitly) {
        if (wasConnected) {
          logger.warn(
            "ws-monitor",
            `WebSocket disconnected (code=${code}), scheduling reconnect`,
          );
        }
        this.scheduleReconnect();
      }
    });
  }

  private scheduleReconnect(): void {
    if (this.closedExplicitly || this.reconnectTimer) return;
    this.reconnecting = true;
    const delay = Math.min(
      500 * Math.pow(2, this.reconnectAttempt),
      this.maxReconnectDelayMs,
    );
    this.reconnectAttempt += 1;
    logger.debug(
      "ws-monitor",
      `Scheduling reconnect attempt ${this.reconnectAttempt} in ${delay}ms`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  private handleTextMessage(raw: string): void {
    let msg: { type?: string; data?: any };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const type = msg?.type;
    const data = msg?.data ?? {};

    switch (type) {
      case "feature_flags":
        if (data && typeof data === "object" && !Array.isArray(data)) {
          this.serverFeatures = data;
          this.emit("feature_flags", data);
        }
        break;

      case "status": {
        const remaining = Number(data?.status?.exec_info?.queue_remaining ?? 0);
        this.queueRemaining = Number.isFinite(remaining) ? remaining : 0;
        this.emit("status", {
          queueRemaining: this.queueRemaining,
          sid: typeof data?.sid === "string" ? data.sid : undefined,
        });
        break;
      }

      case "execution_start": {
        const promptId = String(data.prompt_id || "");
        if (promptId) {
          this.runningRevision++;
          this.runningIds.add(promptId);
          this.emit("execution_start", {
            promptId,
            timestamp:
              typeof data.timestamp === "number" ? data.timestamp : undefined,
          });
        }
        break;
      }

      case "execution_cached": {
        const promptId = String(data.prompt_id || "");
        if (promptId) {
          this.emit("execution_cached", {
            promptId,
            nodes: Array.isArray(data.nodes) ? data.nodes.map(String) : [],
            timestamp:
              typeof data.timestamp === "number" ? data.timestamp : undefined,
          });
        }
        break;
      }

      case "executing": {
        const promptId =
          typeof data.prompt_id === "string"
            ? data.prompt_id
            : this.unambiguous();
        const nodeId =
          data.node === null || data.node === undefined
            ? null
            : String(data.node);
        if (promptId && nodeId === null) {
          this.finishPrompt(promptId);
        } else if (promptId && nodeId !== null) {
          this.runningRevision++;
          this.runningIds.add(promptId);
        }
        this.emit("executing", {
          promptId,
          nodeId,
          displayNodeId:
            typeof data.display_node === "string"
              ? data.display_node
              : undefined,
        });
        break;
      }

      case "progress": {
        const promptId =
          typeof data.prompt_id === "string"
            ? data.prompt_id
            : this.unambiguous();
        const value = Number(data.value ?? 0), max = Number(data.max ?? 0);
        if (!Number.isFinite(value) || !Number.isFinite(max) || value < 0 || max < 0)
          break;
        this.emit("progress", {
          promptId,
          nodeId: data.node !== undefined ? String(data.node) : undefined,
          value,
          max,
        });
        break;
      }

      case "progress_state": {
        const promptId = String(data.prompt_id || this.unambiguous() || "");
        if (promptId && data.nodes && typeof data.nodes === "object") {
          this.emit("progress_state", { promptId, nodes: data.nodes });
        }
        break;
      }

      case "executed": {
        const promptId = String(data.prompt_id || this.unambiguous() || "");
        if (promptId) {
          this.emit("executed", {
            promptId,
            nodeId: String(data.node ?? ""),
            displayNodeId:
              typeof data.display_node === "string"
                ? data.display_node
                : undefined,
            output: (data.output && typeof data.output === "object"
              ? data.output
              : {}) as Record<string, unknown>,
          });
        }
        break;
      }

      case "execution_success": {
        const promptId = String(data.prompt_id || this.unambiguous() || "");
        this.finishPrompt(promptId);
        if (promptId) {
          this.emit("execution_success", {
            promptId,
            timestamp:
              typeof data.timestamp === "number" ? data.timestamp : undefined,
          });
        }
        break;
      }

      case "execution_error": {
        const promptId = String(data.prompt_id || this.unambiguous() || "");
        this.finishPrompt(promptId);
        if (promptId) {
          this.emit("execution_error", {
            promptId,
            nodeId:
              data.node_id !== undefined ? String(data.node_id) : undefined,
            nodeType:
              typeof data.node_type === "string" ? data.node_type : undefined,
            exceptionMessage:
              typeof data.exception_message === "string"
                ? data.exception_message
                : undefined,
            exceptionType:
              typeof data.exception_type === "string"
                ? data.exception_type
                : undefined,
            traceback: Array.isArray(data.traceback)
              ? data.traceback.map(String)
              : undefined,
          });
        }
        break;
      }

      case "execution_interrupted": {
        const promptId = String(data.prompt_id || this.unambiguous() || "");
        this.finishPrompt(promptId);
        if (promptId) {
          this.emit("execution_interrupted", {
            promptId,
            nodeId:
              data.node_id !== undefined ? String(data.node_id) : undefined,
            nodeType:
              typeof data.node_type === "string" ? data.node_type : undefined,
            executed: Array.isArray(data.executed)
              ? data.executed.map(String)
              : undefined,
          });
        }
        break;
      }

      default:
        break;
    }
  }

  private handleBinaryMessage(buf: Buffer): void {
    if (buf.length < 8) return;
    const eventType = buf.readUInt32BE(0);

    if (eventType === BINARY_PREVIEW_IMAGE) {
      const imageType = buf.readUInt32BE(4);
      const mimeType = imageType === 2 ? "image/png" : "image/jpeg";
      const data = buf.subarray(8);
      if (data.length > 0) {
        this.emit("preview", {
          promptId: this.unambiguous(),
          mimeType,
          data,
        });
      }
      return;
    }

    if (eventType === BINARY_TEXT) {
      let promptId: string | undefined;
      let nodeOffset = 4;
      if (this.serverFeatures?.supports_progress_text_metadata === true) {
        const prompt = readBinaryId(buf, nodeOffset, 128);
        if (!prompt || !promptIdPattern.test(prompt.value)) return;
        promptId = prompt.value;
        nodeOffset = prompt.end;
      } else {
        // Old packets only contain the node ID and cannot disambiguate jobs.
        promptId = this.unambiguous();
      }
      if (!promptId) return;
      const node = readBinaryId(buf, nodeOffset, 240);
      if (!node || !isTextOutputNodeId(node.value)) return;
      // A queued new-format packet can arrive before the feature reply.
      // Its second length and ID distinguish it from ordinary legacy text.
      if (nodeOffset === 4 && readBinaryId(buf, node.end, 240)) return;
      const start = node.end;
      const end = Math.min(buf.length, start + MAX_BINARY_TEXT_READ_BYTES);
      const sourceTruncated = end < buf.length;
      const text = new TextDecoder("utf8", { ignoreBOM: true }).decode(buf.subarray(start, end), { stream: sourceTruncated });
      this.emit("text_output", {
        promptId, nodeId: node.value, text, sourceTruncated,
      });
      return;
    }

    if (eventType === BINARY_PREVIEW_IMAGE_WITH_METADATA) {
      const metaLen = buf.readUInt32BE(4);
      if (buf.length < 8 + metaLen) return;
      let metadata: Record<string, unknown> = {};
      try {
        metadata = JSON.parse(
          buf.subarray(8, 8 + metaLen).toString("utf8"),
        ) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata))
        return;
      const data = buf.subarray(8 + metaLen);
      const rawType = String(
        metadata.image_type || metadata.mime_type || "image/jpeg",
      ).toLowerCase();
      const mimeType =
        rawType === "png" || rawType === "2" || rawType === "image/png"
          ? "image/png"
          : rawType.startsWith("image/")
            ? rawType
            : "image/jpeg";
      if (
        !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
          mimeType,
        )
      )
        return;
      const promptId =
        typeof metadata.prompt_id === "string"
          ? metadata.prompt_id
          : this.unambiguous();
      const nodeId =
        typeof metadata.display_node_id === "string"
          ? metadata.display_node_id
          : typeof metadata.node_id === "string"
            ? metadata.node_id
            : undefined;
      if (data.length > 0) {
        this.emit("preview", {
          promptId,
          nodeId,
          mimeType,
          data,
          metadata,
        });
      }
    }
  }
}
