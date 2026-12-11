import { mediaMime } from "../scoped/engine/transport.js";
import fs from "node:fs";
import { dataHome } from "../scoped/service/common.js";
import os from "node:os";
import path from "node:path";

const POINTER_DIR = path.join(os.homedir(), ".gemini", "agy-comfyui");
const POINTER_FILE = path.join(POINTER_DIR, "runtime-dir.json");

export interface RuntimePaths {
  dataDir: string;
  storeFile: string;
  workflowsDir: string;
  skillsDir: string;
  outputsDir: string;
  previewsDir: string;
  tmpDir: string;
  sidecarStateFile: string;
}

/**
 * Resolves the persistent plugin data directory across MCP Server, Sidecar, Hooks, and CLI.
 * Priority:
 * 1. Explicit env AGY_COMFYUI_DATA_DIR
 * 2. Official plugin env AGY_COMFYUI_PLUGIN_DATA (expanded from ${PLUGIN_DATA}) or PLUGIN_DATA
 * 3. Recorded runtime-dir pointer written when MCP Server runs inside Antigravity
 * 4. Standard fallback ~/.gemini/agy-comfyui/data
 */
export function resolveDataDir(preferredDir?: string): string {
  const candidates = [
    preferredDir,
    process.env.AGY_COMFYUI_DATA_DIR,
    process.env.AGY_COMFYUI_PLUGIN_DATA,
    process.env.PLUGIN_DATA,
  ];

  for (const candidate of candidates) {
    const cleaned = candidate?.trim();
    if (cleaned && !cleaned.includes("${PLUGIN_DATA}")) {
      return path.resolve(cleaned);
    }
  }

  try {
    if (fs.existsSync(POINTER_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(POINTER_FILE, "utf8")) as {
        dataDir?: string;
      };
      if (parsed.dataDir && typeof parsed.dataDir === "string") {
        return path.resolve(parsed.dataDir);
      }
    }
  } catch {
    // ignore corrupt pointer and fall back safely
  }

  return path.join(os.homedir(), ".gemini", "agy-comfyui", "data");
}

/**
 * Records the active data directory pointer ONLY when running in the normal default user environment
 * (skipped if caller passed explicit isolated test dataDir via AGY_COMFYUI_NO_POINTER=1 or test dir).
 */
export function recordRuntimePointer(dataDir: string): void {
  if (
    process.env.AGY_COMFYUI_NO_POINTER === "1" ||
    process.env.AGY_COMFYUI_PREFLIGHT === "1"
  )
    return;
  try {
    fs.mkdirSync(POINTER_DIR, { recursive: true });
    atomicWriteJson(POINTER_FILE, {
      dataDir: path.resolve(dataDir),
      updatedAt: new Date().toISOString(),
      pid: process.pid,
    });
  } catch {
    // best-effort pointer
  }
}

export function getRuntimePaths(dataDir = resolveDataDir()): RuntimePaths {
  const root = canonicalCandidate(dataDir);
  const privateRoot = canonicalCandidate(dataHome());
  if (isWithinDir(root, privateRoot) || isWithinDir(privateRoot, root))
    throw new Error(
      "SecurityError: The shared data directory and private Studio directory overlap. Configure separate AGY_COMFYUI_DATA_DIR and AGY_COMFY_HOME paths; neither directory was modified.",
    );
  return {
    dataDir: root,
    storeFile: path.join(root, "store.json"),
    workflowsDir: path.join(root, "workflows"),
    skillsDir: path.join(root, "skills"),
    outputsDir: path.join(root, "outputs"),
    previewsDir: path.join(root, "previews"),
    tmpDir: path.join(root, "tmp"),
    sidecarStateFile: path.join(root, "sidecar-state.json"),
  };
}

export function ensureRuntimeDirs(paths: RuntimePaths): void {
  for (const dir of [
    paths.dataDir,
    paths.workflowsDir,
    paths.skillsDir,
    paths.outputsDir,
    paths.previewsDir,
    paths.tmpDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function atomicWriteFile(
  targetPath: string,
  data: string | Buffer,
): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, data, { flag: "wx", mode: 0o600 });
    // On Windows, a short-lived reader or scanner can prevent replacement.
    // Retry only the rename of the already complete file under the caller's
    // existing writer lock. A permanent failure leaves the old file intact.
    const delays = process.platform === "win32" ? [10, 20, 30, 40, 50, 50, 50, 50] : [];
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmpPath, targetPath);
        break;
      } catch (error) {
        if (attempt >= delays.length || !["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? ""))
          throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
      }
    }
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* already renamed */
    }
  }
}

export function atomicWriteJson(targetPath: string, value: unknown): void {
  atomicWriteFile(targetPath, JSON.stringify(value, null, 2));
}

export function isWithinDir(baseDir: string, candidatePath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedBase, resolvedCandidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

/**
 * Validates that a user/agent-supplied file path resides inside one of the authorized directories
 * (e.g., workspace root, plugin dataDir, upload temp dir, or user-approved extra directories).
 */
export function canonicalCandidate(candidate: string): string {
  // Resolve the nearest *existing* ancestor (including reparse points). Do not
  // trust the original spelling on a permission error or a dangling symlink.
  const full = path.resolve(candidate);
  const pending: string[] = [];
  let probe = full;
  while (true) {
    try {
      fs.lstatSync(probe);
      return path.resolve(fs.realpathSync(probe), ...pending.reverse());
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      try {
        if (fs.lstatSync(probe).isSymbolicLink())
          throw new Error("SecurityError: Dangling symlink.");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      const next = path.dirname(probe);
      if (next === probe)
        throw new Error("SecurityError: Cannot canonicalize path.");
      pending.push(path.basename(probe));
      probe = next;
    }
  }
}

export function assertPathAuthorized(
  candidatePath: string,
  allowedDirs: string[],
): string {
  const canonical = canonicalCandidate(candidatePath);
  const forbidden = [
    dataHome(),
    POINTER_FILE,
    process.env.AGY_COMFY_HOST_CONFIG ||
      path.join(os.homedir(), ".gemini", "config", "config.json"),
  ];
  if (forbidden.some((f) => isWithinDir(canonicalCandidate(f), canonical)))
    throw new Error(
      "SecurityError: Not a shared media path (private Studio data or host configuration).",
    );
  if (
    allowedDirs.some(
      (dir) => dir && isWithinDir(canonicalCandidate(dir), canonical),
    )
  )
    return canonical;
  throw new Error(
    `SecurityError: Access denied for path "${candidatePath}". It is outside authorized directories.`,
  );
}

export function sanitizeSlug(input: string, fallback = "workflow"): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

export function getExtensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase().split(";")[0].trim();
  const map: Record<string, string> = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "audio/wav": ".wav",
    "audio/mpeg": ".mp3",
    "audio/flac": ".flac",
    "audio/ogg": ".ogg",
  };
  return map[lower] || ".bin";
}

export function guessMimeType(filename: string): string {
  return path.extname(filename).toLowerCase() === ".json"
    ? "application/json"
    : mediaMime(filename);
}

export function guessMediaKind(
  filename: string,
): "image" | "video" | "audio" | "unknown" {
  const mime = guessMimeType(filename);
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "unknown";
}
