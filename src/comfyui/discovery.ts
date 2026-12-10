import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ComfyEndpointDiscovery } from "../shared/types.js";
import { hasComfySystemStats } from "./system-stats.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const COMMON_PORTS = [8188, 8000, 8189, 8190];
const MAX_PORT_LOCK_BYTES = 64 * 1024;

export interface PortLockInfo {
  port: number;
  pid?: number;
  installationName?: string;
  timestamp?: number;
  filePath: string;
}

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  const parsed = new URL(withProto);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    throw new Error(`Unsupported protocol "${parsed.protocol}" for ComfyUI URL. Only http/https allowed.`);
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    throw new Error("ComfyUI endpoint must not contain credentials, a query, or a fragment.");
  return `${parsed.protocol}//${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "")}`;
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(normalizeBaseUrl(rawUrl));
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function assertAllowedComfyUrl(
  rawUrl: string,
  allowRemote = false,
): string {
  const normalized = normalizeBaseUrl(rawUrl);
  const parsed = new URL(normalized);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported protocol "${parsed.protocol}" for ComfyUI URL. Only http/https allowed.`,
    );
  }
  if (!allowRemote && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `SecurityError: Refusing non-loopback ComfyUI URL "${normalized}" while allowRemote is false.`,
    );
  }
  return normalized;
}

export function getPortLockDirs(): string[] {
  const dirs: string[] = [];
  if (process.env.COMFY_PORT_LOCK_DIR) {
    dirs.push(path.resolve(process.env.COMFY_PORT_LOCK_DIR));
  }
  if (process.platform === "win32") {
    const appData =
      process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    const localAppData =
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    dirs.push(path.join(appData, "Comfy Desktop", "port-locks"));
    dirs.push(path.join(localAppData, "Comfy Desktop", "port-locks"));
  } else if (process.platform === "darwin") {
    dirs.push(
      path.join(
        os.homedir(),
        "Library",
        "Application Support",
        "Comfy Desktop",
        "port-locks",
      ),
    );
  } else if (process.platform === "linux") {
    // Current Comfy Desktop stores port locks in its XDG state directory.
    const state = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
    const current = path.join(state, "comfyui-desktop-2", "port-locks");
    const xdg =
      process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
    dirs.push(current);
    // Keep compatibility with pre-migration Desktop builds. Once the modern
    // directory exists, an abandoned legacy lock should not outrank current state.
    if (!fs.existsSync(current)) dirs.push(path.join(xdg, "Comfy Desktop", "port-locks"));
  }
  return Array.from(new Set(dirs));
}

export function isPidAlive(pid: number | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM means process exists but owned by another user; ESRCH means no such process
    return err?.code === "EPERM";
  }
}

export function readPortLocks(lockDirs = getPortLockDirs()): PortLockInfo[] {
  const results: PortLockInfo[] = [];

  for (const dir of lockDirs) {
    if (!fs.existsSync(dir)) continue;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const file = entry.name;
      const match = /^port-(\d+)\.json$/i.exec(file);
      if (!match) continue;
      const port = Number(match[1]);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;

      const filePath = path.join(dir, file);
      try {
        // These are tiny Desktop metadata files. Bound the actual read
        // instead of trusting a size check before a concurrent replacement.
        const flags = fs.constants.O_RDONLY | (process.platform === "win32" ? 0 :
          fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const fd = fs.openSync(filePath, flags);
        let raw: {
          pid?: unknown;
          installationName?: unknown;
          timestamp?: unknown;
        };
        try {
          const st = fs.fstatSync(fd);
          if (!st.isFile() || st.size > MAX_PORT_LOCK_BYTES) continue;
          const bytes = Buffer.allocUnsafe(MAX_PORT_LOCK_BYTES + 1);
          let read = 0;
          while (read < bytes.length) {
            const n = fs.readSync(fd, bytes, read, bytes.length - read, read);
            if (!n) break;
            read += n;
          }
          if (read > MAX_PORT_LOCK_BYTES) continue;
          raw = JSON.parse(bytes.toString("utf8", 0, read));
        } finally {
          fs.closeSync(fd);
        }
        const pid = typeof raw?.pid === "number" ? raw.pid : undefined;
        // A Desktop lock identifies a live process, not just a port with a filename.
        if (!isPidAlive(pid)) continue;
        results.push({
          port,
          pid,
          installationName:
            typeof raw.installationName === "string"
              ? raw.installationName
              : undefined,
          timestamp:
            typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp) ? raw.timestamp : undefined,
          filePath,
        });
      } catch {
        // ignore unreadable or malformed lock files
      }
    }
  }

  // Sort newest timestamp first
  results.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
  return results;
}

export async function probeComfyEndpoint(
  url: string,
  timeoutMs = 1500,
  signal?: AbortSignal,
): Promise<{ reachable: boolean; latencyMs?: number; error?: string }> {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const probeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    probeSignal.throwIfAborted();
    const cleanUrl = normalizeBaseUrl(url);
    // A random HTTP 200 (including a desktop login page) is not a Comfy endpoint.
    // GET probes are bounded; never follow a loopback redirect to another service.
    const namespaces = new URL(cleanUrl).pathname.endsWith("/api") ? [""] : ["", "/api"];
    // A proxy can leave the root namespace hanging even while /api works.
    // Race the inexpensive stats routes first. Queue can contain all pending
    // workflow graphs, so only hedge when stats fails or takes too long.
    let answered = false;
    const probe = async (route: string) => {
      const res = await fetch(cleanUrl + route, {
        signal: probeSignal,
        redirect: "manual",
        credentials: "omit",
      });
      answered = true;
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        throw Error("Unrecognized response");
      }
      const reader = res.body.getReader(), chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const r = await reader.read();
          if (r.done) break;
          size += r.value.byteLength;
          if (size > 256 * 1024) {
            await reader.cancel();
            throw Error("Oversized probe response");
          }
          chunks.push(r.value);
        }
      } finally {
        reader.releaseLock();
      }
      const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if ((route.endsWith("/system_stats") && hasComfySystemStats(data)) ||
          (route.endsWith("/queue") && isComfyQueueRows(data?.queue_running) &&
           isComfyQueueRows(data?.queue_pending))) return;
      throw Error("Unrecognized response");
    };
    const stats = Promise.any(namespaces.map(prefix => probe(prefix + "/system_stats")));
    const hedge = Promise.race([
      stats.then(() => false, () => true),
      delay(Math.min(150, Math.floor(timeoutMs / 4)), true, { signal: probeSignal }),
    ]);
    const queue = hedge.then(allowed => {
      if (allowed) return Promise.any(namespaces.map(prefix => probe(prefix + "/queue")));
    });
    try {
      await Promise.any([stats, queue]);
      return { reachable: true, latencyMs: Date.now() - start };
    } catch (error) {
      if (!answered && error instanceof AggregateError) {
        const first = error.errors[0];
        throw first instanceof AggregateError ? first.errors[0] ?? first : first;
      }
      return { reachable: false, error: "Not a recognized ComfyUI API" };
    }
  } catch (err: any) {
    return { reachable: false, error: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export const isComfyQueueRows = (rows: unknown): boolean => Array.isArray(rows) &&
  rows.every(row => Array.isArray(row) && typeof row[1] === "string" && !!row[1]);

export interface DiscoverOptions {
  preferredUrl?: string;
  allowRemote?: boolean;
  lockDirs?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function discoverComfyEndpoints(
  options: DiscoverOptions = {},
): Promise<ComfyEndpointDiscovery[]> {
  if (options.signal?.aborted) return [];
  const timeoutMs = options.timeoutMs ?? 1200;
  const allowRemote = options.allowRemote ?? false;
  const candidates: Array<{
    url: string;
    source: ComfyEndpointDiscovery["source"];
    pid?: number;
    installationName?: string;
    timestamp?: number;
  }> = [];
  const seenUrls = new Set<string>();

  const pushCandidate = (
    rawUrl: string | undefined,
    source: ComfyEndpointDiscovery["source"],
    meta: Partial<PortLockInfo> = {},
  ) => {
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
        timestamp: meta.timestamp,
      });
    } catch {
      // skip invalid or disallowed candidate
    }
  };

  // 1. Environment variable overrides
  pushCandidate(process.env.COMFYUI_URL || process.env.COMFY_URL, "env");

  // 2. Comfy Desktop port-locks
  for (const lock of readPortLocks(options.lockDirs)) {
    pushCandidate(`http://127.0.0.1:${lock.port}`, "port_lock", lock);
  }

  // 3. Explicit manual/configured URL
  if (options.preferredUrl) {
    pushCandidate(options.preferredUrl, "manual");
  }

  // 4. Standard local port probes
  for (const port of COMMON_PORTS) {
    pushCandidate(`http://127.0.0.1:${port}`, "probe");
  }

  const probed = await Promise.all(
    candidates.map(async (c): Promise<ComfyEndpointDiscovery> => {
      const probe = await probeComfyEndpoint(c.url, timeoutMs, options.signal);
      const parsed = new URL(c.url);
      const port = Number(
        parsed.port || (parsed.protocol === "https:" ? 443 : 80),
      );
      return {
        url: c.url,
        source: c.source,
        port,
        ...(c.pid !== undefined ? { pid: c.pid } : {}),
        ...(c.installationName ? { installationName: c.installationName } : {}),
        ...(c.timestamp !== undefined ? { timestamp: c.timestamp } : {}),
        reachable: probe.reachable,
        ...(probe.latencyMs !== undefined
          ? { latencyMs: probe.latencyMs }
          : {}),
        ...(probe.error ? { error: probe.error } : {}),
      };
    }),
  );

  return options.signal?.aborted ? [] : probed;
}

export async function selectBestComfyEndpoint(
  options: DiscoverOptions = {},
): Promise<{
  selected?: ComfyEndpointDiscovery;
  candidates: ComfyEndpointDiscovery[];
}> {
  const candidates = await discoverComfyEndpoints(options);
  const reachable = candidates.filter((c) => c.reachable);
  // Prefer: active port_lock > env > manual > probe
  const priority: Record<ComfyEndpointDiscovery["source"], number> = {
    port_lock: 0,
    env: 1,
    manual: 2,
    probe: 3,
  };
  // However, if user explicitly specified preferredUrl and no port_lock conflicts, keep reachable order or manual if explicit
  let preferred: string | undefined;
  try {
    if (options.preferredUrl)
      preferred = assertAllowedComfyUrl(options.preferredUrl, options.allowRemote);
  } catch {
    // An invalid saved preference does not discard verified live candidates.
  }
  reachable.sort(
    (a, b) =>
      Number(b.url === preferred) - Number(a.url === preferred) ||
      priority[a.source] - priority[b.source],
  );
  return {
    selected: reachable[0],
    candidates,
  };
}
