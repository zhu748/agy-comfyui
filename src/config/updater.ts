import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import { atomicWriteJson } from "./paths.js";
import { VERSION } from "../scoped/service/common.js";

export const UPDATE_REPO_OWNER = "zhu748";
export const UPDATE_REPO_NAME = "agy-comfyui";
export const UPDATE_BRANCH = "main";
export const UPDATE_REPO_URL = `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}`;
export const DEFAULT_MANIFEST_URL = `https://raw.githubusercontent.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/${UPDATE_BRANCH}/plugin.json`;
export const DEFAULT_COMMIT_URL = `https://api.github.com/repos/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/commits/${UPDATE_BRANCH}`;
export const DEFAULT_ARCHIVE_URL = `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/archive/refs/heads/${UPDATE_BRANCH}.zip`;

const MAX_JSON_BYTES = 1024 * 1024;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 12000;
const ARCHIVE_TIMEOUT_MS = 45000;

const REQUIRED_RUNTIME_FILES = [
  "plugin.json",
  "mcp_config.json",
  "dist/mcp-server.mjs",
  "dist/ui/studio.html",
  "dist/ui/inline-card.html",
  "dist/hook.mjs",
  "dist/sidecar.mjs",
  "dist/scoped/configure.mjs",
  "dist/scoped/hook.mjs",
  "skills/comfyui-studio/SKILL.md",
];

const MANAGED_SYNC_ENTRIES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "dist",
  "rules",
  "skills",
  "assets",
  "examples",
  "docs",
  "scripts",
  "Install.ps1",
  "Uninstall.ps1",
  "LICENSE",
  "LICENSE.md",
  "THIRD_PARTY_NOTICES.md",
  "THIRD_PARTY_LICENSES.txt",
  "NOTICE",
  "NOTICES.md",
  "licenses",
  "README.md",
  "CHANGELOG.md",
  "ARCHITECTURE.md",
  "RESEARCH.md",
  "TEST_REPORT.md",
];

export type InstallMode = "git" | "managed" | "bundle";
export type UpdateReason = "version_newer" | "commit_ahead" | "up_to_date" | "local_ahead";

export interface LocalInstallInfo {
  pluginRoot: string;
  installMode: InstallMode;
  currentVersion: string;
  isTestBuild: boolean;
  localCommitSha?: string;
  localBranch?: string;
  dirty?: boolean;
  receiptSidecar?: boolean;
  lastCheckedAt?: string;
  lastUpdatedAt?: string;
}

export interface UpdateCheckResult {
  ok: true;
  repository: string;
  branch: string;
  pluginRoot: string;
  installMode: InstallMode;
  currentVersion: string;
  isTestBuild: boolean;
  localCommitSha?: string;
  localBranch?: string;
  dirty?: boolean;
  remoteVersion: string;
  remoteIsTestBuild: boolean;
  remoteCommitSha?: string;
  remoteCommitMessage?: string;
  remoteCommitDate?: string;
  remoteCommitUrl?: string;
  updateAvailable: boolean;
  updateReason: UpdateReason;
  checkedAt: string;
  commitCheckNote?: string;
  manualCommands: string[];
}

export interface UpdateApplyResult {
  ok: boolean;
  updated: boolean;
  alreadyUpToDate?: boolean;
  stagedForManualInstall?: boolean;
  stagedDir?: string;
  method:
    | "git_fast_forward"
    | "github_main_archive"
    | "agy_managed_reinstall"
    | "staged_manual"
    | "none";
  requiresReload: boolean;
  repository: string;
  branch: string;
  pluginRoot: string;
  installMode: InstallMode;
  previousVersion: string;
  newVersion: string;
  previousSha?: string;
  newSha?: string;
  message: string;
  manualCommands?: string[];
}

interface StoredUpdateState {
  pluginRoot: string;
  installedVersion?: string;
  installedCommitSha?: string;
  lastCheckedAt?: string;
  lastUpdatedAt?: string;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function isTestVersion(version: string): boolean {
  const noBuild = version.split("+")[0] || "";
  return noBuild.includes("-");
}

export function parseSemver(raw: string): ParsedSemver | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".") : [],
  };
}

export function compareSemver(aRaw: string, bRaw: string): number {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) {
    return aRaw.localeCompare(bRaw);
  }
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;

  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;

  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const an = Number(ai);
      const bn = Number(bi);
      if (an !== bn) return an > bn ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

export function resolvePluginRoot(startDir?: string): string {
  const envRoot = process.env.AGY_COMFYUI_PLUGIN_ROOT?.trim();
  if (envRoot) {
    const abs = path.resolve(envRoot);
    if (fs.existsSync(path.join(abs, "plugin.json"))) return abs;
    throw new Error(`AGY_COMFYUI_PLUGIN_ROOT 未找到 plugin.json: ${abs}`);
  }
  let dir = path.resolve(startDir || path.dirname(fileURLToPath(import.meta.url)));
  for (let i = 0; i < 6; i++) {
    const pj = path.join(dir, "plugin.json");
    if (fs.existsSync(pj)) {
      try {
        const meta = JSON.parse(fs.readFileSync(pj, "utf8")) as { name?: string };
        if (meta?.name === UPDATE_REPO_NAME) return dir;
      } catch {
        // continue climbing
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("无法定位 agy-comfyui 插件根目录 (缺少 plugin.json)。");
}

function assertTrustedUrl(rawUrl: string, allowLoopbackOverride: boolean): void {
  const u = new URL(rawUrl);
  const trustedHttpsPrefixes = [
    `https://raw.githubusercontent.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/`,
    `https://api.github.com/repos/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/`,
    `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/`,
  ];
  if (trustedHttpsPrefixes.some((prefix) => rawUrl.startsWith(prefix))) return;
  if (
    allowLoopbackOverride &&
    (u.protocol === "http:" || u.protocol === "https:") &&
    ["127.0.0.1", "localhost", "::1"].includes(u.hostname)
  ) {
    return;
  }
  throw new Error(`拒绝访问非官方主分支更新源: ${u.origin}`);
}

function resolveUpdateEndpoints(overrides?: {
  manifestUrl?: string;
  commitUrl?: string;
  archiveUrl?: string;
}) {
  const envManifest = process.env.AGY_COMFYUI_UPDATE_MANIFEST_URL?.trim();
  const envCommit = process.env.AGY_COMFYUI_UPDATE_COMMIT_URL?.trim();
  const envArchive = process.env.AGY_COMFYUI_UPDATE_ARCHIVE_URL?.trim();

  const manifestUrl = overrides?.manifestUrl || envManifest || DEFAULT_MANIFEST_URL;
  const commitUrl = overrides?.commitUrl || envCommit || DEFAULT_COMMIT_URL;
  const archiveUrl = overrides?.archiveUrl || envArchive || DEFAULT_ARCHIVE_URL;

  assertTrustedUrl(manifestUrl, Boolean(overrides?.manifestUrl || envManifest));
  assertTrustedUrl(commitUrl, Boolean(overrides?.commitUrl || envCommit));
  assertTrustedUrl(archiveUrl, Boolean(overrides?.archiveUrl || envArchive));

  return { manifestUrl, commitUrl, archiveUrl };
}

function readUpdateState(dataDir: string | undefined, pluginRoot: string): StoredUpdateState | null {
  if (!dataDir) return null;
  try {
    const file = path.join(dataDir, "update-state.json");
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as StoredUpdateState;
    if (path.resolve(raw.pluginRoot || "") !== path.resolve(pluginRoot)) return null;
    return raw;
  } catch {
    return null;
  }
}

function writeUpdateState(dataDir: string | undefined, patch: Partial<StoredUpdateState> & { pluginRoot: string }): void {
  if (!dataDir) return;
  try {
    const file = path.join(dataDir, "update-state.json");
    const prev = readUpdateState(dataDir, patch.pluginRoot) || { pluginRoot: patch.pluginRoot };
    atomicWriteJson(file, { ...prev, ...patch });
  } catch {
    // non-fatal state cache
  }
}

function runGit(pluginRoot: string, args: string[], timeoutMs = 25000): string {
  return execFileSync("git", ["-C", pluginRoot, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    windowsHide: true,
  }).trim();
}

export function detectInstallInfo(pluginRootInput?: string, dataDir?: string): LocalInstallInfo {
  const pluginRoot = resolvePluginRoot(pluginRootInput);
  let currentVersion = VERSION;
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(pluginRoot, "plugin.json"), "utf8")) as {
      name?: string;
      version?: string;
    };
    if (typeof meta?.version === "string" && meta.version.trim()) {
      currentVersion = meta.version.trim();
    }
  } catch {
    // keep compiled VERSION fallback
  }

  const stored = readUpdateState(dataDir, pluginRoot);
  const receiptFile = path.join(pluginRoot, "agy-comfyui.install-receipt.json");
  const gitDir = path.join(pluginRoot, ".git");

  if (fs.existsSync(gitDir)) {
    let localCommitSha: string | undefined;
    let localBranch: string | undefined;
    let dirty: boolean | undefined;
    try {
      localCommitSha = runGit(pluginRoot, ["rev-parse", "HEAD"], 5000);
      localBranch = runGit(pluginRoot, ["rev-parse", "--abbrev-ref", "HEAD"], 5000);
      dirty = runGit(pluginRoot, ["status", "--porcelain"], 5000).length > 0;
    } catch {
      // git unavailable on PATH despite .git dir
    }
    return {
      pluginRoot,
      installMode: "git",
      currentVersion,
      isTestBuild: isTestVersion(currentVersion),
      localCommitSha: localCommitSha || (stored?.installedVersion === currentVersion ? stored.installedCommitSha : undefined),
      localBranch,
      dirty,
      lastCheckedAt: stored?.lastCheckedAt,
      lastUpdatedAt: stored?.lastUpdatedAt,
    };
  }

  if (fs.existsSync(receiptFile)) {
    let receiptSidecar = false;
    try {
      const receipt = JSON.parse(fs.readFileSync(receiptFile, "utf8")) as {
        sidecarDefinition?: boolean;
      };
      receiptSidecar = Boolean(receipt.sidecarDefinition);
    } catch {
      // ignore malformed optional hint
    }
    return {
      pluginRoot,
      installMode: "managed",
      currentVersion,
      isTestBuild: isTestVersion(currentVersion),
      localCommitSha: stored?.installedVersion === currentVersion ? stored.installedCommitSha : undefined,
      receiptSidecar,
      lastCheckedAt: stored?.lastCheckedAt,
      lastUpdatedAt: stored?.lastUpdatedAt,
    };
  }

  return {
    pluginRoot,
    installMode: "bundle",
    currentVersion,
    isTestBuild: isTestVersion(currentVersion),
    localCommitSha: stored?.installedVersion === currentVersion ? stored.installedCommitSha : undefined,
    lastCheckedAt: stored?.lastCheckedAt,
    lastUpdatedAt: stored?.lastUpdatedAt,
  };
}

async function fetchBoundedBuffer(url: string, maxBytes: number, timeoutMs: number, headers: Record<string, string> = {}): Promise<Buffer> {
  const res = await fetch(url, {
    headers: {
      "Cache-Control": "no-cache",
      "User-Agent": `agy-comfyui/${VERSION}`,
      ...headers,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} (${res.statusText || "请求失败"}): ${url}`);
  }
  const cl = Number(res.headers.get("content-length"));
  if (Number.isFinite(cl) && cl > maxBytes) {
    await res.body?.cancel();
    throw new Error(`远程响应超过 ${Math.round(maxBytes / 1024 / 1024)} MiB 限制`);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      total += r.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`远程下载超过 ${Math.round(maxBytes / 1024 / 1024)} MiB 限制`);
      }
      chunks.push(r.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function buildManualCommands(info: LocalInstallInfo): string[] {
  if (info.installMode === "git") {
    return [`git -C "${info.pluginRoot}" fetch origin main && git -C "${info.pluginRoot}" merge --ff-only origin/main`];
  }
  return [
    `下载并解压 ${UPDATE_REPO_URL}/archive/refs/heads/${UPDATE_BRANCH}.zip`,
    info.installMode === "managed"
      ? `在原目录运行 .\\Uninstall.ps1 后，在新目录运行 .\\Install.ps1${info.receiptSidecar ? " -WithSidecar" : ""}，然后重载 Antigravity`
      : `将新版本目录覆盖插件目录后重载 Antigravity`,
  ];
}

export async function checkPluginUpdate(options: {
  pluginRoot?: string;
  dataDir?: string;
  manifestUrl?: string;
  commitUrl?: string;
} = {}): Promise<UpdateCheckResult> {
  const info = detectInstallInfo(options.pluginRoot, options.dataDir);
  const { manifestUrl, commitUrl } = resolveUpdateEndpoints(options);

  const manifestBuf = await fetchBoundedBuffer(manifestUrl, MAX_JSON_BYTES, FETCH_TIMEOUT_MS, {
    Accept: "application/json",
  });
  let remoteMeta: { name?: string; version?: string };
  try {
    remoteMeta = JSON.parse(manifestBuf.toString("utf8"));
  } catch {
    throw new Error("远程 main 分支 plugin.json 解析失败。");
  }
  if (remoteMeta?.name !== UPDATE_REPO_NAME || typeof remoteMeta?.version !== "string" || !parseSemver(remoteMeta.version)) {
    throw new Error("远程 main 分支 plugin.json 缺少有效的插件名称或 SemVer 版本号。");
  }
  const remoteVersion = remoteMeta.version.trim();

  let remoteCommitSha: string | undefined;
  let remoteCommitMessage: string | undefined;
  let remoteCommitDate: string | undefined;
  let remoteCommitUrl: string | undefined;
  let commitCheckNote: string | undefined;

  try {
    const commitBuf = await fetchBoundedBuffer(commitUrl, MAX_JSON_BYTES, FETCH_TIMEOUT_MS, {
      Accept: "application/vnd.github+json",
    });
    const commitJson = JSON.parse(commitBuf.toString("utf8")) as {
      sha?: string;
      html_url?: string;
      commit?: { message?: string; committer?: { date?: string }; author?: { date?: string } };
    };
    if (typeof commitJson?.sha === "string" && /^[a-f0-9]{7,64}$/i.test(commitJson.sha)) {
      remoteCommitSha = commitJson.sha;
    }
    if (typeof commitJson?.commit?.message === "string") {
      remoteCommitMessage = commitJson.commit.message.split(/\r?\n/)[0].slice(0, 200);
    }
    remoteCommitDate = commitJson?.commit?.committer?.date || commitJson?.commit?.author?.date;
    remoteCommitUrl = typeof commitJson?.html_url === "string" ? commitJson.html_url : undefined;
  } catch (err) {
    commitCheckNote = `未能获取 main 最新 commit 详情 (${err instanceof Error ? err.message : String(err)})，已按 plugin.json 版本号对比。`;
  }

  const verCmp = compareSemver(remoteVersion, info.currentVersion);
  let updateAvailable = false;
  let updateReason: UpdateReason = "up_to_date";

  if (verCmp > 0) {
    updateAvailable = true;
    updateReason = "version_newer";
  } else if (verCmp < 0) {
    updateAvailable = false;
    updateReason = "local_ahead";
  } else if (
    info.localCommitSha &&
    remoteCommitSha &&
    !remoteCommitSha.toLowerCase().startsWith(info.localCommitSha.toLowerCase()) &&
    !info.localCommitSha.toLowerCase().startsWith(remoteCommitSha.toLowerCase())
  ) {
    updateAvailable = true;
    updateReason = "commit_ahead";
  }

  const checkedAt = new Date().toISOString();
  writeUpdateState(options.dataDir, { pluginRoot: info.pluginRoot, lastCheckedAt: checkedAt });

  return {
    ok: true,
    repository: UPDATE_REPO_URL,
    branch: UPDATE_BRANCH,
    pluginRoot: info.pluginRoot,
    installMode: info.installMode,
    currentVersion: info.currentVersion,
    isTestBuild: info.isTestBuild,
    localCommitSha: info.localCommitSha,
    localBranch: info.localBranch,
    dirty: info.dirty,
    remoteVersion,
    remoteIsTestBuild: isTestVersion(remoteVersion),
    remoteCommitSha,
    remoteCommitMessage,
    remoteCommitDate,
    remoteCommitUrl,
    updateAvailable,
    updateReason,
    checkedAt,
    ...(commitCheckNote ? { commitCheckNote } : {}),
    manualCommands: buildManualCommands(info),
  };
}

function sanitizeZipRelativePath(rawEntry: string): string | null {
  if (!rawEntry || rawEntry.includes("\0") || rawEntry.includes("\\")) return null;
  const clean = rawEntry.replace(/^\/+/, "");
  if (!clean || clean.endsWith("/")) return null;
  const parts = clean.split("/");
  if (parts.some((seg) => !seg || seg === "." || seg === ".." || seg.includes(":"))) return null;
  return clean;
}

function extractArchiveToStage(zipBuf: Buffer, stageDir: string): string {
  const unpacked = unzipSync(new Uint8Array(zipBuf));
  const keys = Object.keys(unpacked)
    .map((k) => sanitizeZipRelativePath(k))
    .filter((k): k is string => Boolean(k));
  if (!keys.length) throw new Error("下载的 main 分支压缩包为空。");

  const firstSegments = new Set(keys.map((k) => k.split("/")[0]));
  const stripRoot =
    firstSegments.size === 1 &&
    keys.every((k) => k.includes("/")) &&
    keys.some((k) => k === `${[...firstSegments][0]}/plugin.json`);
  const prefix = stripRoot ? `${[...firstSegments][0]}/` : "";

  for (const [rawName, data] of Object.entries(unpacked)) {
    const clean = sanitizeZipRelativePath(rawName);
    if (!clean) continue;
    const rel = stripRoot ? clean.slice(prefix.length) : clean;
    if (!rel || rel === ".git" || rel.startsWith(".git/")) continue;
    const dest = path.resolve(stageDir, rel);
    const base = path.resolve(stageDir);
    if (dest !== base && !dest.startsWith(base + path.sep)) {
      throw new Error(`发现越界压缩条目: ${rawName}`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
  }
  return stageDir;
}

function validateExtractedPluginDir(dir: string): string {
  for (const rel of REQUIRED_RUNTIME_FILES) {
    const full = path.join(dir, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      throw new Error(`远程 main 分支包缺少必要运行文件: ${rel}`);
    }
  }
  const meta = JSON.parse(fs.readFileSync(path.join(dir, "plugin.json"), "utf8")) as {
    name?: string;
    version?: string;
  };
  if (meta?.name !== UPDATE_REPO_NAME || typeof meta?.version !== "string" || !parseSemver(meta.version)) {
    throw new Error("更新包的 plugin.json 校验失败。");
  }
  return meta.version.trim();
}

function findOfficialAgyCli(explicitPath?: string): string | null {
  if (explicitPath) {
    try {
      if (fs.existsSync(explicitPath)) return explicitPath;
    } catch {
      return null;
    }
  }
  const leaf = process.platform === "win32" ? "agy.exe" : "agy";
  for (let dir of (process.env.PATH || "").split(path.delimiter)) {
    dir = dir.replace(/^"(.*)"$/, "$1");
    if (!dir || !path.isAbsolute(dir)) continue;
    const p = path.join(dir, leaf);
    try {
      const st = fs.lstatSync(p);
      if (st.isFile() || st.isSymbolicLink()) return p;
    } catch {
      // keep scanning
    }
  }
  return null;
}

export async function applyPluginUpdate(options: {
  confirm?: boolean;
  pluginRoot?: string;
  dataDir?: string;
  manifestUrl?: string;
  commitUrl?: string;
  archiveUrl?: string;
  agyBin?: string;
} = {}): Promise<UpdateApplyResult> {
  if (options.confirm !== true) {
    throw new Error("执行插件更新会替换当前插件文件，请传 confirm: true 明确确认。");
  }

  const check = await checkPluginUpdate(options);
  const info = detectInstallInfo(check.pluginRoot, options.dataDir);
  const { archiveUrl } = resolveUpdateEndpoints(options);

  if (check.updateReason === "local_ahead") {
    return {
      ok: false,
      updated: false,
      alreadyUpToDate: false,
      method: "none",
      requiresReload: false,
      repository: check.repository,
      branch: check.branch,
      pluginRoot: info.pluginRoot,
      installMode: info.installMode,
      previousVersion: info.currentVersion,
      newVersion: check.remoteVersion,
      previousSha: info.localCommitSha,
      newSha: check.remoteCommitSha,
      message: `当前本地版本 (${info.currentVersion}) 高于 main 分支 (${check.remoteVersion})，已拒绝降级覆盖。`,
    };
  }

  if (!check.updateAvailable && check.updateReason === "up_to_date") {
    return {
      ok: true,
      updated: false,
      alreadyUpToDate: true,
      method: "none",
      requiresReload: false,
      repository: check.repository,
      branch: check.branch,
      pluginRoot: info.pluginRoot,
      installMode: info.installMode,
      previousVersion: info.currentVersion,
      newVersion: check.remoteVersion,
      previousSha: info.localCommitSha,
      newSha: check.remoteCommitSha,
      message: `当前已是 GitHub main 分支最新版本 (${info.currentVersion})。`,
    };
  }

  if (info.installMode === "git") {
    if (info.dirty) {
      throw new Error("当前 Git 工作区存在未提交的本地修改，已中止更新；请先提交或暂存更改后重试。");
    }
    if (info.localBranch && info.localBranch !== UPDATE_BRANCH) {
      throw new Error(`当前位于分支 "${info.localBranch}" 而非 "${UPDATE_BRANCH}"，已中止自动更新以避免覆盖分支历史。`);
    }
    runGit(info.pluginRoot, ["fetch", "origin", UPDATE_BRANCH], 30000);
    const remoteJson = runGit(info.pluginRoot, ["show", `origin/${UPDATE_BRANCH}:plugin.json`], 10000);
    const parsedRemote = JSON.parse(remoteJson) as { name?: string; version?: string };
    if (parsedRemote?.name !== UPDATE_REPO_NAME || !parsedRemote?.version || !parseSemver(parsedRemote.version)) {
      throw new Error("origin/main 的 plugin.json 校验失败，未合并。");
    }
    runGit(info.pluginRoot, ["merge", "--ff-only", `origin/${UPDATE_BRANCH}`], 25000);
    const newVersion = validateExtractedPluginDir(info.pluginRoot);
    const newSha = runGit(info.pluginRoot, ["rev-parse", "HEAD"], 5000);
    const now = new Date().toISOString();
    writeUpdateState(options.dataDir, {
      pluginRoot: info.pluginRoot,
      installedVersion: newVersion,
      installedCommitSha: newSha,
      lastCheckedAt: now,
      lastUpdatedAt: now,
    });
    return {
      ok: true,
      updated: true,
      method: "git_fast_forward",
      requiresReload: true,
      repository: check.repository,
      branch: check.branch,
      pluginRoot: info.pluginRoot,
      installMode: info.installMode,
      previousVersion: info.currentVersion,
      newVersion,
      previousSha: info.localCommitSha,
      newSha,
      message: `已从 origin/main 更新到 ${newVersion} (${newSha.slice(0, 7)})，请重载 Antigravity 插件或重启 MCP 服务使新版生效。`,
    };
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-comfyui-update-"));
  let keepStage = false;
  try {
    const zipBuf = await fetchBoundedBuffer(archiveUrl, MAX_ARCHIVE_BYTES, ARCHIVE_TIMEOUT_MS);
    extractArchiveToStage(zipBuf, stageDir);
    const stagedVersion = validateExtractedPluginDir(stageDir);

    if (compareSemver(stagedVersion, info.currentVersion) < 0) {
      throw new Error(`远程包版本 (${stagedVersion}) 低于当前版本 (${info.currentVersion})，已中止。`);
    }

    if (info.installMode === "managed") {
      const agyCli = findOfficialAgyCli(options.agyBin);
      const oldManage = path.join(info.pluginRoot, "scripts", "windows", "manage.mjs");
      const newManage = path.join(stageDir, "scripts", "windows", "manage.mjs");
      const sidecarFlag = info.receiptSidecar ? ["--with-sidecar"] : [];

      if (agyCli && fs.existsSync(oldManage) && fs.existsSync(newManage)) {
        const extraEnv = {
          ...process.env,
          PATH: `${path.dirname(agyCli)}${path.delimiter}${process.env.PATH || ""}`,
        };
        execFileSync(process.execPath, [newManage, "validate", ...sidecarFlag], {
          cwd: stageDir,
          env: extraEnv,
          encoding: "utf8",
          timeout: 45000,
          windowsHide: true,
        });
        execFileSync(process.execPath, [oldManage, "uninstall"], {
          cwd: info.pluginRoot,
          env: extraEnv,
          encoding: "utf8",
          timeout: 45000,
          windowsHide: true,
        });
        execFileSync(process.execPath, [newManage, "install", ...sidecarFlag], {
          cwd: stageDir,
          env: extraEnv,
          encoding: "utf8",
          timeout: 60000,
          windowsHide: true,
        });
        const now = new Date().toISOString();
        writeUpdateState(options.dataDir, {
          pluginRoot: info.pluginRoot,
          installedVersion: stagedVersion,
          installedCommitSha: check.remoteCommitSha,
          lastCheckedAt: now,
          lastUpdatedAt: now,
        });
        return {
          ok: true,
          updated: true,
          method: "agy_managed_reinstall",
          requiresReload: true,
          repository: check.repository,
          branch: check.branch,
          pluginRoot: info.pluginRoot,
          installMode: info.installMode,
          previousVersion: info.currentVersion,
          newVersion: stagedVersion,
          previousSha: info.localCommitSha,
          newSha: check.remoteCommitSha,
          message: `已通过 agy 受管流程从 main 分支升级到 ${stagedVersion}，请重载 Antigravity。`,
        };
      }

      const updatesRoot = options.dataDir ? path.join(options.dataDir, "updates") : path.join(os.tmpdir(), "agy-comfyui-updates");
      fs.mkdirSync(updatesRoot, { recursive: true });
      const stagedPersistent = path.join(updatesRoot, `main-${stagedVersion}`);
      fs.rmSync(stagedPersistent, { recursive: true, force: true });
      fs.cpSync(stageDir, stagedPersistent, { recursive: true });
      keepStage = false;
      return {
        ok: true,
        updated: false,
        stagedForManualInstall: true,
        stagedDir: stagedPersistent,
        method: "staged_manual",
        requiresReload: false,
        repository: check.repository,
        branch: check.branch,
        pluginRoot: info.pluginRoot,
        installMode: info.installMode,
        previousVersion: info.currentVersion,
        newVersion: stagedVersion,
        previousSha: info.localCommitSha,
        newSha: check.remoteCommitSha,
        message: `当前为受管安装目录，且 MCP 运行环境未检测到 agy CLI；已下载并校验更新包至 ${stagedPersistent}，请在终端执行指引命令完成升级。`,
        manualCommands: [
          `cd "${info.pluginRoot}" && node scripts/windows/manage.mjs uninstall`,
          `cd "${stagedPersistent}" && node scripts/windows/manage.mjs install${info.receiptSidecar ? " --with-sidecar" : ""}`,
        ],
      };
    }

    // bundle mode: sync validated entries cleanly without deleting user data/node_modules
    const entriesToSync = [...MANAGED_SYNC_ENTRIES];
    if (fs.existsSync(path.join(info.pluginRoot, "sidecars"))) {
      entriesToSync.push("sidecars");
    }
    for (const rel of entriesToSync) {
      const srcPath = path.join(stageDir, rel);
      if (!fs.existsSync(srcPath)) continue;
      const dstPath = path.join(info.pluginRoot, rel);
      const st = fs.statSync(srcPath);
      if (st.isDirectory()) {
        fs.rmSync(dstPath, { recursive: true, force: true });
        fs.cpSync(srcPath, dstPath, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(dstPath), { recursive: true });
        fs.copyFileSync(srcPath, dstPath);
      }
    }

    const now = new Date().toISOString();
    writeUpdateState(options.dataDir, {
      pluginRoot: info.pluginRoot,
      installedVersion: stagedVersion,
      installedCommitSha: check.remoteCommitSha,
      lastCheckedAt: now,
      lastUpdatedAt: now,
    });
    return {
      ok: true,
      updated: true,
      method: "github_main_archive",
      requiresReload: true,
      repository: check.repository,
      branch: check.branch,
      pluginRoot: info.pluginRoot,
      installMode: info.installMode,
      previousVersion: info.currentVersion,
      newVersion: stagedVersion,
      previousSha: info.localCommitSha,
      newSha: check.remoteCommitSha,
      message: `已从 GitHub main 分支下载并更新到 ${stagedVersion}${check.remoteCommitSha ? ` (${check.remoteCommitSha.slice(0, 7)})` : ""}，请重载 Antigravity 插件使新版生效。`,
    };
  } finally {
    if (!keepStage) {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  }
}
