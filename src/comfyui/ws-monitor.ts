import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { logger } from "../shared/logger.js";
import { isTextOutputNodeId, TEXT_OUTPUT_LIMITS } from "../shared/text-output.js";
import type { WsStatusSnapshot } from "../shared/types.js";
import { assertAllowedComfyUrl } from "./discovery.js";
import { imageMime } from "../scoped/engine/transport.js";

// ComfyUI protocol.py BinaryEventTypes
const BINARY_PREVIEW_IMAGE = 1;
const BINARY_TEXT = 3;
const BINARY_PREVIEW_IMAGE_WITH_METADATA = 4;
const SOCKET_CLOSE_GRACE_MS = 750;
const MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_PREVIEW_METADATA_BYTES = 64 * 1024;
// A UTF-16 unit needs at most three UTF-8 bytes; leave room to detect a
// complete boundary and disclose that any undisclosed bytes existed.
const MAX_BINARY_TEXT_READ_BYTES = TEXT_OUTPUT_LIMITS.maxUnits * 3 + 4;
const promptIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const validNodeStates = new Set(["pending", "running", "finished", "error"]);
const booleanServerFeatures = [
  "supports_preview_metadata", "supports_progress_text_metadata",
  "supports_model_type_tags", "node_replacements", "assets",
] as const;

// This state is transferred in every Studio connection snapshot and written
// in every sidecar heartbeat. ComfyUI also echoes arbitrary deployment
// feature flags, which are neither protocol evidence nor connection telemetry.
function projectServerFeatures(data: Record<string, unknown>) {
  const features: Record<string, unknown> = {};
  for (const key of booleanServerFeatures) if (typeof data[key] === "boolean") features[key] = data[key];
  if (typeof data.max_upload_size === "number" && Number.isSafeInteger(data.max_upload_size) && data.max_upload_size > 0)
    features.max_upload_size = data.max_upload_size;
  if (typeof data.server_boot_id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(data.server_boot_id))
    features.server_boot_id = data.server_boot_id;
  return features;
}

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
  private retiringSocket: WebSocket | null = null;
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
  private observeRunningPrompt(id: string) {
    this.runningRevision++;
    this.runningIds.add(id);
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
      if (promptIdPattern.test(id)) this.runningIds.add(id);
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
        this.off("stopped", stopped);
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
      const stopped = () => {
        cleanup();
        reject(new Error("WebSocket stopped; no workflow was submitted."));
      };
      const t = setTimeout(() => {
        cleanup();
        reject(new Error("WebSocket not ready; no workflow was submitted."));
      }, timeoutMs);
      this.once("open", done);
      this.once("stopped", stopped);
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
      serverFeatures: this.serverFeatures ? { ...this.serverFeatures } : undefined,
    };
  }

  setEndpoint(httpUrl: string, allowRemote = this.allowRemote): void {
    const nextUrl = assertAllowedComfyUrl(httpUrl, allowRemote);
    this.allowRemote = allowRemote;
    if (nextUrl === this.httpUrl && (this.connected || this.ws)) {
      return;
    }
    if (nextUrl !== this.httpUrl) {
      this.emit("endpoint_changing");
      // A stopped monitor won't pass through reconnectNow(). Do not keep
      // the previous device's /api/ws fallback when it is next started.
      this.apiWs = false;
      this.lastError = undefined;
    }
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
    if (this.ws || this.retiringSocket || this.reconnectTimer) return;
    this.openSocket();
  }

  reconnectNow(): void {
    this.closedExplicitly = false;
    this.clearReconnectTimer();
    this.reconnecting = true;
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
      // Never replace an outstanding deadline on the next tick. In
      // particular, a shorter ping interval must not keep a silent socket
      // alive forever by continually moving its timeout.
      if (this.pongTimeoutTimer) return;
      try {
        sock.ping();
      } catch {
        return;
      }
      this.pongTimeoutTimer = setTimeout(() => {
        this.pongTimeoutTimer = null;
        if (this.ws !== sock || sock.readyState !== WebSocket.OPEN) return;
        // A pong or incoming application message clears this deadline.
        logger.warn("ws-monitor", "WebSocket heartbeat timeout; terminating stale socket");
        try {
          sock.terminate();
        } catch {
          sock.close();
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
    const sock = this.ws;
    if (!sock) return;
    this.ws = null;
    sock.removeAllListeners();
    sock.on("error", () => {});
    if (sock.readyState === WebSocket.CLOSED) return;

    // Stock ComfyUI keys its sockets by clientId. Opening the replacement
    // before the old handler closes lets that handler delete the *new*
    // routing entry. Retain the ID (in-flight jobs depend on it), but serialize
    // retiring the old transport and joining again.
    this.retiringSocket = sock;
    const timer = setTimeout(() => sock.terminate(), SOCKET_CLOSE_GRACE_MS);
    timer.unref();
    sock.once("close", () => {
      clearTimeout(timer);
      if (this.retiringSocket !== sock) return;
      this.retiringSocket = null;
      this.openSocket(); // A newer endpoint/start/stop decision wins.
    });
    if (sock.readyState === WebSocket.CONNECTING) sock.terminate();
    else sock.close();
  }

  private openSocket(): void {
    if (this.closedExplicitly || this.retiringSocket) return;
    this.teardownSocket();
    if (this.retiringSocket) return;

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
      const mime = response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
      const spaWithoutUpgrade = rejectedStatus === 200 &&
        (mime === "text/html" || mime === "application/xhtml+xml");
      if (!this.apiWs && !new URL(this.httpUrl).pathname.endsWith("/api") &&
          (rejectedStatus === 404 || rejectedStatus === 405 || spaWithoutUpgrade)) {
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
      if (this.pongTimeoutTimer) {
        clearTimeout(this.pongTimeoutTimer);
        this.pongTimeoutTimer = null;
      }
    });

    sock.on("message", (data, isBinary) => {
      if (this.ws !== sock) return;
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
    const data = msg?.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const explicitPrompt = Object.hasOwn(data, "prompt_id");
    const exactPrompt = typeof data.prompt_id === "string" && promptIdPattern.test(data.prompt_id)
      ? data.prompt_id as string : undefined;
    // Legacy frames can omit prompt_id; explicit but invalid values must
    // not be treated as evidence for whichever prompt happens to be running.
    const promptId = exactPrompt ?? (!explicitPrompt ? this.unambiguous() : undefined);
    const nodeId = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value)
      ? String(value) : isTextOutputNodeId(value) ? value : undefined;
    const nodeIds = (value: unknown) => Array.isArray(value)
      ? value.slice(0, 2500).map(nodeId).filter((id): id is string => id !== undefined) : [];
    const clip = (value: unknown, cap: number) => typeof value === "string" ? value.slice(0, cap) : undefined;
    const timestamp = typeof data.timestamp === "number" && Number.isFinite(data.timestamp) ? data.timestamp : undefined;

    // Legacy terminal errors can trigger a read-only exact-history check,
    // but must not set a durable outcome or store unbound error content.
    // Explicitly malformed prompt IDs were already excluded above.
    if ((type === "execution_error" || type === "execution_interrupted") && !exactPrompt && promptId) {
      this.finishPrompt(promptId);
      this.emit("executing", { promptId, nodeId: null });
      return;
    }

    switch (type) {
      case "feature_flags":
        this.serverFeatures = projectServerFeatures(data);
        this.emit("feature_flags", { ...this.serverFeatures });
        break;

      case "status": {
        const sid = typeof data.sid === "string" ? data.sid : undefined;
        if (sid && sid !== this.clientId) {
          this.lastError = "ComfyUI returned a different WebSocket client identifier.";
          this.ws?.terminate();
          return;
        }
        const remaining = data.status?.exec_info?.queue_remaining ?? data.exec_info?.queue_remaining;
        if (!Number.isSafeInteger(remaining) || remaining < 0) break;
        this.queueRemaining = remaining;
        // ComfyUI counts pending AND running prompts here. An empty queue
        // ends legacy attribution even if an individual terminal frame was
        // missed; it must also invalidate a queue snapshot still in flight.
        if (remaining === 0) this.syncRunningIds([]);
        this.emit("status", { queueRemaining: remaining, sid });
        break;
      }

      case "execution_start":
        if (exactPrompt) {
          this.observeRunningPrompt(exactPrompt);
          this.emit("execution_start", { promptId: exactPrompt, timestamp });
        }
        break;

      case "execution_cached":
        if (exactPrompt) this.emit("execution_cached", { promptId: exactPrompt, nodes: nodeIds(data.nodes), timestamp });
        break;

      case "executing": {
        // ComfyUI explicitly sends node:null at end. A missing or untyped
        // node must not become that terminal hint.
        const id = data.node === null ? null : nodeId(data.node);
        if (!promptId || id === undefined) break;
        if (id === null) this.finishPrompt(promptId);
        else this.observeRunningPrompt(promptId);
        this.emit("executing", { promptId, nodeId: id, displayNodeId: nodeId(data.display_node) });
        break;
      }

      case "progress": {
        const { value, max } = data;
        if (promptId && Number.isFinite(value) && Number.isFinite(max) && value >= 0 && max >= value) {
          // Progress may be the first frame after reconnect. A second exact
          // prompt makes older anonymous frames ambiguous, not owned by the
          // first prompt to send execution_start.
          if (exactPrompt && max > 0) this.observeRunningPrompt(exactPrompt);
          this.emit("progress", { promptId, nodeId: nodeId(data.node), value, max });
        }
        break;
      }

      case "progress_state": {
        if (!promptId || !data.nodes || typeof data.nodes !== "object" || Array.isArray(data.nodes)) break;
        const nodes: ComfyWsEventMap["progress_state"][0]["nodes"] = Object.create(null);
        let count = 0;
        let active = false;
        for (const id in data.nodes) {
          if (!Object.hasOwn(data.nodes, id)) continue;
          if (++count > 2500) break;
          const entry = data.nodes[id];
          if (!nodeId(id) || !entry || typeof entry !== "object" || Array.isArray(entry) ||
            (entry.prompt_id !== undefined && entry.prompt_id !== promptId) ||
            (entry.node_id !== undefined && nodeId(entry.node_id) !== id) ||
            !validNodeStates.has(entry.state) || !Number.isFinite(entry.value) ||
            !Number.isFinite(entry.max) || entry.value < 0 || entry.max < entry.value) continue;
          if (entry.state === "running") active = true;
          nodes[id] = { value: entry.value, max: entry.max, state: entry.state,
            display_node_id: nodeId(entry.display_node_id), real_node_id: nodeId(entry.real_node_id) };
        }
        if (exactPrompt && active) this.observeRunningPrompt(exactPrompt);
        if (Object.keys(nodes).length) this.emit("progress_state", { promptId, nodes });
        break;
      }

      case "executed": {
        const id = nodeId(data.node);
        if (promptId && id && data.output && typeof data.output === "object" && !Array.isArray(data.output))
          this.emit("executed", { promptId, nodeId: id, displayNodeId: nodeId(data.display_node), output: data.output });
        break;
      }

      case "execution_success":
        if (promptId) {
          this.finishPrompt(promptId);
          this.emit("execution_success", { promptId, timestamp });
        }
        break;

      case "execution_error":
        // Unlike success/end hints (verified against HTTP history), these
        // events can set durable terminal state. Never infer their owner
        // from another frame or an older queue snapshot.
        if (exactPrompt) {
          this.finishPrompt(exactPrompt);
          this.emit("execution_error", {
            promptId: exactPrompt,
            nodeId: nodeId(data.node_id),
            nodeType: clip(data.node_type, 160),
            exceptionMessage: clip(data.exception_message, 1600),
            exceptionType: clip(data.exception_type, 160),
            traceback: Array.isArray(data.traceback)
              ? data.traceback.slice(-24).filter((line: unknown): line is string => typeof line === "string").map((line: string) => line.slice(0, 400))
              : undefined,
          });
        }
        break;

      case "execution_interrupted":
        if (exactPrompt) {
          this.finishPrompt(exactPrompt);
          this.emit("execution_interrupted", {
            promptId: exactPrompt,
            nodeId: nodeId(data.node_id),
            nodeType: clip(data.node_type, 160),
            executed: Array.isArray(data.executed) ? nodeIds(data.executed) : undefined,
          });
        }
        break;

      default:
        break;
    }
  }

  private handleBinaryMessage(buf: Buffer): void {
    if (buf.length < 8) return;
    const eventType = buf.readUInt32BE(0);

    if (eventType === BINARY_PREVIEW_IMAGE) {
      const imageType = buf.readUInt32BE(4);
      const mimeType = imageType === 2 ? "image/png" : imageType === 1 ? "image/jpeg" : undefined;
      const promptId = this.unambiguous();
      const data = buf.subarray(8);
      if (promptId && mimeType && imageMime(data) === mimeType)
        this.emit("preview", { promptId, mimeType, data });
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
      if (!metaLen || metaLen > MAX_PREVIEW_METADATA_BYTES || buf.length <= 8 + metaLen) return;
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
      const declared = metadata.image_type ?? metadata.mime_type;
      const rawType = typeof declared === "string" ? declared.toLowerCase() : declared;
      const mimeType = rawType === "png" || rawType === "2" || rawType === 2 ? "image/png"
        : rawType === "jpeg" || rawType === "jpg" || rawType === "1" || rawType === 1 ? "image/jpeg"
        : rawType;
      // The official metadata frame carries its own identity; only the
      // genuinely legacy type-1 frame can fall back to observed running state.
      const promptId = metadata.prompt_id;
      if (typeof promptId !== "string" || !promptIdPattern.test(promptId) ||
        typeof mimeType !== "string" || imageMime(data) !== mimeType) return;
      const nodeId = isTextOutputNodeId(metadata.display_node_id) ? metadata.display_node_id
        : isTextOutputNodeId(metadata.node_id) ? metadata.node_id : undefined;
      this.emit("preview", { promptId, nodeId, mimeType, data, metadata });
    }
  }
}
