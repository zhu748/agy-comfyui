import { createRequire as __agyCreateRequire } from 'node:module'; const require = __agyCreateRequire(import.meta.url);

// src/sidecar/main.ts
import { execFile } from "node:child_process";
import fs5 from "node:fs";
import path6 from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

// src/comfyui/client.ts
import { randomUUID } from "node:crypto";
import path3 from "node:path";

// src/config/paths.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
var POINTER_DIR = path.join(os.homedir(), ".gemini", "agy-comfyui");
var POINTER_FILE = path.join(POINTER_DIR, "runtime-dir.json");
function resolveDataDir(preferredDir) {
  const candidates = [
    preferredDir,
    process.env.AGY_COMFYUI_DATA_DIR,
    process.env.AGY_COMFYUI_PLUGIN_DATA,
    process.env.PLUGIN_DATA
  ];
  for (const candidate of candidates) {
    const cleaned = candidate?.trim();
    if (cleaned && !cleaned.includes("${PLUGIN_DATA}")) {
      return path.resolve(cleaned);
    }
  }
  try {
    if (fs.existsSync(POINTER_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(POINTER_FILE, "utf8"));
      if (parsed.dataDir && typeof parsed.dataDir === "string") {
        return path.resolve(parsed.dataDir);
      }
    }
  } catch {
  }
  return path.join(os.homedir(), ".gemini", "agy-comfyui", "data");
}
function recordRuntimePointer(dataDir) {
  if (process.env.AGY_COMFYUI_NO_POINTER === "1") return;
  try {
    fs.mkdirSync(POINTER_DIR, { recursive: true });
    atomicWriteJson(POINTER_FILE, {
      dataDir: path.resolve(dataDir),
      updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
      pid: process.pid
    });
  } catch {
  }
}
function getRuntimePaths(dataDir = resolveDataDir()) {
  const root = path.resolve(dataDir);
  return {
    dataDir: root,
    storeFile: path.join(root, "store.json"),
    workflowsDir: path.join(root, "workflows"),
    skillsDir: path.join(root, "skills"),
    outputsDir: path.join(root, "outputs"),
    previewsDir: path.join(root, "previews"),
    tmpDir: path.join(root, "tmp"),
    sidecarStateFile: path.join(root, "sidecar-state.json")
  };
}
function ensureRuntimeDirs(paths) {
  for (const dir of [
    paths.dataDir,
    paths.workflowsDir,
    paths.skillsDir,
    paths.outputsDir,
    paths.previewsDir,
    paths.tmpDir
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
function atomicWriteFile(targetPath, data) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, targetPath);
}
function atomicWriteJson(targetPath, value) {
  atomicWriteFile(targetPath, JSON.stringify(value, null, 2));
}
function isWithinDir(baseDir, candidatePath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedBase, resolvedCandidate);
  return rel === "" || !rel.startsWith("..") && !path.isAbsolute(rel);
}
function sanitizeSlug(input, fallback = "workflow") {
  const cleaned = input.trim().toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return cleaned || fallback;
}
function getExtensionForMime(mimeType) {
  const lower = mimeType.toLowerCase().split(";")[0].trim();
  const map = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "audio/wav": ".wav",
    "audio/mpeg": ".mp3",
    "audio/flac": ".flac",
    "audio/ogg": ".ogg"
  };
  return map[lower] || ".bin";
}
function guessMimeType(filename) {
  const ext = path.extname(filename).toLowerCase();
  const map = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".flac": "audio/flac",
    ".ogg": "audio/ogg",
    ".json": "application/json"
  };
  return map[ext] || "application/octet-stream";
}
function guessMediaKind(filename) {
  const mime = guessMimeType(filename);
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "unknown";
}

// src/comfyui/discovery.ts
import fs2 from "node:fs";
import os2 from "node:os";
import path2 from "node:path";
var LOOPBACK_HOSTS = /* @__PURE__ */ new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
var COMMON_PORTS = [8188, 8e3, 8189, 8190];
function normalizeBaseUrl(rawUrl) {
  const trimmed = rawUrl.trim();
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const parsed = new URL(withProto);
  return `${parsed.protocol}//${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "")}`;
}
function assertAllowedComfyUrl(rawUrl, allowRemote = false) {
  const normalized = normalizeBaseUrl(rawUrl);
  const parsed = new URL(normalized);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol "${parsed.protocol}" for ComfyUI URL. Only http/https allowed.`);
  }
  if (!allowRemote && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `SecurityError: Refusing non-loopback ComfyUI URL "${normalized}" while allowRemote is false.`
    );
  }
  return normalized;
}
function getPortLockDirs() {
  const dirs = [];
  if (process.env.COMFY_PORT_LOCK_DIR) {
    dirs.push(path2.resolve(process.env.COMFY_PORT_LOCK_DIR));
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path2.join(os2.homedir(), "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA || path2.join(os2.homedir(), "AppData", "Local");
    dirs.push(path2.join(appData, "Comfy Desktop", "port-locks"));
    dirs.push(path2.join(localAppData, "Comfy Desktop", "port-locks"));
  } else if (process.platform === "darwin") {
    dirs.push(path2.join(os2.homedir(), "Library", "Application Support", "Comfy Desktop", "port-locks"));
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || path2.join(os2.homedir(), ".config");
    dirs.push(path2.join(xdg, "Comfy Desktop", "port-locks"));
  }
  return Array.from(new Set(dirs));
}
function isPidAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}
function readPortLocks(lockDirs = getPortLockDirs()) {
  const results = [];
  for (const dir of lockDirs) {
    if (!fs2.existsSync(dir)) continue;
    let entries = [];
    try {
      entries = fs2.readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of entries) {
      const match = /^port-(\d+)\.json$/i.exec(file);
      if (!match) continue;
      const port = Number(match[1]);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
      const filePath = path2.join(dir, file);
      try {
        const raw = JSON.parse(fs2.readFileSync(filePath, "utf8"));
        const pid = typeof raw.pid === "number" ? raw.pid : void 0;
        if (pid !== void 0 && !isPidAlive(pid)) {
          continue;
        }
        results.push({
          port,
          pid,
          installationName: typeof raw.installationName === "string" ? raw.installationName : void 0,
          timestamp: typeof raw.timestamp === "number" ? raw.timestamp : void 0,
          filePath
        });
      } catch {
      }
    }
  }
  results.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
  return results;
}
async function probeComfyEndpoint(url, timeoutMs = 1500) {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const cleanUrl = normalizeBaseUrl(url);
    const res = await fetch(`${cleanUrl}/system_stats`, {
      method: "GET",
      signal: controller.signal
    });
    if (res.ok) {
      return { reachable: true, latencyMs: Date.now() - start };
    }
    const qRes = await fetch(`${cleanUrl}/queue`, {
      method: "GET",
      signal: controller.signal
    });
    if (qRes.ok) {
      return { reachable: true, latencyMs: Date.now() - start };
    }
    return { reachable: false, error: `HTTP ${res.status}` };
  } catch (err) {
    return { reachable: false, error: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}
async function discoverComfyEndpoints(options = {}) {
  const timeoutMs = options.timeoutMs ?? 1200;
  const allowRemote = options.allowRemote ?? false;
  const candidates = [];
  const seenUrls = /* @__PURE__ */ new Set();
  const pushCandidate = (rawUrl, source, meta = {}) => {
    if (!rawUrl) return;
    try {
      const safeUrl = assertAllowedComfyUrl(rawUrl, allowRemote);
      if (seenUrls.has(safeUrl)) return;
      seenUrls.add(safeUrl);
      candidates.push({
        url: safeUrl,
        source,
        pid: meta.pid,
        installationName: meta.installationName,
        timestamp: meta.timestamp
      });
    } catch {
    }
  };
  pushCandidate(process.env.COMFYUI_URL || process.env.COMFY_URL, "env");
  for (const lock of readPortLocks(options.lockDirs)) {
    pushCandidate(`http://127.0.0.1:${lock.port}`, "port_lock", lock);
  }
  if (options.preferredUrl) {
    pushCandidate(options.preferredUrl, "manual");
  }
  for (const port of COMMON_PORTS) {
    pushCandidate(`http://127.0.0.1:${port}`, "probe");
  }
  const probed = await Promise.all(
    candidates.map(async (c) => {
      const probe = await probeComfyEndpoint(c.url, timeoutMs);
      const parsed = new URL(c.url);
      const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
      return {
        url: c.url,
        source: c.source,
        port,
        ...c.pid !== void 0 ? { pid: c.pid } : {},
        ...c.installationName ? { installationName: c.installationName } : {},
        ...c.timestamp !== void 0 ? { timestamp: c.timestamp } : {},
        reachable: probe.reachable,
        ...probe.latencyMs !== void 0 ? { latencyMs: probe.latencyMs } : {},
        ...probe.error ? { error: probe.error } : {}
      };
    })
  );
  return probed;
}
async function selectBestComfyEndpoint(options = {}) {
  const candidates = await discoverComfyEndpoints(options);
  const reachable = candidates.filter((c) => c.reachable);
  const priority = {
    port_lock: 0,
    env: 1,
    manual: 2,
    probe: 3
  };
  reachable.sort((a, b) => priority[a.source] - priority[b.source]);
  return {
    selected: reachable[0],
    candidates
  };
}

// src/comfyui/client.ts
var ComfyClientError = class extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
    this.name = "ComfyClientError";
  }
};
var ComfyClient = class {
  baseUrl;
  allowRemote;
  apiPrefix = "";
  constructor(baseUrl = "http://127.0.0.1:8188", allowRemote = false) {
    this.allowRemote = allowRemote;
    this.baseUrl = assertAllowedComfyUrl(baseUrl, allowRemote);
  }
  getBaseUrl() {
    return this.baseUrl;
  }
  setEndpoint(baseUrl, allowRemote = this.allowRemote) {
    this.allowRemote = allowRemote;
    this.baseUrl = assertAllowedComfyUrl(baseUrl, allowRemote);
    this.apiPrefix = "";
  }
  buildUrl(route) {
    const cleanRoute = route.startsWith("/") ? route : `/${route}`;
    return `${this.baseUrl}${this.apiPrefix}${cleanRoute}`;
  }
  async requestRaw(route, init = {}, timeoutMs = 15e3, allowApiPrefixFallback = true) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    try {
      const url = this.buildUrl(route);
      const res = await fetch(url, { ...init, signal });
      if (res.status === 404 && allowApiPrefixFallback && !this.apiPrefix && !route.startsWith("/api/")) {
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
  async requestJson(route, init = {}, timeoutMs = 15e3) {
    const res = await this.requestRaw(route, init, timeoutMs);
    const text = await res.text();
    let parsed = text;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
    }
    if (!res.ok) {
      throw new ComfyClientError(
        `ComfyUI HTTP ${res.status} on ${route}: ${typeof parsed === "string" ? parsed : JSON.stringify(parsed)}`,
        res.status,
        parsed
      );
    }
    return parsed;
  }
  async getSystemStats() {
    return this.requestJson("/system_stats");
  }
  async getFeatures() {
    try {
      return await this.requestJson("/features", {}, 5e3);
    } catch {
      return {};
    }
  }
  async getObjectInfo(nodeType) {
    const route = nodeType ? `/object_info/${encodeURIComponent(nodeType)}` : "/object_info";
    return this.requestJson(route, {}, 3e4);
  }
  async getModelTypes() {
    return this.requestJson("/models");
  }
  async getModels(folder) {
    return this.requestJson(`/models/${encodeURIComponent(folder)}`);
  }
  async getQueue() {
    return this.requestJson("/queue");
  }
  async getHistory(promptId) {
    const route = promptId ? `/history/${encodeURIComponent(promptId)}` : "/history";
    return this.requestJson(route);
  }
  async getJobs(limit = 50) {
    const q = new URLSearchParams({ limit: String(limit) });
    const res = await this.requestRaw(`/api/jobs?${q.toString()}`, {}, 8e3, false);
    if (!res.ok) {
      throw new ComfyClientError(`HTTP ${res.status}`, res.status);
    }
    return res.json();
  }
  async queuePrompt(prompt, options) {
    const promptId = options.promptId || randomUUID();
    const payload = {
      prompt,
      client_id: options.clientId,
      prompt_id: promptId
    };
    if (options.extraData) {
      payload.extra_data = options.extraData;
    }
    const res = await this.requestJson("/prompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (res.node_errors && Object.keys(res.node_errors).length > 0) {
      throw new ComfyClientError(
        `ComfyUI prompt validation failed: ${JSON.stringify(res.node_errors)}`,
        400,
        res
      );
    }
    return {
      ...res,
      prompt_id: res.prompt_id || promptId
    };
  }
  /**
   * Cancels only the target promptId safely:
   * - If present in pending queue, removes that specific item from queue_pending.
   * - If actively executing, interrupts with { prompt_id }.
   */
  async cancelPrompt(promptId) {
    const queue = await this.getQueue();
    const pendingMatch = queue.queue_pending?.find((item) => item?.[1] === promptId);
    if (pendingMatch) {
      await this.requestJson("/queue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ delete: [promptId] })
      });
      return { action: "deleted_pending" };
    }
    const runningMatch = queue.queue_running?.find((item) => item?.[1] === promptId);
    if (runningMatch) {
      await this.requestJson("/interrupt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt_id: promptId })
      });
      return { action: "interrupted_running" };
    }
    return { action: "not_found" };
  }
  async clearPendingQueue() {
    await this.requestJson("/queue", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clear: true })
    });
  }
  async interruptActive(promptId) {
    await this.requestJson("/interrupt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(promptId ? { prompt_id: promptId } : {})
    });
  }
  async freeMemory(unloadModels = true, freeMemory = true) {
    await this.requestJson("/free", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ unload_models: unloadModels, free_memory: freeMemory })
    });
  }
  async uploadMedia(buffer, filename, options = {}) {
    const cleanName = path3.basename(filename);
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
      body: form
    });
    const text = await res.text();
    if (!res.ok) {
      throw new ComfyClientError(`Upload failed HTTP ${res.status}: ${text}`, res.status, text);
    }
    return JSON.parse(text);
  }
  async viewMedia(ref) {
    const params = new URLSearchParams({
      filename: ref.filename,
      subfolder: ref.subfolder || "",
      type: ref.type || "output"
    });
    const res = await this.requestRaw(`/view?${params.toString()}`, { method: "GET" }, 3e4);
    if (!res.ok) {
      throw new ComfyClientError(`View failed HTTP ${res.status} for ${ref.filename}`, res.status);
    }
    const arrayBuf = await res.arrayBuffer();
    const headerMime = res.headers.get("content-type")?.split(";")[0]?.trim();
    return {
      buffer: Buffer.from(arrayBuf),
      mimeType: headerMime || guessMimeType(ref.filename)
    };
  }
  async listUserDataWorkflows() {
    const v2 = await this.requestRaw("/api/v2/userdata?path=workflows", { method: "GET" }, 8e3, false);
    if (v2.ok) {
      const data = await v2.json();
      if (Array.isArray(data)) {
        return data.map((item) => typeof item === "string" ? item : item.path || item.name || "").filter((n) => n.endsWith(".json"));
      }
    }
    const v1 = await this.requestRaw("/api/userdata?dir=workflows", { method: "GET" }, 8e3, false);
    if (v1.ok) {
      const data = await v1.json();
      if (Array.isArray(data)) {
        return data.filter((n) => typeof n === "string" && n.endsWith(".json"));
      }
    }
    return [];
  }
  async getUserDataFile(relPath) {
    const encoded = encodeURIComponent(relPath);
    const res = await this.requestRaw(`/api/userdata/${encoded}`, { method: "GET" }, 1e4, false);
    if (!res.ok) {
      throw new ComfyClientError(`Failed to read userdata ${relPath}: HTTP ${res.status}`, res.status);
    }
    return res.text();
  }
};

// src/comfyui/ws-monitor.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { EventEmitter } from "node:events";

// src/shared/logger.ts
var MAX_LOG_ENTRIES = 300;
var PluginLogger = class {
  entries = [];
  debugEnabled = false;
  stderrOutput = true;
  setDebug(enabled) {
    this.debugEnabled = enabled;
  }
  setStderrOutput(enabled) {
    this.stderrOutput = enabled;
  }
  push(level, scope, message, data) {
    if (level === "debug" && !this.debugEnabled) {
      return;
    }
    const entry = {
      ts: (/* @__PURE__ */ new Date()).toISOString(),
      level,
      scope,
      message,
      ...data !== void 0 ? { data } : {}
    };
    this.entries.push(entry);
    if (this.entries.length > MAX_LOG_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_LOG_ENTRIES);
    }
    if (this.stderrOutput) {
      const suffix = data !== void 0 ? ` ${safeStringify(data)}` : "";
      process.stderr.write(`[${entry.ts}] [${level.toUpperCase()}] [${scope}] ${message}${suffix}
`);
    }
  }
  debug(scope, message, data) {
    this.push("debug", scope, message, data);
  }
  info(scope, message, data) {
    this.push("info", scope, message, data);
  }
  warn(scope, message, data) {
    this.push("warn", scope, message, data);
  }
  error(scope, message, data) {
    this.push("error", scope, message, data);
  }
  getEntries(limit = 100) {
    if (limit <= 0) return [];
    return this.entries.slice(-limit);
  }
  clear() {
    this.entries = [];
  }
};
function safeStringify(value) {
  try {
    if (value instanceof Error) {
      return JSON.stringify({ name: value.name, message: value.message });
    }
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
var logger = new PluginLogger();

// src/comfyui/ws-monitor.ts
var BINARY_PREVIEW_IMAGE = 1;
var BINARY_TEXT = 3;
var BINARY_PREVIEW_IMAGE_WITH_METADATA = 4;
var ComfyWsMonitor = class extends EventEmitter {
  clientId;
  httpUrl;
  allowRemote;
  ws = null;
  reconnectTimer = null;
  closedExplicitly = false;
  connected = false;
  reconnecting = false;
  hasEverConnected = false;
  reconnectAttempt = 0;
  maxReconnectDelayMs;
  queueRemaining = 0;
  lastEventAt;
  lastError;
  serverFeatures;
  activePromptId;
  constructor(options = {}) {
    super();
    this.clientId = options.clientId || randomUUID2();
    this.allowRemote = options.allowRemote ?? false;
    this.httpUrl = assertAllowedComfyUrl(options.httpUrl || "http://127.0.0.1:8188", this.allowRemote);
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 15e3;
  }
  getClientId() {
    return this.clientId;
  }
  getStatus() {
    return {
      connected: this.connected,
      reconnecting: this.reconnecting,
      url: this.buildWsUrl(),
      clientId: this.clientId,
      queueRemaining: this.queueRemaining,
      lastEventAt: this.lastEventAt,
      lastError: this.lastError,
      reconnectAttempt: this.reconnectAttempt,
      serverFeatures: this.serverFeatures
    };
  }
  setEndpoint(httpUrl, allowRemote = this.allowRemote) {
    const nextUrl = assertAllowedComfyUrl(httpUrl, allowRemote);
    this.allowRemote = allowRemote;
    if (nextUrl === this.httpUrl && (this.connected || this.ws)) {
      return;
    }
    this.httpUrl = nextUrl;
    if (!this.closedExplicitly) {
      this.reconnectNow();
    }
  }
  buildWsUrl() {
    const parsed = new URL(this.httpUrl);
    const proto = parsed.protocol === "https:" ? "wss:" : "ws:";
    const basePath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    return `${proto}//${parsed.host}${basePath}/ws?clientId=${encodeURIComponent(this.clientId)}`;
  }
  start() {
    this.closedExplicitly = false;
    this.clearReconnectTimer();
    this.openSocket();
  }
  reconnectNow() {
    this.closedExplicitly = false;
    this.clearReconnectTimer();
    this.teardownSocket();
    this.reconnectAttempt = 0;
    this.openSocket();
  }
  stop() {
    this.closedExplicitly = true;
    this.reconnecting = false;
    this.clearReconnectTimer();
    this.teardownSocket();
    this.connected = false;
  }
  clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
  teardownSocket() {
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        sock.close();
      } catch {
      }
    }
  }
  openSocket() {
    if (this.closedExplicitly) return;
    this.teardownSocket();
    const wsUrl = this.buildWsUrl();
    logger.debug("ws-monitor", `Connecting to ${wsUrl}`);
    let sock;
    try {
      sock = new WebSocket(wsUrl);
      sock.binaryType = "arraybuffer";
    } catch (err) {
      this.lastError = err?.message || String(err);
      this.scheduleReconnect();
      return;
    }
    this.ws = sock;
    sock.onopen = () => {
      if (this.ws !== sock) return;
      const wasReconnect = this.hasEverConnected;
      this.hasEverConnected = true;
      this.connected = true;
      this.reconnecting = false;
      this.reconnectAttempt = 0;
      this.lastError = void 0;
      this.lastEventAt = (/* @__PURE__ */ new Date()).toISOString();
      try {
        sock.send(
          JSON.stringify({
            type: "feature_flags",
            data: {
              supports_preview_metadata: true,
              max_upload_size: 100 * 1024 * 1024
            }
          })
        );
      } catch {
      }
      logger.info("ws-monitor", wasReconnect ? "WebSocket reconnected" : "WebSocket connected", {
        url: wsUrl
      });
      this.emit("open");
      if (wasReconnect) {
        this.emit("reconnected");
      }
    };
    sock.onmessage = (event) => {
      if (this.ws !== sock) return;
      this.lastEventAt = (/* @__PURE__ */ new Date()).toISOString();
      if (typeof event.data === "string") {
        this.handleTextMessage(event.data);
      } else if (event.data instanceof ArrayBuffer) {
        this.handleBinaryMessage(Buffer.from(event.data));
      } else if (ArrayBuffer.isView(event.data)) {
        this.handleBinaryMessage(
          Buffer.from(event.data.buffer, event.data.byteOffset, event.data.byteLength)
        );
      }
    };
    sock.onerror = () => {
      if (this.ws !== sock) return;
      this.lastError = `WebSocket error connecting to ${wsUrl}`;
      logger.warn("ws-monitor", this.lastError);
    };
    sock.onclose = (ev) => {
      if (this.ws !== sock) return;
      const wasConnected = this.connected;
      this.connected = false;
      this.ws = null;
      this.emit("close", { code: ev.code, reason: ev.reason });
      if (!this.closedExplicitly) {
        if (wasConnected) {
          logger.warn("ws-monitor", `WebSocket disconnected (code=${ev.code}), scheduling reconnect`);
        }
        this.scheduleReconnect();
      }
    };
  }
  scheduleReconnect() {
    if (this.closedExplicitly || this.reconnectTimer) return;
    this.reconnecting = true;
    const delay = Math.min(500 * Math.pow(2, this.reconnectAttempt), this.maxReconnectDelayMs);
    this.reconnectAttempt += 1;
    logger.debug("ws-monitor", `Scheduling reconnect attempt ${this.reconnectAttempt} in ${delay}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }
  handleTextMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const type = msg?.type;
    const data = msg?.data ?? {};
    switch (type) {
      case "feature_flags":
        this.serverFeatures = data;
        this.emit("feature_flags", data);
        break;
      case "status": {
        const remaining = Number(data?.status?.exec_info?.queue_remaining ?? 0);
        this.queueRemaining = Number.isFinite(remaining) ? remaining : 0;
        this.emit("status", {
          queueRemaining: this.queueRemaining,
          sid: typeof data?.sid === "string" ? data.sid : void 0
        });
        break;
      }
      case "execution_start": {
        const promptId = String(data.prompt_id || "");
        if (promptId) {
          this.activePromptId = promptId;
          this.emit("execution_start", {
            promptId,
            timestamp: typeof data.timestamp === "number" ? data.timestamp : void 0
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
            timestamp: typeof data.timestamp === "number" ? data.timestamp : void 0
          });
        }
        break;
      }
      case "executing": {
        const promptId = typeof data.prompt_id === "string" ? data.prompt_id : this.activePromptId;
        const nodeId = data.node === null || data.node === void 0 ? null : String(data.node);
        if (promptId && nodeId === null && this.activePromptId === promptId) {
          this.activePromptId = void 0;
        } else if (promptId && nodeId !== null) {
          this.activePromptId = promptId;
        }
        this.emit("executing", {
          promptId,
          nodeId,
          displayNodeId: typeof data.display_node === "string" ? data.display_node : void 0
        });
        break;
      }
      case "progress": {
        const promptId = typeof data.prompt_id === "string" ? data.prompt_id : this.activePromptId;
        this.emit("progress", {
          promptId,
          nodeId: data.node !== void 0 ? String(data.node) : void 0,
          value: Number(data.value ?? 0),
          max: Number(data.max ?? 0)
        });
        break;
      }
      case "progress_state": {
        const promptId = String(data.prompt_id || this.activePromptId || "");
        if (promptId && data.nodes && typeof data.nodes === "object") {
          this.emit("progress_state", { promptId, nodes: data.nodes });
        }
        break;
      }
      case "executed": {
        const promptId = String(data.prompt_id || this.activePromptId || "");
        if (promptId) {
          this.emit("executed", {
            promptId,
            nodeId: String(data.node ?? ""),
            displayNodeId: typeof data.display_node === "string" ? data.display_node : void 0,
            output: data.output && typeof data.output === "object" ? data.output : {}
          });
        }
        break;
      }
      case "execution_success": {
        const promptId = String(data.prompt_id || this.activePromptId || "");
        if (this.activePromptId === promptId) this.activePromptId = void 0;
        if (promptId) {
          this.emit("execution_success", {
            promptId,
            timestamp: typeof data.timestamp === "number" ? data.timestamp : void 0
          });
        }
        break;
      }
      case "execution_error": {
        const promptId = String(data.prompt_id || this.activePromptId || "");
        if (this.activePromptId === promptId) this.activePromptId = void 0;
        if (promptId) {
          this.emit("execution_error", {
            promptId,
            nodeId: data.node_id !== void 0 ? String(data.node_id) : void 0,
            nodeType: typeof data.node_type === "string" ? data.node_type : void 0,
            exceptionMessage: typeof data.exception_message === "string" ? data.exception_message : void 0,
            exceptionType: typeof data.exception_type === "string" ? data.exception_type : void 0,
            traceback: Array.isArray(data.traceback) ? data.traceback.map(String) : void 0
          });
        }
        break;
      }
      case "execution_interrupted": {
        const promptId = String(data.prompt_id || this.activePromptId || "");
        if (this.activePromptId === promptId) this.activePromptId = void 0;
        if (promptId) {
          this.emit("execution_interrupted", {
            promptId,
            nodeId: data.node_id !== void 0 ? String(data.node_id) : void 0,
            nodeType: typeof data.node_type === "string" ? data.node_type : void 0,
            executed: Array.isArray(data.executed) ? data.executed.map(String) : void 0
          });
        }
        break;
      }
      default:
        break;
    }
  }
  handleBinaryMessage(buf) {
    if (buf.length < 8) return;
    const eventType = buf.readUInt32BE(0);
    if (eventType === BINARY_PREVIEW_IMAGE) {
      const imageType = buf.readUInt32BE(4);
      const mimeType = imageType === 2 ? "image/png" : "image/jpeg";
      const data = buf.subarray(8);
      if (data.length > 0) {
        this.emit("preview", {
          promptId: this.activePromptId,
          mimeType,
          data
        });
      }
      return;
    }
    if (eventType === BINARY_TEXT) {
      const nodeIdLen = buf.readUInt32BE(4);
      if (buf.length < 8 + nodeIdLen) return;
      const nodeId = buf.subarray(8, 8 + nodeIdLen).toString("utf8");
      const text = buf.subarray(8 + nodeIdLen).toString("utf8");
      this.emit("text_output", { nodeId, text });
      return;
    }
    if (eventType === BINARY_PREVIEW_IMAGE_WITH_METADATA) {
      const metaLen = buf.readUInt32BE(4);
      if (buf.length < 8 + metaLen) return;
      let metadata = {};
      try {
        metadata = JSON.parse(buf.subarray(8, 8 + metaLen).toString("utf8"));
      } catch {
        metadata = {};
      }
      const data = buf.subarray(8 + metaLen);
      const rawType = String(metadata.image_type || metadata.mime_type || "image/jpeg").toLowerCase();
      const mimeType = rawType === "png" || rawType === "2" || rawType === "image/png" ? "image/png" : rawType.startsWith("image/") ? rawType : "image/jpeg";
      const promptId = typeof metadata.prompt_id === "string" ? metadata.prompt_id : this.activePromptId;
      const nodeId = typeof metadata.display_node_id === "string" ? metadata.display_node_id : typeof metadata.node_id === "string" ? metadata.node_id : void 0;
      if (data.length > 0) {
        this.emit("preview", {
          promptId,
          nodeId,
          mimeType,
          data,
          metadata
        });
      }
    }
  }
};

// src/jobs/job-manager.ts
import { randomUUID as randomUUID3 } from "node:crypto";
import { EventEmitter as EventEmitter2 } from "node:events";
import fs3 from "node:fs";
import path4 from "node:path";
var MAX_STEP_PREVIEW_BYTES = 1024 * 1024;
var JobManager = class extends EventEmitter2 {
  constructor(store, client, ws) {
    super();
    this.store = store;
    this.client = client;
    this.ws = ws;
    this.bindWsEvents();
  }
  waiters = /* @__PURE__ */ new Map();
  activeReconcilePromise = null;
  boundHandlers = false;
  externalExecution = null;
  getExternalExecution() {
    return this.externalExecution ? { ...this.externalExecution } : null;
  }
  async clearPendingQueue() {
    await this.client.clearPendingQueue();
    let count = 0;
    for (const job of this.store.listJobs({ status: "queued" })) {
      this.finalizeCanceled(job, "\u5DF2\u6E05\u7A7A\u7B49\u5F85\u961F\u5217");
      count += 1;
    }
    return { clearedQueuedJobs: count };
  }
  async interruptActive() {
    const runningJob = this.store.listJobs({ status: "running" })[0];
    if (runningJob) {
      await this.client.interruptActive(runningJob.promptId);
      this.finalizeCanceled(runningJob, "\u5DF2\u4E2D\u65AD\u5F53\u524D\u6267\u884C\u4EFB\u52A1");
      return { interruptedJobId: runningJob.id };
    }
    const extId = this.externalExecution?.promptId;
    await this.client.interruptActive(extId);
    this.externalExecution = null;
    return { ...extId ? { interruptedExternalPromptId: extId } : {} };
  }
  bindWsEvents() {
    if (this.boundHandlers) return;
    this.boundHandlers = true;
    this.ws.on("reconnected", () => {
      void this.reconcileActiveJobs().catch((err) => {
        logger.warn("job-manager", `Reconcile on reconnect failed: ${err?.message || err}`);
      });
    });
    this.ws.on("status", ({ queueRemaining }) => {
      if (queueRemaining === 0) {
        this.externalExecution = null;
      }
      this.emit("ws_status", { queueRemaining });
    });
    this.ws.on("execution_start", ({ promptId }) => {
      const job = this.store.getJobByPromptId(promptId);
      if (!job) {
        const now = (/* @__PURE__ */ new Date()).toISOString();
        this.externalExecution = {
          promptId,
          percent: null,
          label: "ComfyUI \u5916\u90E8\u4EFB\u52A1\u6267\u884C\u4E2D...",
          startedAt: now,
          updatedAt: now
        };
        return;
      }
      if (job.status === "queued" || job.status === "running") {
        job.status = "running";
        job.startedAt = job.startedAt || (/* @__PURE__ */ new Date()).toISOString();
        job.progress = {
          ...job.progress,
          label: "\u5F00\u59CB\u6267\u884C\u5DE5\u4F5C\u6D41...",
          queuePosition: 0
        };
        this.persistAndNotify(job);
      }
    });
    this.ws.on("execution_cached", ({ promptId, nodes }) => {
      const job = this.store.getJobByPromptId(promptId);
      if (!job) return;
      job.progress = {
        ...job.progress,
        cachedNodeCount: nodes.length,
        executedNodeCount: nodes.length
      };
      this.persistAndNotify(job);
    });
    this.ws.on("executing", ({ promptId, nodeId, displayNodeId }) => {
      if (!promptId) return;
      const job = this.store.getJobByPromptId(promptId);
      if (!job) {
        if (nodeId === null) {
          if (this.externalExecution?.promptId === promptId) this.externalExecution = null;
          return;
        }
        const now = (/* @__PURE__ */ new Date()).toISOString();
        const targetId2 = displayNodeId || nodeId;
        this.externalExecution = {
          promptId,
          currentNodeId: targetId2,
          percent: null,
          label: `ComfyUI \u5916\u90E8\u4EFB\u52A1 \xB7 Node #${targetId2}`,
          startedAt: this.externalExecution?.promptId === promptId && this.externalExecution?.startedAt || now,
          updatedAt: now
        };
        return;
      }
      if (isTerminal(job.status)) return;
      if (nodeId === null) {
        return;
      }
      const targetId = displayNodeId || nodeId;
      const nodeMeta = job.promptGraph?.[targetId] || job.promptGraph?.[nodeId];
      const nodeType = nodeMeta?.class_type ? String(nodeMeta.class_type) : void 0;
      const nodeTitle = typeof nodeMeta?._meta?.title === "string" && nodeMeta._meta.title || nodeType || `Node #${targetId}`;
      job.status = "running";
      job.startedAt = job.startedAt || (/* @__PURE__ */ new Date()).toISOString();
      const totalNodes = job.promptGraph ? Object.keys(job.promptGraph).length : job.progress.totalNodes;
      job.progress = {
        ...job.progress,
        currentNodeId: targetId,
        currentNodeTitle: nodeTitle,
        currentNodeType: nodeType,
        step: void 0,
        maxSteps: void 0,
        percent: null,
        isDeterminate: false,
        totalNodes,
        label: `\u6B63\u5728\u6267\u884C ${nodeTitle}`
      };
      this.persistAndNotify(job);
    });
    this.ws.on("progress", ({ promptId, nodeId, value, max }) => {
      if (!promptId) return;
      const job = this.store.getJobByPromptId(promptId);
      if (!job) {
        const now = (/* @__PURE__ */ new Date()).toISOString();
        const pct = max > 0 ? Math.min(100, Math.max(0, Math.round(value / max * 100))) : null;
        this.externalExecution = {
          promptId,
          currentNodeId: nodeId || this.externalExecution?.currentNodeId,
          step: value,
          maxSteps: max,
          percent: pct,
          label: max > 0 ? `ComfyUI \u5916\u90E8\u4EFB\u52A1 \xB7 ${value}/${max} Steps (${pct}%)` : "ComfyUI \u5916\u90E8\u4EFB\u52A1\u6267\u884C\u4E2D...",
          startedAt: this.externalExecution?.promptId === promptId && this.externalExecution?.startedAt || now,
          updatedAt: now
        };
        return;
      }
      if (isTerminal(job.status)) return;
      const targetId = nodeId || job.progress.currentNodeId;
      const nodeMeta = targetId ? job.promptGraph?.[targetId] : void 0;
      const nodeTitle = typeof nodeMeta?._meta?.title === "string" && nodeMeta._meta.title || (nodeMeta?.class_type ? String(nodeMeta.class_type) : void 0) || job.progress.currentNodeTitle || (targetId ? `Node #${targetId}` : "\u91C7\u6837\u4E2D");
      const determinate = max > 0;
      const percent = determinate ? Math.min(100, Math.max(0, Math.round(value / max * 100))) : null;
      job.status = "running";
      job.startedAt = job.startedAt || (/* @__PURE__ */ new Date()).toISOString();
      job.progress = {
        ...job.progress,
        currentNodeId: targetId,
        currentNodeTitle: nodeTitle,
        currentNodeType: nodeMeta?.class_type ? String(nodeMeta.class_type) : job.progress.currentNodeType,
        step: value,
        maxSteps: max,
        percent,
        isDeterminate: determinate,
        label: determinate ? `${nodeTitle} \xB7 ${value}/${max} Steps (${percent}%)` : `\u6B63\u5728\u6267\u884C ${nodeTitle}`
      };
      this.persistAndNotify(job);
    });
    this.ws.on("progress_state", ({ promptId, nodes }) => {
      const job = this.store.getJobByPromptId(promptId);
      if (!job || isTerminal(job.status)) return;
      const mapped = {};
      let finishedCount = 0;
      const entries = Object.entries(nodes);
      for (const [id, s] of entries) {
        mapped[id] = {
          value: s.value,
          max: s.max,
          state: s.state,
          displayNodeId: s.display_node_id,
          realNodeId: s.real_node_id
        };
        if (s.state === "finished") finishedCount += 1;
      }
      job.progress = {
        ...job.progress,
        nodeStates: mapped,
        executedNodeCount: finishedCount,
        totalNodes: entries.length || job.progress.totalNodes
      };
      this.persistAndNotify(job);
    });
    this.ws.on("executed", ({ promptId, nodeId, output }) => {
      const job = this.store.getJobByPromptId(promptId);
      if (!job || isTerminal(job.status)) return;
      const refs = extractMediaRefsFromOutputMap({ [nodeId]: output });
      if (refs.length > 0) {
        logger.debug("job-manager", `Incremental executed output on job ${job.id}: ${refs.length} files`);
      }
    });
    this.ws.on("preview", ({ promptId, nodeId, mimeType, data }) => {
      if (!promptId || data.length === 0 || data.length > MAX_STEP_PREVIEW_BYTES) return;
      const job = this.store.getJobByPromptId(promptId);
      if (!job || isTerminal(job.status)) return;
      const dataUrl = `data:${mimeType};base64,${data.toString("base64")}`;
      job.preview = {
        nodeId: nodeId || job.progress.currentNodeId,
        mimeType,
        dataUrl,
        promptId,
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      try {
        const previewPath = path4.join(
          this.store.paths.previewsDir,
          `${job.id}${getExtensionForMime(mimeType)}`
        );
        fs3.writeFileSync(previewPath, data);
      } catch {
      }
      this.persistAndNotify(job);
    });
    this.ws.on("execution_success", ({ promptId }) => {
      if (this.externalExecution?.promptId === promptId) {
        this.externalExecution = null;
      }
      void this.handlePromptSuccess(promptId).catch((err) => {
        logger.error("job-manager", `handlePromptSuccess error for ${promptId}: ${err?.message || err}`);
      });
    });
    this.ws.on("execution_error", (ev) => {
      if (this.externalExecution?.promptId === ev.promptId) {
        this.externalExecution = null;
      }
      const job = this.store.getJobByPromptId(ev.promptId);
      if (!job || isTerminal(job.status)) return;
      this.finalizeError(job, {
        message: ev.exceptionMessage || "ComfyUI execution error",
        nodeId: ev.nodeId,
        nodeType: ev.nodeType,
        exceptionType: ev.exceptionType,
        traceback: ev.traceback
      });
    });
    this.ws.on("execution_interrupted", (ev) => {
      if (this.externalExecution?.promptId === ev.promptId) {
        this.externalExecution = null;
      }
      const job = this.store.getJobByPromptId(ev.promptId);
      if (!job || isTerminal(job.status)) return;
      this.finalizeCanceled(job, "ComfyUI execution interrupted");
    });
  }
  async submitWorkflow(opts) {
    if (!this.ws.getStatus().connected) {
      this.ws.start();
    }
    const promptId = randomUUID3();
    const clientId = this.ws.getClientId();
    const jobId = `job_${Date.now().toString(36)}_${randomUUID3().slice(0, 6)}`;
    const totalNodes = Object.keys(opts.prompt).length;
    const job = {
      id: jobId,
      promptId,
      clientId,
      conversationId: opts.conversationId,
      workflowId: opts.workflowId,
      workflowName: opts.workflowName,
      mode: opts.mode,
      status: "queued",
      progress: {
        percent: 0,
        isDeterminate: false,
        label: "\u7B49\u5F85 GPU / \u6392\u961F\u4E2D...",
        totalNodes
      },
      paramsUsed: opts.paramsUsed,
      promptGraph: opts.prompt,
      outputs: [],
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      requeuedFromJobId: opts.requeuedFromJobId
    };
    this.store.saveJob(job);
    this.emit("job_updated", job);
    try {
      const res = await this.client.queuePrompt(opts.prompt, {
        clientId,
        promptId,
        extraData: {
          agy_job_id: jobId,
          ...opts.conversationId ? { agy_conversation_id: opts.conversationId } : {}
        }
      });
      if (typeof res.number === "number" && job.status === "queued") {
        job.progress.queuePosition = res.number;
        this.store.saveJob(job);
      }
      return job;
    } catch (err) {
      this.finalizeError(job, {
        message: err?.message || String(err)
      });
      throw err;
    }
  }
  async waitForJob(jobId, options = {}) {
    const existing = this.store.getJob(jobId);
    if (!existing) {
      throw new Error(`Job "${jobId}" not found.`);
    }
    if (isTerminal(existing.status)) {
      return existing;
    }
    const timeoutMs = options.timeoutMs ?? this.store.getSettings().defaultTimeoutSec * 1e3;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let reconcileSafetyTimer = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (reconcileSafetyTimer) clearTimeout(reconcileSafetyTimer);
        this.off("job_updated", onProgressListener);
        const set = this.waiters.get(jobId);
        if (set) {
          set.delete(onDoneListener);
          if (set.size === 0) this.waiters.delete(jobId);
        }
        options.signal?.removeEventListener("abort", onAbort);
      };
      const onProgressListener = (updated) => {
        if (updated.id !== jobId) return;
        options.onProgress?.(updated);
      };
      const onDoneListener = (doneJob) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(doneJob);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`Wait aborted for job ${jobId} (the ComfyUI task may still run in background).`));
      };
      if (!this.waiters.has(jobId)) {
        this.waiters.set(jobId, /* @__PURE__ */ new Set());
      }
      this.waiters.get(jobId).add(onDoneListener);
      this.on("job_updated", onProgressListener);
      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(
            new Error(
              `Timed out waiting ${Math.round(timeoutMs / 1e3)}s for job ${jobId}; task continues in background.`
            )
          );
        }, timeoutMs);
      }
      reconcileSafetyTimer = setTimeout(() => {
        void this.reconcileSingleJob(jobId);
      }, 150);
    });
  }
  async cancelJob(jobId) {
    const job = this.store.getJob(jobId);
    if (!job) {
      throw new Error(`Job "${jobId}" not found.`);
    }
    if (isTerminal(job.status)) {
      return job;
    }
    const res = await this.client.cancelPrompt(job.promptId);
    logger.info("job-manager", `Canceled job ${job.id} (${res.action})`);
    this.finalizeCanceled(job, `Canceled (${res.action})`);
    return job;
  }
  async retryJob(jobId, overrideConversationId) {
    const prev = this.store.getJob(jobId);
    if (!prev) {
      throw new Error(`Job "${jobId}" not found.`);
    }
    if (!prev.promptGraph) {
      throw new Error(`Job "${jobId}" has no stored promptGraph to retry.`);
    }
    return this.submitWorkflow({
      prompt: structuredClone(prev.promptGraph),
      workflowId: prev.workflowId,
      workflowName: prev.workflowName,
      mode: prev.mode,
      conversationId: overrideConversationId || prev.conversationId,
      paramsUsed: prev.paramsUsed,
      requeuedFromJobId: prev.id
    });
  }
  async reconcileActiveJobs() {
    if (this.activeReconcilePromise) {
      return this.activeReconcilePromise;
    }
    this.activeReconcilePromise = (async () => {
      const activeJobs = this.store.listJobs().filter((j) => j.status === "queued" || j.status === "running");
      if (activeJobs.length === 0) return;
      let queue;
      try {
        queue = await this.client.getQueue();
      } catch {
        return;
      }
      const runningIds = new Set((queue.queue_running || []).map((q) => String(q?.[1] || "")));
      const pendingOrder = /* @__PURE__ */ new Map();
      (queue.queue_pending || []).forEach((q, idx) => {
        if (q?.[1]) pendingOrder.set(String(q[1]), idx + 1);
      });
      for (const job of activeJobs) {
        if (runningIds.has(job.promptId)) {
          if (job.status !== "running") {
            job.status = "running";
            job.startedAt = job.startedAt || (/* @__PURE__ */ new Date()).toISOString();
            job.progress = { ...job.progress, queuePosition: 0, label: "\u6267\u884C\u6062\u590D\u4E2D..." };
            this.persistAndNotify(job);
          }
          continue;
        }
        if (pendingOrder.has(job.promptId)) {
          const pos = pendingOrder.get(job.promptId);
          if (job.status !== "queued" || job.progress.queuePosition !== pos) {
            job.status = "queued";
            job.progress = { ...job.progress, queuePosition: pos, label: `\u6392\u961F\u4E2D (\u7B2C ${pos} \u4F4D)` };
            this.persistAndNotify(job);
          }
          continue;
        }
        await this.reconcileSingleJob(job.id);
      }
    })();
    try {
      await this.activeReconcilePromise;
    } finally {
      this.activeReconcilePromise = null;
    }
  }
  async reconcileSingleJob(jobId) {
    const job = this.store.getJob(jobId);
    if (!job || isTerminal(job.status)) return;
    try {
      const history = await this.client.getHistory(job.promptId);
      const entry = history?.[job.promptId];
      if (!entry) return;
      const statusStr = String(entry?.status?.status_str || "");
      if (statusStr === "error") {
        const msgs = Array.isArray(entry?.status?.messages) ? entry.status.messages : [];
        const errTuple = msgs.find((m) => Array.isArray(m) && m[0] === "execution_error");
        const errPayload = errTuple?.[1] || {};
        this.finalizeError(job, {
          message: String(errPayload.exception_message || "Execution failed (from history)"),
          nodeId: errPayload.node_id ? String(errPayload.node_id) : void 0,
          nodeType: errPayload.node_type ? String(errPayload.node_type) : void 0,
          exceptionType: errPayload.exception_type ? String(errPayload.exception_type) : void 0
        });
        return;
      }
      if (entry?.status?.completed || entry?.outputs) {
        await this.handlePromptSuccess(job.promptId, entry);
      }
    } catch {
    }
  }
  async handlePromptSuccess(promptId, preloadedHistoryEntry) {
    const job = this.store.getJobByPromptId(promptId);
    if (!job || isTerminal(job.status)) return;
    let entry = preloadedHistoryEntry;
    if (!entry) {
      try {
        const hist = await this.client.getHistory(promptId);
        entry = hist?.[promptId];
      } catch (err) {
        logger.warn("job-manager", `Failed to fetch /history/${promptId}: ${err?.message || err}`);
      }
    }
    const refs = entry?.outputs ? extractMediaRefsFromOutputMap(entry.outputs) : [];
    const savedOutputs = [];
    const jobOutputDir = path4.join(this.store.paths.outputsDir, job.id);
    fs3.mkdirSync(jobOutputDir, { recursive: true });
    const modelSummary = inferModelSummary(job.promptGraph);
    for (let idx = 0; idx < refs.length; idx += 1) {
      const ref = refs[idx];
      let localPath;
      let mimeType = guessMimeType(ref.filename);
      let sizeBytes;
      try {
        const fetched = await this.client.viewMedia(ref);
        mimeType = fetched.mimeType || mimeType;
        sizeBytes = fetched.buffer.length;
        const safeName = path4.basename(ref.filename).replace(/[^\w.\-()]+/g, "_");
        const destName = refs.length > 1 ? `${String(idx + 1).padStart(2, "0")}_${safeName}` : safeName;
        localPath = path4.join(jobOutputDir, destName);
        fs3.writeFileSync(localPath, fetched.buffer);
      } catch (err) {
        logger.warn("job-manager", `Could not download media ${ref.filename}: ${err?.message || err}`);
      }
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const mediaItem = {
        ...ref,
        id: `asset_${job.id}_${idx + 1}`,
        kind: ref.kind || guessMediaKind(ref.filename),
        mimeType,
        sizeBytes,
        localPath,
        createdAt: now
      };
      savedOutputs.push(mediaItem);
      const assetRecord = {
        ...mediaItem,
        jobId: job.id,
        promptId: job.promptId,
        workflowId: job.workflowId,
        workflowName: job.workflowName,
        paramsSummary: job.paramsUsed,
        modelSummary,
        conversationId: job.conversationId
      };
      this.store.saveAsset(assetRecord);
    }
    const completedAt = (/* @__PURE__ */ new Date()).toISOString();
    const startMs = Date.parse(job.startedAt || job.createdAt);
    const durationMs = Math.max(0, Date.parse(completedAt) - startMs);
    job.status = "completed";
    job.completedAt = completedAt;
    job.durationMs = durationMs;
    job.outputs = savedOutputs;
    job.progress = {
      ...job.progress,
      percent: 100,
      isDeterminate: true,
      queuePosition: 0,
      label: `\u5DF2\u5B8C\u6210 \xB7 \u8017\u65F6 ${(durationMs / 1e3).toFixed(1)} \u79D2`
    };
    if (!job.notifiedAgent) {
      this.store.enqueueWakeup({
        jobId: job.id,
        promptId: job.promptId,
        conversationId: job.conversationId,
        workflowName: job.workflowName,
        status: "completed",
        createdAt: completedAt
      });
    }
    this.store.pruneOldJobs(120);
    this.persistAndNotify(job);
    this.resolveWaiters(job);
    this.emit("job_completed", job);
  }
  finalizeError(job, error) {
    const completedAt = (/* @__PURE__ */ new Date()).toISOString();
    const startMs = Date.parse(job.startedAt || job.createdAt);
    job.status = "failed";
    job.completedAt = completedAt;
    job.durationMs = Math.max(0, Date.parse(completedAt) - startMs);
    job.error = error;
    job.progress = {
      ...job.progress,
      isDeterminate: false,
      label: `\u6267\u884C\u5931\u8D25: ${error?.message || "\u672A\u77E5\u9519\u8BEF"}`
    };
    if (!job.notifiedAgent) {
      this.store.enqueueWakeup({
        jobId: job.id,
        promptId: job.promptId,
        conversationId: job.conversationId,
        workflowName: job.workflowName,
        status: "failed",
        createdAt: completedAt
      });
    }
    this.persistAndNotify(job);
    this.resolveWaiters(job);
    this.emit("job_failed", job);
  }
  finalizeCanceled(job, reason) {
    const completedAt = (/* @__PURE__ */ new Date()).toISOString();
    const startMs = Date.parse(job.startedAt || job.createdAt);
    job.status = "canceled";
    job.completedAt = completedAt;
    job.durationMs = Math.max(0, Date.parse(completedAt) - startMs);
    job.progress = {
      ...job.progress,
      isDeterminate: false,
      label: reason
    };
    this.persistAndNotify(job);
    this.resolveWaiters(job);
    this.emit("job_canceled", job);
  }
  persistAndNotify(job) {
    this.store.saveJob(job);
    this.emit("job_updated", job);
  }
  resolveWaiters(job) {
    const set = this.waiters.get(job.id);
    if (!set) return;
    for (const cb of Array.from(set)) {
      try {
        cb(job);
      } catch {
      }
    }
  }
};
function isTerminal(status) {
  return status === "completed" || status === "failed" || status === "canceled";
}
function extractMediaRefsFromOutputMap(outputs) {
  const results = [];
  const seen = /* @__PURE__ */ new Set();
  for (const [nodeId, nodeOut] of Object.entries(outputs || {})) {
    if (!nodeOut || typeof nodeOut !== "object") continue;
    for (const field of ["images", "gifs", "videos", "audio", "audios"]) {
      const items = nodeOut[field];
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (!item || typeof item !== "object" || typeof item.filename !== "string") continue;
        const filename = String(item.filename);
        const subfolder = String(item.subfolder || "");
        const type = item.type || "output";
        const key = `${type}/${subfolder}/${filename}`;
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({
          filename,
          subfolder,
          type,
          nodeId,
          kind: guessMediaKind(filename),
          format: typeof item.format === "string" ? item.format : void 0
        });
      }
    }
  }
  return results;
}
function inferModelSummary(promptGraph) {
  if (!promptGraph) return void 0;
  const models = [];
  for (const node of Object.values(promptGraph)) {
    const inputs = node?.inputs || {};
    for (const key of ["ckpt_name", "unet_name", "diffusion_model"]) {
      if (typeof inputs[key] === "string" && inputs[key]) {
        models.push(path4.basename(inputs[key]));
      }
    }
  }
  return models.length > 0 ? Array.from(new Set(models)).join(", ") : void 0;
}

// src/store/store.ts
import fs4 from "node:fs";
import path5 from "node:path";
function createDefaultSettings(paths) {
  return {
    comfyUrl: process.env.COMFYUI_URL || "http://127.0.0.1:8188",
    autoDetect: true,
    allowRemote: false,
    extraAllowedDirs: [],
    outputArchiveDir: paths.outputsDir,
    defaultTimeoutSec: 300,
    language: "zh-CN",
    notifyMode: "none",
    autoWakeOriginalConversation: false,
    debugLogging: false,
    wsReconnectMaxDelayMs: 15e3
  };
}
var PluginStore = class {
  paths;
  state;
  lastLoadedMtimeMs = 0;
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
      pendingWakeups: []
    };
    this.load();
  }
  load() {
    if (!fs4.existsSync(this.paths.storeFile)) {
      this.save();
      return;
    }
    try {
      const stat = fs4.statSync(this.paths.storeFile);
      const raw = JSON.parse(fs4.readFileSync(this.paths.storeFile, "utf8"));
      const defaults = createDefaultSettings(this.paths);
      this.state = {
        version: 1,
        settings: {
          ...defaults,
          ...raw.settings || {},
          outputArchiveDir: raw.settings?.outputArchiveDir || defaults.outputArchiveDir
        },
        workflows: raw.workflows || {},
        jobs: raw.jobs || {},
        assets: raw.assets || {},
        pendingWakeups: Array.isArray(raw.pendingWakeups) ? raw.pendingWakeups : []
      };
      this.lastLoadedMtimeMs = stat.mtimeMs;
      logger.setDebug(this.state.settings.debugLogging);
    } catch (err) {
      logger.warn("store", `Failed to load store.json, keeping safe state: ${err?.message || err}`);
    }
  }
  syncIfModifiedExternally() {
    try {
      if (!fs4.existsSync(this.paths.storeFile)) return false;
      const stat = fs4.statSync(this.paths.storeFile);
      if (stat.mtimeMs > this.lastLoadedMtimeMs + 1) {
        this.load();
        return true;
      }
    } catch {
    }
    return false;
  }
  save() {
    ensureRuntimeDirs(this.paths);
    atomicWriteJson(this.paths.storeFile, this.state);
    try {
      this.lastLoadedMtimeMs = fs4.statSync(this.paths.storeFile).mtimeMs;
    } catch {
    }
  }
  getSettings() {
    return { ...this.state.settings };
  }
  updateSettings(patch) {
    const next = {
      ...this.state.settings,
      ...patch,
      extraAllowedDirs: Array.isArray(patch.extraAllowedDirs) ? patch.extraAllowedDirs : this.state.settings.extraAllowedDirs
    };
    this.state.settings = next;
    logger.setDebug(next.debugLogging);
    this.save();
    return { ...next };
  }
  getAuthorizedDirs() {
    const dirs = [
      this.paths.dataDir,
      this.paths.outputsDir,
      this.paths.workflowsDir,
      this.paths.skillsDir,
      this.paths.tmpDir,
      process.cwd(),
      ...this.state.settings.extraAllowedDirs
    ];
    if (this.state.settings.comfyOutputDir) dirs.push(this.state.settings.comfyOutputDir);
    if (this.state.settings.comfyWorkflowsDir) dirs.push(this.state.settings.comfyWorkflowsDir);
    if (this.state.settings.comfyModelsDir) dirs.push(this.state.settings.comfyModelsDir);
    return Array.from(new Set(dirs.filter(Boolean).map((d) => path5.resolve(d))));
  }
  // --- Workflows ---
  listWorkflows() {
    return Object.values(this.state.workflows).sort(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt)
    );
  }
  getWorkflow(idOrName) {
    if (this.state.workflows[idOrName]) {
      return this.state.workflows[idOrName];
    }
    const lower = idOrName.trim().toLowerCase();
    return Object.values(this.state.workflows).find(
      (w) => w.id.toLowerCase() === lower || w.name.toLowerCase() === lower
    );
  }
  resolveUniqueWorkflowId(desiredName) {
    const base = sanitizeSlug(desiredName, "workflow");
    if (!this.state.workflows[base] && !fs4.existsSync(path5.join(this.paths.workflowsDir, `${base}.json`))) {
      return base;
    }
    let idx = 2;
    while (this.state.workflows[`${base}-${idx}`] || fs4.existsSync(path5.join(this.paths.workflowsDir, `${base}-${idx}.json`))) {
      idx += 1;
    }
    return `${base}-${idx}`;
  }
  upsertWorkflow(record, options = {}) {
    const existing = this.state.workflows[record.id];
    const id = existing && !options.overwrite ? this.resolveUniqueWorkflowId(record.id) : record.id;
    const saved = { ...record, id };
    this.state.workflows[id] = saved;
    atomicWriteJson(path5.join(this.paths.workflowsDir, `${id}.json`), saved.rawWorkflow);
    this.save();
    return saved;
  }
  deleteWorkflow(id) {
    if (!this.state.workflows[id]) return false;
    delete this.state.workflows[id];
    const wfFile = path5.join(this.paths.workflowsDir, `${id}.json`);
    if (fs4.existsSync(wfFile)) {
      fs4.rmSync(wfFile, { force: true });
    }
    this.save();
    return true;
  }
  // --- Jobs ---
  listJobs(filter) {
    let jobs = Object.values(this.state.jobs);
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
  getJob(jobId) {
    return this.state.jobs[jobId];
  }
  getJobByPromptId(promptId) {
    return Object.values(this.state.jobs).find((j) => j.promptId === promptId);
  }
  saveJob(job) {
    this.state.jobs[job.id] = job;
    this.save();
  }
  /**
   * Prune old terminal jobs to keep store bounded while retaining recent history & all active jobs.
   */
  pruneOldJobs(keepTerminal = 120) {
    const jobs = Object.values(this.state.jobs);
    const terminal = jobs.filter((j) => j.status === "completed" || j.status === "failed" || j.status === "canceled").sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (terminal.length <= keepTerminal) return;
    for (const old of terminal.slice(keepTerminal)) {
      delete this.state.jobs[old.id];
    }
    this.save();
  }
  // --- Assets ---
  listAssets(filter) {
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
        (a) => a.filename.toLowerCase().includes(q) || a.workflowName.toLowerCase().includes(q) || (a.modelSummary || "").toLowerCase().includes(q) || JSON.stringify(a.paramsSummary || {}).toLowerCase().includes(q)
      );
    }
    list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (filter?.limit && filter.limit > 0) {
      list = list.slice(0, filter.limit);
    }
    return list;
  }
  getAsset(assetId) {
    return this.state.assets[assetId];
  }
  saveAsset(asset) {
    this.state.assets[asset.id] = asset;
    this.save();
  }
  deleteAsset(assetId, options) {
    if (!options.confirm) {
      throw new Error("Deletion refused: explicit confirm=true is required.");
    }
    const existing = this.state.assets[assetId];
    if (!existing) return false;
    if (options.deleteLocalFile && existing.localPath) {
      if (isWithinDir(this.paths.outputsDir, existing.localPath) && fs4.existsSync(existing.localPath)) {
        fs4.rmSync(existing.localPath, { force: true });
      }
    }
    delete this.state.assets[assetId];
    this.save();
    return true;
  }
  // --- Pending agent wakeups ---
  listPendingWakeups() {
    return [...this.state.pendingWakeups];
  }
  enqueueWakeup(entry) {
    const exists = this.state.pendingWakeups.some((w) => w.jobId === entry.jobId);
    if (exists) return;
    this.state.pendingWakeups.push(entry);
    this.save();
  }
  consumeWakeup(jobId) {
    const next = this.state.pendingWakeups.filter((w) => w.jobId !== jobId);
    if (next.length !== this.state.pendingWakeups.length) {
      this.state.pendingWakeups = next;
      this.save();
    }
  }
};

// src/sidecar/main.ts
var execFileAsync = promisify(execFile);
var ComfySidecarDaemon = class {
  store;
  client;
  ws;
  jobManager;
  agentApiBin;
  reconcileIntervalMs;
  pollTimer = null;
  notifiedJobIds = /* @__PURE__ */ new Set();
  stopped = false;
  constructor(options = {}) {
    this.store = new PluginStore(options.dataDir);
    const settings = this.store.getSettings();
    this.client = new ComfyClient(settings.comfyUrl, settings.allowRemote);
    this.ws = new ComfyWsMonitor({
      httpUrl: settings.comfyUrl,
      allowRemote: settings.allowRemote,
      maxReconnectDelayMs: settings.wsReconnectMaxDelayMs
    });
    this.jobManager = new JobManager(this.store, this.client, this.ws);
    this.agentApiBin = options.agentApiBin || process.env.AGY_COMFYUI_AGENTAPI_BIN || "agentapi";
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? 5e3;
    this.jobManager.on("job_completed", (job) => {
      void this.handleTerminalJob(job);
    });
    this.jobManager.on("job_failed", (job) => {
      void this.handleTerminalJob(job);
    });
  }
  async start() {
    this.stopped = false;
    const settings = this.store.getSettings();
    if (settings.autoDetect) {
      const discovered = await selectBestComfyEndpoint({
        preferredUrl: settings.comfyUrl,
        allowRemote: settings.allowRemote
      });
      if (discovered.selected) {
        this.client.setEndpoint(discovered.selected.url, settings.allowRemote);
        this.ws.setEndpoint(discovered.selected.url, settings.allowRemote);
      }
    }
    this.ws.start();
    await this.jobManager.reconcileActiveJobs().catch(() => {
    });
    this.writeHeartbeat();
    this.pollTimer = setInterval(() => {
      if (this.stopped) return;
      const changed = this.store.syncIfModifiedExternally();
      if (changed) {
        const nextSettings = this.store.getSettings();
        try {
          this.client.setEndpoint(nextSettings.comfyUrl, nextSettings.allowRemote);
          this.ws.setEndpoint(nextSettings.comfyUrl, nextSettings.allowRemote);
        } catch {
        }
        void this.jobManager.reconcileActiveJobs().catch(() => {
        });
      }
      this.writeHeartbeat();
    }, this.reconcileIntervalMs);
    logger.info("sidecar", "agy-comfyui background Sidecar started", {
      dataDir: this.store.paths.dataDir,
      url: this.client.getBaseUrl(),
      notifyMode: settings.notifyMode
    });
  }
  stop() {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.ws.stop();
    this.writeHeartbeat(false);
    logger.info("sidecar", "agy-comfyui Sidecar stopped gracefully");
  }
  async handleTerminalJob(job) {
    if (this.notifiedJobIds.has(job.id) || job.notifiedAgent) {
      return { dispatched: false, reason: "already_notified" };
    }
    this.notifiedJobIds.add(job.id);
    const settings = this.store.getSettings();
    const outputsText = job.outputs.map((o) => `- ${o.filename}${o.localPath ? ` (${o.localPath})` : ""}`).join("\n");
    const promptText = job.status === "completed" ? `[agy-comfyui \u5B8C\u6210\u901A\u77E5] \u4EFB\u52A1 ${job.id} (${job.workflowName}) \u5DF2\u751F\u6210\u5B8C\u6210\uFF0C\u8017\u65F6 ${((job.durationMs || 0) / 1e3).toFixed(1)} \u79D2\u3002
\u8F93\u51FA\u6587\u4EF6:
${outputsText || "(\u65E0\u8F93\u51FA\u6587\u4EF6)"}
\u8BF7\u5411\u7528\u6237\u5C55\u793A\u5E76\u7EE7\u7EED\u540E\u7EED\u5904\u7406\u3002` : `[agy-comfyui \u5F02\u5E38\u901A\u77E5] \u4EFB\u52A1 ${job.id} (${job.workflowName}) \u6267\u884C\u5931\u8D25: ${job.error?.message || "\u672A\u77E5\u9519\u8BEF"}\u3002\u8BF7\u6392\u67E5\u6216\u63D0\u793A\u7528\u6237\u3002`;
    if (settings.notifyMode === "none") {
      return { dispatched: false, reason: "notify_mode_none" };
    }
    if (settings.notifyMode === "sidecar_send_message") {
      if (!job.conversationId) {
        return { dispatched: false, reason: "missing_conversation_id" };
      }
      try {
        await execFileAsync(this.agentApiBin, ["send-message", job.conversationId, promptText], {
          timeout: 15e3
        });
        job.notifiedAgent = true;
        this.store.saveJob(job);
        this.store.consumeWakeup(job.id);
        return { dispatched: true, method: "send-message" };
      } catch (err) {
        logger.warn("sidecar", `agentapi send-message failed: ${err?.message || err}`);
        return { dispatched: false, reason: err?.message || "agentapi_error" };
      }
    }
    if (settings.notifyMode === "sidecar_new_conversation") {
      try {
        await execFileAsync(this.agentApiBin, ["new-conversation", promptText], {
          timeout: 15e3
        });
        job.notifiedAgent = true;
        this.store.saveJob(job);
        this.store.consumeWakeup(job.id);
        return { dispatched: true, method: "new-conversation" };
      } catch (err) {
        logger.warn("sidecar", `agentapi new-conversation failed: ${err?.message || err}`);
        return { dispatched: false, reason: err?.message || "agentapi_error" };
      }
    }
    return { dispatched: false, reason: "unsupported_notify_mode" };
  }
  writeHeartbeat(running = true) {
    try {
      const target = this.store.paths.sidecarStateFile;
      fs5.mkdirSync(path6.dirname(target), { recursive: true });
      atomicWriteJson(target, {
        running,
        pid: process.pid,
        updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
        ws: this.ws.getStatus()
      });
    } catch {
    }
  }
};
var isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  const daemon = new ComfySidecarDaemon();
  const handleExit = () => {
    daemon.stop();
    process.exit(0);
  };
  process.on("SIGINT", handleExit);
  process.on("SIGTERM", handleExit);
  void daemon.start().catch((err) => {
    logger.error("sidecar", `Sidecar failed to start: ${err?.stack || err}`);
    process.exit(1);
  });
}
export {
  ComfySidecarDaemon
};
