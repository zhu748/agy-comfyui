import fs from "node:fs";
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
      const parsed = JSON.parse(fs.readFileSync(POINTER_FILE, "utf8")) as { dataDir?: string };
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
  if (process.env.AGY_COMFYUI_NO_POINTER === "1") return;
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
  const root = path.resolve(dataDir);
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

export function atomicWriteFile(targetPath: string, data: string | Buffer): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, targetPath);
}

export function atomicWriteJson(targetPath: string, value: unknown): void {
  atomicWriteFile(targetPath, JSON.stringify(value, null, 2));
}

export function isWithinDir(baseDir: string, candidatePath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedBase, resolvedCandidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Validates that a user/agent-supplied file path resides inside one of the authorized directories
 * (e.g., workspace root, plugin dataDir, upload temp dir, or user-approved extra directories).
 */
export function assertPathAuthorized(candidatePath: string, allowedDirs: string[]): string {
  const resolved = path.resolve(candidatePath);
  let canonical = resolved;
  try {
    if (fs.existsSync(resolved)) {
      canonical = fs.realpathSync(resolved);
    } else {
      const parent = path.dirname(resolved);
      if (fs.existsSync(parent)) {
        canonical = path.join(fs.realpathSync(parent), path.basename(resolved));
      }
    }
  } catch {
    canonical = resolved;
  }

  for (const dir of allowedDirs) {
    if (!dir) continue;
    const resolvedDir = path.resolve(dir);
    let canonicalDir = resolvedDir;
    try {
      if (fs.existsSync(resolvedDir)) {
        canonicalDir = fs.realpathSync(resolvedDir);
      }
    } catch {
      canonicalDir = resolvedDir;
    }
    if (isWithinDir(canonicalDir, canonical)) {
      return canonical;
    }
  }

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
  const ext = path.extname(filename).toLowerCase();
  const map: Record<string, string> = {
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
    ".json": "application/json",
  };
  return map[ext] || "application/octet-stream";
}

export function guessMediaKind(filename: string): "image" | "video" | "audio" | "unknown" {
  const mime = guessMimeType(filename);
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "unknown";
}
