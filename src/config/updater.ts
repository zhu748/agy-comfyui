import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import { releasePathRegistry } from "../../scripts/windows/release-paths.mjs";
import locks from "proper-lockfile";
import { assertCheckoutRoot, checkoutEnv, limitedCheckoutIndex, limitedIndexAdvice } from "../../scripts/git-checkout-env.mjs";
import { BUNDLE_TRANSACTION_DIR, recoverBundleSwap, swapBundleEntries } from "./bundle-update.js";
import { BUNDLE_CHECKSUMS, prepareBundleLayout, sourceBundleRoots, stageBundleChecksums } from "./bundle-checksums.js";
import { snapshotManagedInstall, managedHandoff } from "./managed-backup.js";
import { atomicWriteJson, canonicalCandidate, isWithinDir } from "./paths.js";
import { VERSION } from "../scoped/service/common.js";
import releaseCommits from "../../release-commits.json" with { type: "json" };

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
const RELEASE_COMMITS_URL = `${DEFAULT_MANIFEST_URL.substring(0, DEFAULT_MANIFEST_URL.lastIndexOf("/"))}/release-commits.json`;
const BUILD_ORIGIN = "dist/build-origin.json";
const loopbackHost = (hostname: string) => ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
export const COMMIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
export const UPDATE_BRANCH_NAME = /^(?!-)(?!.*(?:\.\.|\/\.|\.lock(?:\/|$)))[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*)*$/;
export type BuildKind = "official" | "experimental" | "unknown";

const REQUIRED_RUNTIME_FILES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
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
  "release-commits.json",
  ".antigravity-plugin",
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
  "REVIEW.zh-CN.md",
  "CHANGELOG.md",
  "ARCHITECTURE.md",
  "RESEARCH.md",
  "TEST_REPORT.md",
];

export type InstallMode = "git" | "managed" | "bundle" | "host-profile";
export type UpdateReason = "version_newer" | "commit_ahead" | "commit_unknown" | "branch_changed" | "up_to_date" | "version_match_only" | "local_ahead";

// Git can report a clean worktree while a user is bisecting, paused at a
// rebase edit, or finishing a merge. Only inspect this worktree's state, not
// its shared common dir: another linked worktree may have an independent task.
const operationMarkers = [
  ["BISECT_START","bisect"], ["rebase-merge","rebase"], ["rebase-apply","rebase/am"],
  ["MERGE_HEAD","merge"], ["CHERRY_PICK_HEAD","cherry-pick"], ["REVERT_HEAD","revert"],
  ["sequencer","sequencer"],
] as const;
type GitOperation = typeof operationMarkers[number][1];
function currentGitOperation(root: string): GitOperation | undefined {
  const dir = runGit(root, ["rev-parse","--absolute-git-dir"],5000);
  return operationMarkers.find(([name]) => fs.lstatSync(path.join(dir,name), {throwIfNoEntry:false}))?.[1];
}
const gitOperationAdvice = (kind: GitOperation) =>
  `当前 Git 工作树正在进行 ${kind}。自动更新不会继续、重置或切换此次操作；请先自行处理，然后重新检测。`;

export interface LocalInstallInfo {
  pluginRoot: string;
  installMode: InstallMode;
  currentVersion: string;
  isTestBuild: boolean;
  buildKind: BuildKind;
  officialCommitSha?: string;
  localCommitSha?: string;
  localBranch?: string;
  dirty?: boolean;
  gitIndexLimited?: true;
  gitOperation?: GitOperation;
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
  gitIndexLimited?: true;
  gitOperation?: GitOperation;
  remoteVersion: string;
  remoteIsTestBuild: boolean;
  localBuildKind: BuildKind;
  remoteBuildKind: BuildKind;
  officialCommitSha?: string;
  remoteOfficialCommitSha?: string;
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
    | "git_branch_switch"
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
  newBuildKind?: BuildKind;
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

function officialCommit(version: string, catalog: unknown = releaseCommits): string | undefined {
  const key = version.replace(/^v/, "");
  if (!catalog || typeof catalog !== "object" || !Object.hasOwn(catalog,key)) return;
  const entry = (catalog as Record<string, unknown>)[key];
  if (typeof entry === "string" && COMMIT_ID.test(entry)) return entry.toLowerCase();
}

function buildKind(commit: string | undefined, official: string | undefined, dirty?: boolean): BuildKind {
  if (dirty) return "experimental";
  if (!commit) return "unknown";
  return commit.toLowerCase() === official ? "official" : "experimental";
}

function readBuildOrigin(root: string, version: string): {commit?:string; branch?:string; dirty?:boolean} {
  try {
    const file = path.join(root,BUILD_ORIGIN);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 4096) return {};
    const row = JSON.parse(fs.readFileSync(file,"utf8"));
    if (row?.version !== version) return {};
    return {
      ...(typeof row.commit === "string" && COMMIT_ID.test(row.commit) ? {commit:row.commit.toLowerCase()} : {}),
      ...(typeof row.branch === "string" && row.branch.length <= 120 && UPDATE_BRANCH_NAME.test(row.branch) ? {branch:row.branch} : {}),
      ...(typeof row.dirty === "boolean" ? {dirty:row.dirty} : {}),
    };
  } catch { return {}; }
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
  const text=raw.trim();
  if(text.length>160) return null;
  const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(text);
  if (!m || !m.slice(1,4).every(n=>Number.isSafeInteger(Number(n))) ||
      m[4]?.split(".").some(x=>/^0[0-9]+$/.test(x))) return null;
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
      const an = BigInt(ai);
      const bn = BigInt(bi);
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
  const repoPath = `/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/`;
  const trustedPath = u.origin === "https://api.github.com" ? `/repos${repoPath}`
    : ["https://github.com", "https://raw.githubusercontent.com"].includes(u.origin) ? repoPath : undefined;
  if (!u.username && !u.password && trustedPath && u.pathname.startsWith(trustedPath)) return;
  if (
    allowLoopbackOverride &&
    !u.username && !u.password &&
    (u.protocol === "http:" || u.protocol === "https:") &&
    loopbackHost(u.hostname)
  ) {
    return;
  }
  throw new Error(`拒绝访问非官方主分支更新源: ${u.origin}`);
}

function resolveUpdateEndpoints(overrides?: {
  branch?: string;
  manifestUrl?: string;
  commitUrl?: string;
  archiveUrl?: string;
}) {
  const branch = overrides?.branch ?? UPDATE_BRANCH;
  if (branch.length > 120 || branch === "HEAD" || branch.endsWith(".") || !UPDATE_BRANCH_NAME.test(branch))
    throw Error("更新分支名无效，请填写官方仓库的分支名。");
  const envManifest = process.env.AGY_COMFYUI_UPDATE_MANIFEST_URL?.trim();
  const envCommit = process.env.AGY_COMFYUI_UPDATE_COMMIT_URL?.trim();
  const envArchive = process.env.AGY_COMFYUI_UPDATE_ARCHIVE_URL?.trim();

  const customManifest = overrides?.manifestUrl || envManifest;
  const ref = `refs/heads/${branch}`;
  const manifestUrl = customManifest || DEFAULT_MANIFEST_URL.replace(`/${UPDATE_BRANCH}/plugin.json`,`/${ref}/plugin.json`);
  const commitUrl = overrides?.commitUrl || envCommit || DEFAULT_COMMIT_URL.replace(/main$/,encodeURIComponent(ref));
  const archiveUrl = overrides?.archiveUrl || envArchive;

  assertTrustedUrl(manifestUrl, Boolean(overrides?.manifestUrl || envManifest));
  assertTrustedUrl(commitUrl, Boolean(overrides?.commitUrl || envCommit));
  if (archiveUrl) assertTrustedUrl(archiveUrl, true);

  return { branch, manifestUrl, customManifest, commitUrl, archiveUrl };
}

// A managed receipt inventories the whole installation. Even a read-only
// update check must not create a cache under it. Resolve missing children via
// their existing ancestors, including directory junctions and the updates folder.
function insideInstall(pluginRoot: string, location: string): boolean {
  return isWithinDir(canonicalCandidate(pluginRoot), canonicalCandidate(location));
}

function updateStorageOutsideInstall(root: string, location: string): string {
  const resolved = canonicalCandidate(location);
  if (insideInstall(root, resolved))
    throw Error("插件更新数据目录不能位于安装目录内。请将 AGY_COMFYUI_DATA_DIR 和其中的 updates 指向独立目录；未执行更新。");
  return resolved;
}

function readUpdateState(dataDir: string | undefined, pluginRoot: string): StoredUpdateState | null {
  if (!dataDir) return null;
  try {
    const file = path.join(dataDir, "update-state.json");
    if (insideInstall(pluginRoot, file)) return null;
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
    if (insideInstall(patch.pluginRoot, file) || insideInstall(patch.pluginRoot, dataDir)) return;
    const prev = readUpdateState(dataDir, patch.pluginRoot) || { pluginRoot: patch.pluginRoot };
    atomicWriteJson(file, { ...prev, ...patch });
  } catch {
    // non-fatal state cache
  }
}

function runGit(pluginRoot: string, args: string[], timeoutMs = 25000): string {
  return execFileSync("git", ["-C", pluginRoot, ...args], {
    env: checkoutEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    windowsHide: true,
  }).trim();
}

export function detectInstallInfo(pluginRootInput?: string, dataDir?: string): LocalInstallInfo {
  return inspectPluginRoot(resolvePluginRoot(pluginRootInput), dataDir);
}

function verifiedLocalVersion(pluginRoot: string): string {
  try {
    const file = path.join(pluginRoot, "plugin.json");
    const st = fs.lstatSync(file);
    if (st.isFile() && st.size <= MAX_JSON_BYTES) {
      const meta = JSON.parse(fs.readFileSync(file, "utf8"));
      if (meta?.name === UPDATE_REPO_NAME && typeof meta.version === "string" && parseSemver(meta.version))
        return meta.version.trim();
    }
  } catch { /* A missing/foreign manifest is not the compiled runtime's version. */ }
  throw Error("当前安装的 plugin.json 不可核验，请确认插件名称、版本和目录。");
}

function inspectPluginRoot(pluginRoot: string, dataDir?: string): LocalInstallInfo {
  const currentVersion = verifiedLocalVersion(pluginRoot);
  const stored = readUpdateState(dataDir, pluginRoot);
  const receiptFile = path.join(pluginRoot, "agy-comfyui.install-receipt.json");
  const gitDir = path.join(pluginRoot, ".git");
  const formal = officialCommit(currentVersion);

  // Direct official-CLI installs and manual copies at the standard host path
  // have no installer receipt. Neither ZIP checksums nor an embedded .git
  // directory authorizes the portable updater to replace the host's files.
  if (isReceiptlessHostProfile(pluginRoot)) {
    const origin = readBuildOrigin(pluginRoot,currentVersion);
    return {pluginRoot, installMode:"host-profile", currentVersion, isTestBuild:isTestVersion(currentVersion),
      localCommitSha:origin.commit, localBranch:origin.branch, dirty:origin.dirty,
      buildKind:buildKind(origin.commit,formal,origin.dirty), officialCommitSha:formal,
      lastCheckedAt:stored?.lastCheckedAt, lastUpdatedAt:stored?.lastUpdatedAt};
  }
  // A local Git backup cannot supersede the install receipt or attest what AGY installed.
  if (!fs.existsSync(receiptFile) && fs.existsSync(gitDir)) {
    let localCommitSha: string | undefined;
    let localBranch: string | undefined;
    let dirty: boolean | undefined;
    let top: string | undefined;
    let limited = false;
    let gitOperation: GitOperation | undefined;
    try {
      top = runGit(pluginRoot, ["rev-parse", "--show-toplevel"], 5000);
      localCommitSha = runGit(pluginRoot, ["rev-parse", "HEAD"], 5000);
      localBranch = runGit(pluginRoot, ["rev-parse", "--abbrev-ref", "HEAD"], 5000);
      gitOperation = currentGitOperation(pluginRoot);
      limited = limitedCheckoutIndex(pluginRoot);
      const observedEdits = runGit(pluginRoot, ["status", "--porcelain", "--untracked-files=normal"], 5000).length > 0;
      dirty = observedEdits || (limited ? undefined : false);
    } catch {
      // git unavailable on PATH despite .git dir
    }
    if (top !== undefined) assertCheckoutRoot(pluginRoot, top);
    return {
      pluginRoot,
      installMode: "git",
      currentVersion,
      isTestBuild: isTestVersion(currentVersion),
      buildKind: dirty === undefined ? "unknown" : buildKind(localCommitSha,formal,dirty),
      ...(limited ? {gitIndexLimited:true as const} : {}),
      ...(gitOperation ? {gitOperation} : {}),
      officialCommitSha: formal,
      localCommitSha,
      localBranch,
      dirty,
      lastCheckedAt: stored?.lastCheckedAt,
      lastUpdatedAt: stored?.lastUpdatedAt,
    };
  }

  const origin = readBuildOrigin(pluginRoot,currentVersion);
  const bundleIdentity = { localCommitSha:origin.commit, localBranch:origin.branch, dirty:origin.dirty,
    buildKind:buildKind(origin.commit,formal,origin.dirty), officialCommitSha:formal };

  if (fs.existsSync(receiptFile)) {
    let receiptSidecar = false;
    try {
      const receipt = JSON.parse(fs.readFileSync(receiptFile, "utf8")) as {
        sidecarDefinition?: boolean;
      };
      receiptSidecar =
        typeof receipt.sidecarDefinition === "boolean"
          ? receipt.sidecarDefinition
          : fs.existsSync(path.join(pluginRoot, "sidecars"));
    } catch {
      // ignore malformed optional hint
    }
    return {
      pluginRoot,
      installMode: "managed",
      currentVersion,
      isTestBuild: isTestVersion(currentVersion),
      ...bundleIdentity,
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
    ...bundleIdentity,
    lastCheckedAt: stored?.lastCheckedAt,
    lastUpdatedAt: stored?.lastUpdatedAt,
  };
}

async function fetchBoundedBuffer(url: string, maxBytes: number, timeoutMs: number, headers: Record<string, string> = {}): Promise<Buffer> {
  const signal=AbortSignal.timeout(timeoutMs);
  let current=url;
  let res:Response;
  for(let hop=0;;hop++){
    res=await fetch(current, {
    redirect:"manual",
    headers: {
      "Cache-Control": "no-cache",
      "User-Agent": `agy-comfyui/${VERSION}`,
      ...headers,
    },
    signal,
    });
    if (![301,302,303,307,308].includes(res.status)) break;
    const location=res.headers.get("location");
    await res.body?.cancel();
    if(!location || hop>=3) throw Error("更新源重定向无效或次数过多。");
    const from=new URL(current), target=new URL(location,from);
    const codeload=target.origin==="https://codeload.github.com" &&
      target.pathname.startsWith(`/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/`);
    const loopback=loopbackHost(from.hostname);
    if(target.username || target.password || (loopback && target.origin!==from.origin))
      throw Error("更新重定向不属于同一受信来源。");
    if(!codeload) assertTrustedUrl(target.href,loopback);
    current=target.href;
  }
  if (!res.ok) {
    await res.body?.cancel();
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

// Receipt managers address the official installation in the current profile,
// not the checkout from which their script is run. A copied managed tree must
// never be allowed to uninstall a different, same-version active installation.
function isStandardManagedPath(root: string): boolean {
  const target = path.join(os.homedir(), ".gemini", "config", "plugins", UPDATE_REPO_NAME);
  try {
    return path.relative(fs.realpathSync(target), fs.realpathSync(root)) === "";
  } catch { return false; }
}

const hostProfileAdvice = "当前为宿主标准插件目录，没有受管安装收据；请用原安装方式升级。不要在此目录执行便携覆盖、受管卸载或自动恢复。";
function isReceiptlessHostProfile(root: string): boolean {
  return isStandardManagedPath(root) && !fs.lstatSync(path.join(root,"agy-comfyui.install-receipt.json"),{throwIfNoEntry:false})?.isFile();
}

// Quote paths for the documented native PowerShell or POSIX shell. An
// installed parent directory may legitimately contain spaces or apostrophes.
function commandPath(value: string): string {
  return "'" + value.replaceAll("'", process.platform === "win32" ? "''" : "'\\''") + "'";
}

const mixedInstallAdvice = "当前目录同时包含受管安装收据和 Git 元数据，不能用 Git 快进或受管重装来更新这份混合安装。请单独保留备份并核对原安装方式。";
function hasMixedInstall(root: string) {
  return !!fs.lstatSync(path.join(root,"agy-comfyui.install-receipt.json"),{throwIfNoEntry:false}) &&
    !!fs.lstatSync(path.join(root,".git"),{throwIfNoEntry:false});
}

function buildManualCommands(info: LocalInstallInfo, branch: string, commit?: string): string[] {
  if (info.installMode === "host-profile") return [hostProfileAdvice];
  if (info.gitOperation) return [gitOperationAdvice(info.gitOperation)];
  if (info.gitIndexLimited) return [limitedIndexAdvice];
  if (hasMixedInstall(info.pluginRoot)) return [mixedInstallAdvice];
  if (info.installMode === "managed" && !isStandardManagedPath(info.pluginRoot))
    return ["当前目录不是本机配置中的标准受管安装；请从实际安装目录重新检测，不要在此副本执行受管卸载。"];
  // Point at the guarded local updater, not a bare uninstall or a recursive
  // overlay. It rechecks the target commit and preserves existing rollback,
  // local edits and enabled-state checks when the operator actually runs it.
  const configure = `node ${commandPath(path.join(info.pluginRoot,"dist","scoped","configure.mjs"))}`;
  return [commit ? `${configure} --update --branch "${branch}" --expected-commit "${commit}"`
    : `${configure} --check-update --branch "${branch}"`];
}

export async function checkPluginUpdate(options: {
  branch?: string;
  pluginRoot?: string;
  dataDir?: string;
  manifestUrl?: string;
  commitUrl?: string;
} = {}): Promise<UpdateCheckResult> {
  return checkUpdateForInstall(options, detectInstallInfo(options.pluginRoot, options.dataDir));
}

async function checkUpdateForInstall(options: UpdateOptions, info: LocalInstallInfo): Promise<UpdateCheckResult> {
  const { branch, manifestUrl, customManifest, commitUrl } = resolveUpdateEndpoints(options);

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
    if (typeof commitJson?.sha === "string" && COMMIT_ID.test(commitJson.sha)) {
      remoteCommitSha = commitJson.sha.toLowerCase();
    }
    if (typeof commitJson?.commit?.message === "string") {
      remoteCommitMessage = commitJson.commit.message.split(/\r?\n/)[0].slice(0, 200);
    }
    remoteCommitDate = commitJson?.commit?.committer?.date || commitJson?.commit?.author?.date;
    remoteCommitUrl = typeof commitJson?.html_url === "string" ? commitJson.html_url : undefined;
  } catch (err) {
    commitCheckNote = `未能获取 ${branch} 分支的提交详情 (${err instanceof Error ? err.message : String(err)})，已按 plugin.json 版本号对比。`;
  }

  const pinnedManifest = !customManifest && remoteCommitSha
    ? DEFAULT_MANIFEST_URL.replace(`/${UPDATE_BRANCH}/plugin.json`,`/${remoteCommitSha}/plugin.json`) : manifestUrl;
  const manifestBuf = await fetchBoundedBuffer(pinnedManifest,MAX_JSON_BYTES,FETCH_TIMEOUT_MS,{Accept:"application/json"});
  let remoteMeta: { name?: string; version?: string };
  try { remoteMeta = JSON.parse(manifestBuf.toString("utf8")); }
  catch { throw new Error(`远程 ${branch} 分支 plugin.json 解析失败。`); }
  if (remoteMeta?.name !== UPDATE_REPO_NAME || typeof remoteMeta?.version !== "string" || !parseSemver(remoteMeta.version))
    throw new Error(`远程 ${branch} 分支 plugin.json 缺少有效的插件名称或 SemVer 版本号。`);
  const remoteVersion = remoteMeta.version.trim();
  let localFormal = info.officialCommitSha;
  let remoteFormal = officialCommit(remoteVersion);
  if (!customManifest && (!localFormal || !remoteFormal)) {
    try {
      const catalog:unknown = JSON.parse((await fetchBoundedBuffer(RELEASE_COMMITS_URL,MAX_JSON_BYTES,FETCH_TIMEOUT_MS)).toString("utf8"));
      localFormal ??= officialCommit(info.currentVersion,catalog);
      remoteFormal ??= officialCommit(remoteVersion,catalog);
    } catch { /* The bundled official mappings remain available offline. */ }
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
  } else if (remoteCommitSha && !info.localCommitSha && info.installMode !== "git") {
    updateAvailable = true;
    updateReason = "commit_unknown";
    commitCheckNote ??= "当前安装包未记录来源提交。确认更新可安装并记录本次核对的提交。";
  } else if (remoteCommitSha && options.branch !== undefined && info.localBranch && info.localBranch !== branch) {
    updateAvailable = true;
    updateReason = "branch_changed";
  } else if (info.localCommitSha && remoteCommitSha && remoteCommitSha !== info.localCommitSha.toLowerCase()) {
    updateAvailable = true;
    updateReason = "commit_ahead";
    if(info.installMode === "git" && info.localBranch === branch){
      try {
        // Check locally known ancestry without fetching or modifying the checkout.
        runGit(info.pluginRoot,["merge-base","--is-ancestor",remoteCommitSha,info.localCommitSha],5000);
        updateReason="local_ahead"; updateAvailable=false;
      } catch { /* Remote may not be fetched or branches may have diverged; apply checks exact SHA. */ }
    }
  } else if (info.dirty && remoteCommitSha && info.installMode !== "git") {
    updateAvailable = true;
    updateReason = "commit_ahead";
    commitCheckNote ??= "当前安装包由含本地修改的源码构建。确认更新可安装已核对的分支内容。";
  } else if(!info.localCommitSha || !remoteCommitSha) {
    updateReason = "version_match_only";
    commitCheckNote ??= `清单版本一致，但提交无法核实。请重新检查 ${branch} 分支。`;
  }

  if (info.gitOperation) commitCheckNote = [commitCheckNote,gitOperationAdvice(info.gitOperation)].filter(Boolean).join(" ");
  if (info.gitIndexLimited) {
    if (updateReason === "up_to_date") updateReason = "version_match_only";
    commitCheckNote = [commitCheckNote,limitedIndexAdvice].filter(Boolean).join(" ");
  }
  if (info.installMode === "host-profile") commitCheckNote = [commitCheckNote,hostProfileAdvice].filter(Boolean).join(" ");
  const checkedAt = new Date().toISOString();
  writeUpdateState(options.dataDir, { pluginRoot: info.pluginRoot, lastCheckedAt: checkedAt });

  return {
    ok: true,
    repository: UPDATE_REPO_URL,
    branch,
    pluginRoot: info.pluginRoot,
    installMode: info.installMode,
    currentVersion: info.currentVersion,
    isTestBuild: info.isTestBuild,
    localCommitSha: info.localCommitSha,
    localBranch: info.localBranch,
    dirty: info.dirty,
    remoteVersion,
    remoteIsTestBuild: isTestVersion(remoteVersion),
    ...(info.gitIndexLimited ? {gitIndexLimited:true as const} : {}),
    ...(info.gitOperation ? {gitOperation:info.gitOperation} : {}),
    localBuildKind: info.installMode === "git" && info.dirty === undefined ? "unknown" : buildKind(info.localCommitSha,localFormal,info.dirty),
    remoteBuildKind: buildKind(remoteCommitSha,remoteFormal),
    officialCommitSha:localFormal,
    remoteOfficialCommitSha:remoteFormal,
    remoteCommitSha,
    remoteCommitMessage,
    remoteCommitDate,
    remoteCommitUrl,
    updateAvailable,
    updateReason,
    checkedAt,
    ...(commitCheckNote ? { commitCheckNote } : {}),
    manualCommands: buildManualCommands(info,branch,remoteCommitSha),
  };
}

function extractArchiveToStage(zipBuf: Buffer, stageDir: string): void {
  let expanded = 0, entries = 0, regularFiles = 0;
  const names = new Set<string>();
  const register = releasePathRegistry();
  const unpacked = unzipSync(new Uint8Array(zipBuf), { filter: entry => {
    const directory = entry.name.endsWith("/");
    const name = directory ? entry.name.slice(0, -1) : entry.name;
    expanded += entry.originalSize;
    if (++entries > 10000 || entry.originalSize > 48 * 1024 * 1024 || expanded > 192 * 1024 * 1024)
      throw Error("更新包的解压大小或条目数超过上限，未安装。");
    if (names.has(name)) throw Error("更新压缩包包含重复的路径，未安装。");
    register(name, directory ? "directory" : "file");
    names.add(name);
    if (!directory) regularFiles++;
    return !directory;
  } });
  const keys = Object.keys(unpacked);
  if (keys.length !== regularFiles) throw Error("更新压缩包未能完整解码，未安装。");
  if (!keys.length) throw Error("下载的分支压缩包为空。");

  const first = keys[0].split("/")[0];
  const prefix = keys.every(k => k.startsWith(first + "/")) &&
    Object.hasOwn(unpacked, first + "/plugin.json") ? first + "/" : "";

  for (const [name, data] of Object.entries(unpacked)) {
    const rel = name.slice(prefix.length);
    // Do not bring repository metadata into any staged installation.
    if (rel.split("/")[0].toLowerCase() === ".git") continue;
    const dest = path.resolve(stageDir, rel);
    if (!isWithinDir(stageDir, dest) || dest === path.resolve(stageDir))
      throw Error("发现越界压缩条目: " + JSON.stringify(name));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data, { flag: "wx" });
  }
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

function isExecutableFile(candidatePath: string): boolean {
  try {
    const st = fs.statSync(candidatePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      fs.accessSync(candidatePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function findOfficialAgyCli(explicitPath?: string): string | null {
  const leaf = process.platform === "win32" ? "agy.exe" : "agy";
  const direct = explicitPath?.trim() || process.env.AGY_CLI?.trim();
  // An explicit but unavailable selection is not permission to switch CLIs.
  if (direct) return path.isAbsolute(direct) &&
    (process.platform !== "win32" || path.extname(direct).toLowerCase() === ".exe") &&
    isExecutableFile(direct) ? direct : null;
  const searchDirs: string[] = [];
  for (let dir of (process.env.PATH || "").split(path.delimiter)) {
    dir = dir.replace(/^"(.*)"$/, "$1");
    if (dir && path.isAbsolute(dir)) searchDirs.push(dir);
  }
  const home = os.homedir();
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA?.trim() || path.join(home, "AppData", "Local");
    searchDirs.push(
      path.join(localAppData, "Programs", "antigravity", "bin"),
      path.join(localAppData, "Antigravity", "bin"),
      path.join(localAppData, "Programs", "Antigravity"),
      path.join(home, ".gemini", "bin"),
    );
  } else {
    searchDirs.push(
      path.join(home, ".gemini", "bin"),
      path.join(home, ".local", "bin"),
      "/opt/antigravity/bin",
      "/usr/local/bin",
      ...(process.platform === "darwin" ? ["/Applications/Antigravity.app/Contents/Resources/app/bin"] : []),
    );
  }
  const seen = new Set<string>();
  for (const dir of searchDirs) {
    const resolvedDir = path.resolve(dir);
    if (seen.has(resolvedDir)) continue;
    seen.add(resolvedDir);
    const p = path.join(resolvedDir, leaf);
    if (isExecutableFile(p)) return p;
  }
  return null;
}

type UpdateOptions = {
  confirm?: boolean;
  branch?: string;
  expectedCommitSha?: string;
  pluginRoot?: string;
  dataDir?: string;
  manifestUrl?: string;
  commitUrl?: string;
  archiveUrl?: string;
  agyBin?: string;
};
const managedEntries = new Set([...MANAGED_SYNC_ENTRIES, ...sourceBundleRoots, "sidecars", BUNDLE_CHECKSUMS]);
export async function applyPluginUpdate(options: UpdateOptions = {}): Promise<UpdateApplyResult> {
  if (options.confirm !== true) throw Error("执行插件更新会替换当前插件文件，请传 confirm: true 明确确认。");
  let root: string;
  try { root=resolvePluginRoot(options.pluginRoot); }
  catch (error) {
    // During the manifest rename window a healthy secondary copy of the CLI
    // must be able to restore a named interrupted installation without plugin.json.
    const target=process.env.AGY_COMFYUI_PLUGIN_ROOT?.trim() || options.pluginRoot;
    if(!target || !fs.lstatSync(path.join(target,BUNDLE_TRANSACTION_DIR),{throwIfNoEntry:false})?.isDirectory())
      throw error;
    root=path.resolve(target);
  }
  // Derive the sibling lock from the installed directory itself. Otherwise
  // two caller spellings (e.g. a Windows junction and its target) can hold two
  // different locks while renaming files in the same installation.
  root = fs.realpathSync(root);
  if (isReceiptlessHostProfile(root)) throw Error(hostProfileAdvice);
  if (hasMixedInstall(root)) throw Error(mixedInstallAdvice);
  if (options.dataDir) {
    const dataDir = updateStorageOutsideInstall(root,options.dataDir);
    updateStorageOutsideInstall(root,path.join(dataDir,"updates"));
    updateStorageOutsideInstall(root,path.join(dataDir,"update-state.json"));
    options = { ...options, dataDir };
  }
  const release = await locks.lock(root, { realpath:false, stale:300000, retries:0,
    lockfilePath:root+".agy-comfyui-update.lock" });
  try {
    // This precedes version detection: a crash may have replaced plugin.json but
    // not the runtime, so "up to date" would otherwise leave a mixed install.
    if (isStandardManagedPath(root)) {
      if (isReceiptlessHostProfile(root)) throw Error(hostProfileAdvice);
      if (fs.lstatSync(path.join(root,BUNDLE_TRANSACTION_DIR),{throwIfNoEntry:false}))
        throw Error("宿主插件目录存在便携更新恢复记录，已保留目录与记录；请核对原安装方式，未自动恢复。");
    } else {
      recoverBundleSwap(root, managedEntries);
    }
    if (hasMixedInstall(root)) throw Error(mixedInstallAdvice);
    verifiedLocalVersion(root);
    return await applyCheckedUpdate(options, root);
  } finally { await release(); }
}
async function applyCheckedUpdate(options: UpdateOptions, root: string): Promise<UpdateApplyResult> {
  const before = inspectPluginRoot(root, options.dataDir);
  if (before.gitOperation) throw Error(gitOperationAdvice(before.gitOperation));
  if (before.gitIndexLimited) throw Error(limitedIndexAdvice);
  const check = await checkUpdateForInstall(options, before);
  const info = inspectPluginRoot(root, options.dataDir);
  if (info.gitOperation) throw Error(gitOperationAdvice(info.gitOperation));
  if (info.currentVersion !== before.currentVersion || info.installMode !== before.installMode ||
      info.localCommitSha !== before.localCommitSha || info.localBranch !== before.localBranch ||
      info.dirty !== before.dirty || info.gitIndexLimited !== before.gitIndexLimited || info.receiptSidecar !== before.receiptSidecar)
    throw Error("检测后本地安装已变化，未更新。请重新检查。");
  if (info.installMode === "host-profile") throw Error(hostProfileAdvice);
  const { archiveUrl } = resolveUpdateEndpoints(options);
  const branch = check.branch;
  if (options.expectedCommitSha !== undefined &&
      (!COMMIT_ID.test(options.expectedCommitSha) || options.expectedCommitSha.toLowerCase() !== check.remoteCommitSha))
    throw Error(`检测后 ${branch} 的目标提交已变化或无法确认，请重新检测后再更新。`);
  const updateLabel = check.remoteBuildKind === "experimental" ? "实验版本更新" : "插件更新";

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
      message: `本地版本或所选分支提交领先于 ${branch} (${info.currentVersion})，已拒绝降级覆盖。`,
    };
  }

  if (!check.updateAvailable && (check.updateReason === "up_to_date" || check.updateReason === "version_match_only")) {
    return {
      ok: true,
      updated: false,
      alreadyUpToDate: check.updateReason === "up_to_date",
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
      newBuildKind: check.remoteBuildKind,
      message: check.updateReason==="version_match_only" ? `清单版本相同 (${info.currentVersion})，提交未核实。` : `当前已是 GitHub ${branch} 分支最新版本 (${info.currentVersion})。`,
    };
  }

  if (!check.remoteCommitSha)
    throw Error(`无法确认官方 ${branch} 分支的完整提交 ID，请稍后重新检查。`);
  const remoteCommitSha = check.remoteCommitSha;
  if (info.installMode === "managed" && !isStandardManagedPath(info.pluginRoot))
    throw Error("当前目录不是本机配置中的标准受管安装；未执行受管卸载或覆盖。");

  if (info.installMode === "git") {
    if (info.dirty !== false) {
      throw new Error("当前 Git 工作区存在未提交的本地修改，已中止更新；请先提交更改或妥善保存后恢复干净的工作区。");
    }
    const switching = info.localBranch !== branch;
    if (switching && options.branch === undefined) {
      throw new Error(`当前位于分支 "${info.localBranch}"，请明确选择要更新的分支。`);
    }
    // origin may be a fork and main can move between the API check and git fetch.
    // Validate the exact fetched commit *before* it can replace this checkout.
    runGit(info.pluginRoot, ["fetch", "--no-tags", "origin", `refs/heads/${branch}`], 30000);
    const fetched = runGit(info.pluginRoot, ["rev-parse", "FETCH_HEAD^{commit}"], 5000);
    if (fetched.toLowerCase() !== remoteCommitSha) {
      throw new Error(`获取的 origin/${branch} 与本次检查的官方提交不一致，请重新检查。`);
    }
    const remoteJson = runGit(info.pluginRoot, ["show", `${fetched}:plugin.json`], 10000);
    const parsedRemote = JSON.parse(remoteJson) as { name?: string; version?: string };
    if (parsedRemote?.name !== UPDATE_REPO_NAME || !parsedRemote?.version || !parseSemver(parsedRemote.version)) {
      throw new Error(`origin/${branch} 的 plugin.json 校验失败。`);
    }
    if (parsedRemote.version !== check.remoteVersion) {
      throw new Error("获取的插件清单版本与本次检查不一致，未合并。请重新检查。");
    }
    // A symbolic link is also a Git blob. Accept only regular tracked files,
    // before moving HEAD or replacing the currently installed runtime.
    for (const rel of REQUIRED_RUNTIME_FILES) {
      const entry = runGit(info.pluginRoot, ["ls-tree", "--full-tree", fetched, "--", rel], 5000);
      if (!/^100(?:644|755) blob [a-f0-9]+\t/.test(entry)) {
        throw new Error(`origin/${branch} 缺少常规运行文件 ${rel}，未更新。`);
      }
    }
    // A maintainer's local main may contain additional commits; 'merge --ff-only'
    // would print Already up to date and we would misreport a successful update.
    const readBranchHead = () => {
      try { return runGit(info.pluginRoot,["rev-parse","--verify","--quiet",`refs/heads/${branch}`],5000); }
      catch (error) {
        if ((error as {status?:number}).status === 1) return undefined; // branch does not exist
        throw error;
      }
    };
    const branchHead = switching ? readBranchHead() : info.localCommitSha;
    if (branchHead && runGit(info.pluginRoot, ["merge-base", branchHead, fetched],5000) !== branchHead)
      throw Error(`本地 ${branch} 领先或与官方提交分叉，无法快进。`);
    const activeOperation = currentGitOperation(info.pluginRoot);
    if (activeOperation) throw Error(gitOperationAdvice(activeOperation));
    if (limitedCheckoutIndex(info.pluginRoot)) throw Error(limitedIndexAdvice);
    if (runGit(info.pluginRoot,["status","--porcelain","--untracked-files=normal"],5000) ||
        runGit(info.pluginRoot,["rev-parse","HEAD"],5000) !== info.localCommitSha ||
        runGit(info.pluginRoot,["rev-parse","--abbrev-ref","HEAD"],5000) !== info.localBranch ||
        (switching && readBranchHead() !== branchHead))
      throw Error("检测后本地工作区已变化，请重新检查。");
    if (switching) {
      // A switch to the old tip followed by a merge leaves the user on the
      // wrong branch if Git refuses to overwrite a local file. Let Git move
      // the selected ref only after a successful checkout of the final tip.
      // The ancestry and ref checks above restrict --force-create to a
      // checked fast-forward; there is no forced checkout or data removal.
      if (branchHead === fetched) runGit(info.pluginRoot,["switch","--no-guess","--no-overwrite-ignore","--",branch],25000);
      else if (branchHead) runGit(info.pluginRoot,["switch","--no-overwrite-ignore","--force-create",branch,fetched],25000);
      else runGit(info.pluginRoot,["switch","--no-overwrite-ignore","--create",branch,fetched],25000);
    } else if (branchHead && branchHead !== fetched) {
      // Fast-forwarding normally overwrites ignored files when the incoming
      // ref tracks the same path. Treat those files as operator data.
      runGit(info.pluginRoot, ["merge", "--ff-only", "--no-overwrite-ignore", fetched], 25000);
    }
    const newVersion = validateExtractedPluginDir(info.pluginRoot);
    const newSha = runGit(info.pluginRoot, ["rev-parse", "HEAD"], 5000);
    if (newSha.toLowerCase() !== remoteCommitSha || newVersion !== check.remoteVersion)
      throw Error("更新后本地提交或版本与目标不一致，请核对工作区。");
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
      method: switching ? "git_branch_switch" : "git_fast_forward",
      requiresReload: true,
      repository: check.repository,
      branch: check.branch,
      pluginRoot: info.pluginRoot,
      installMode: info.installMode,
      previousVersion: info.currentVersion,
      newVersion,
      previousSha: info.localCommitSha,
      newSha,
      newBuildKind: check.remoteBuildKind,
      message: `${updateLabel}已完成，origin/${branch} · ${newVersion} (${newSha.slice(0,7)})。重载 Antigravity 插件或重启 MCP 服务后生效。`,
    };
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-comfyui-update-"));
  let keepStage = false;
  try {
    // A branch archive can advance independently of the version/commit displayed to
    // the user. For production downloads select GitHub's immutable commit archive.
    const pinnedUrl = `${UPDATE_REPO_URL}/archive/${remoteCommitSha}.zip`;
    if (archiveUrl && archiveUrl !== DEFAULT_ARCHIVE_URL && archiveUrl !== pinnedUrl &&
        !loopbackHost(new URL(archiveUrl).hostname))
      throw Error("更新包地址必须指向已核对的提交。");
    const downloadUrl = archiveUrl && archiveUrl !== DEFAULT_ARCHIVE_URL ? archiveUrl : pinnedUrl;
    const zipBuf = await fetchBoundedBuffer(downloadUrl, MAX_ARCHIVE_BYTES, ARCHIVE_TIMEOUT_MS);
    extractArchiveToStage(zipBuf, stageDir);
    const stagedVersion = validateExtractedPluginDir(stageDir);

    if (stagedVersion !== check.remoteVersion) {
      throw new Error("下载包版本与本次检查的 plugin.json 不一致，未安装。请重新检查。");
    }
    if (compareSemver(stagedVersion, info.currentVersion) < 0) {
      throw new Error(`远程包版本 (${stagedVersion}) 低于当前版本 (${info.currentVersion})，已中止。`);
    }
    atomicWriteJson(path.join(stageDir,BUILD_ORIGIN),{version:stagedVersion,commit:remoteCommitSha,branch,dirty:false});

    if (info.installMode === "managed") {
      const agyCli = findOfficialAgyCli(options.agyBin);
      const oldManage = path.join(info.pluginRoot, "scripts", "windows", "manage.mjs");
      const newManage = path.join(stageDir, "scripts", "windows", "manage.mjs");
      for (const file of [oldManage, newManage])
        if (!fs.lstatSync(file, {throwIfNoEntry:false})?.isFile())
          throw Error("找不到受管安装脚本，未卸载或更新：" + file);
      const sidecarFlag = info.receiptSidecar ? ["--with-sidecar"] : [];
      const stageManualResult = (message: string): UpdateApplyResult => {
        const updatesRoot = updateStorageOutsideInstall(root, options.dataDir
          ? path.join(options.dataDir, "updates")
          : path.join(os.tmpdir(), "agy-comfyui-updates"));
        fs.mkdirSync(updatesRoot, { recursive: true });
        const stagedPersistent = fs.mkdtempSync(path.join(updatesRoot, `update-${stagedVersion}-`));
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
          newBuildKind:check.remoteBuildKind,
          message: message + " 先在安装目录之外修正 CLI 并验证候选；仅验证成功后，在该目录外运行原插件的带提交校验的更新命令。不要先卸载，停用或状态不明时请保留现有安装。",
          manualCommands: [
            `node ${commandPath(path.join(stagedPersistent, "scripts", "windows", "manage.mjs"))} validate${info.receiptSidecar ? " --with-sidecar" : ""}`,
            ...buildManualCommands(info, branch, remoteCommitSha),
          ],
        };
      };

      const winProcessLocksRoot =
        process.platform === "win32" && isWithinDir(info.pluginRoot, process.cwd());

      if (agyCli && !winProcessLocksRoot && fs.existsSync(oldManage) && fs.existsSync(newManage)) {
        const extraEnv = {
          ...process.env,
          AGY_CLI: agyCli,
          PATH: `${path.dirname(agyCli)}${path.delimiter}${process.env.PATH || ""}`,
        };
        const leaf = process.platform === "win32" ? "agy.exe" : "agy";
        if (path.relative(agyCli, path.join(path.dirname(agyCli), leaf)) !== "") {
          // Older installers only look for the canonical basename on PATH.
          // Never let them use a different CLI than rollback would use.
          const supportsPinnedCli = (manager: string) => {
            try {
              const reported = JSON.parse(execFileSync(process.execPath, [manager, "cli-path"], {
                cwd: stageDir, env: extraEnv, encoding: "utf8", timeout: 10000, windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"],
              }));
              return typeof reported?.path === "string" && path.isAbsolute(reported.path) &&
                path.relative(agyCli, reported.path) === "";
            } catch { return false; }
          };
          if (!supportsPinnedCli(oldManage) || !supportsPinnedCli(newManage))
            return stageManualResult("当前或目标版本的管理脚本不能确认 AGY_CLI 指定的非标准名称；未卸载。请先确保终端 PATH 选择的是同一官方 CLI（agy 或 agy.exe），再手动升级。");
        }
        execFileSync(process.execPath, [newManage, "validate", ...sidecarFlag], {
          cwd: stageDir,
          env: extraEnv,
          encoding: "utf8",
          timeout: 45000,
          windowsHide: true,
        });
        // Run oldManage from stageDir (never info.pluginRoot) so the child
        // process never holds an OS directory handle lock on info.pluginRoot.
        const checked = JSON.parse(execFileSync(process.execPath, [oldManage, "inspect"], {
          cwd: stageDir,
          env: extraEnv,
          encoding: "utf8",
          timeout: 45000,
          windowsHide: true,
        }));
        if (checked.installed !== true || checked.version !== info.currentVersion || checked.integrity !== "verified") {
          throw Error("无法核验当前受管版本，未卸载。");
        }
        // Removing then installing a disabled plugin enables it in AGY, even
        // when the exact same receipt is restored on rollback. A file update
        // does not authorize changing the operator's enablement preference.
        if (checked.pluginEnabled !== true)
          throw Error("当前插件已停用或无法确认启用状态；重装可能自动启用，未卸载或更新。要保持停用请保留现有安装。");
        // A positive inspect is a snapshot, not a condition on the later uninstall.
        // Do not fall back to an unconditional uninstall when an older manager
        // cannot recheck this preference inside its own operation.
        if (checked.canRequireEnabledForUninstall !== true)
          throw Error("当前管理脚本不能在卸载时复核插件是否仍启用，未卸载或更新。请保留现有安装。");
        const updatesRoot = updateStorageOutsideInstall(root, path.join(options.dataDir || path.join(os.homedir(), ".gemini", "agy-comfyui"), "updates"));
        const common = { env: extraEnv, encoding: "utf8" as const, timeout: 120000, windowsHide: true };
        // A managed installer can exit successfully even when it didn't install
        // the intended build. Equal manifest versions are common on this branch.
        // Capture the candidate before handing it to another process; compare the
        // installed runtime and host readback before discarding the old backup.
        const fingerprint = (dir:string, rel:string) => {
          const file = path.join(dir, rel);
          if (!fs.lstatSync(file, {throwIfNoEntry:false})?.isFile()) throw Error("未找到预期的安装文件：" + rel);
          return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
        };
        const expectedRuntime = [...REQUIRED_RUNTIME_FILES, BUILD_ORIGIN, "rules/AGENTS.md", "scripts/windows/manage.mjs",
          ...(info.receiptSidecar ? ["sidecars/comfyui-watcher/sidecar.json"] : [])]
          .map(rel => [rel, fingerprint(stageDir, rel)] as const);
        const backup = snapshotManagedInstall(info.pluginRoot, updatesRoot);
        const backupInspect = () => JSON.parse(execFileSync(process.execPath,
          [path.join(backup, "scripts", "windows", "manage.mjs"), "inspect"], { ...common, cwd: stageDir }));
        const cleanupWarning = managedHandoff(backup, () => {
          execFileSync(process.execPath, [oldManage, "uninstall", "--require-enabled"], { ...common, cwd: stageDir });
          execFileSync(process.execPath, [newManage, "install", ...sidecarFlag], { ...common, cwd: stageDir });
          const actual = backupInspect();
          if (actual.installed !== true || actual.integrity !== "verified" || actual.version !== stagedVersion ||
              actual.hostRegistration !== "recognized" || actual.pluginEnabled !== true ||
              actual.sidecarDefinition !== info.receiptSidecar ||
              expectedRuntime.some(([rel, hash]) => fingerprint(info.pluginRoot, rel) !== hash))
            throw Error("受管安装的宿主登记、启用状态或运行文件与目标提交不一致。");
        }, () => {
          const rows = JSON.parse(execFileSync(agyCli, ["plugin", "list", "--json"], { ...common, cwd: stageDir }));
          return Array.isArray(rows) && !rows.some((row) => String(row?.name).toLowerCase() === UPDATE_REPO_NAME)
            && !fs.lstatSync(info.pluginRoot, { throwIfNoEntry: false });
        }, () => {
          execFileSync(agyCli, ["plugin", "install", backup], { ...common, cwd: stageDir });
          const restored = backupInspect();
          const receipt = "agy-comfyui.install-receipt.json";
          if (restored.version !== info.currentVersion || restored.installed !== true || restored.integrity !== "verified" ||
              restored.pluginEnabled !== true || restored.sidecarDefinition !== info.receiptSidecar ||
              fingerprint(info.pluginRoot, receipt) !== fingerprint(backup, receipt)) {
            throw Error("没有原版恢复成功的收据。");
          }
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
          newBuildKind:check.remoteBuildKind,
          message: `已通过 agy 完成${updateLabel}，${branch} · ${stagedVersion}。重载 Antigravity 后生效。${cleanupWarning ?? ""}`,
        };
      }

      return stageManualResult(
        winProcessLocksRoot
          ? "当前 MCP 服务运行目录位于插件安装目录内（Windows 无法卸载自身工作目录）；已准备候选文件，尚未完成正式宿主验证。"
          : !agyCli && (options.agyBin?.trim() || process.env.AGY_CLI?.trim())
            ? "指定的 AGY_CLI 不可用，未回退到另一 CLI 或卸载；请修正该设置后再升级。"
          : "当前为受管安装目录，且 MCP 运行环境未检测到 agy CLI；已准备候选文件，尚未完成正式宿主验证。",
      );
    }

    // bundle mode: sync validated entries cleanly without deleting user data/node_modules
    const sourceBundle = prepareBundleLayout(info.pluginRoot, stageDir);
    const entriesToSync = [...new Set([...MANAGED_SYNC_ENTRIES, ...(sourceBundle ? sourceBundleRoots : [])])];
    if (fs.existsSync(path.join(info.pluginRoot, "sidecars"))) {
      entriesToSync.push("sidecars");
    }
    if (stageBundleChecksums(info.pluginRoot, stageDir, entriesToSync)) entriesToSync.push(BUNDLE_CHECKSUMS);
    swapBundleEntries(info.pluginRoot,stageDir,managedEntries,entriesToSync);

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
      newBuildKind:check.remoteBuildKind,
      message: `${updateLabel}已完成，${branch} · ${stagedVersion} (${remoteCommitSha.slice(0,7)})。重载 Antigravity 插件后生效。${sourceBundle ? "已同步源码与锁文件；再次构建前请在源码目录运行 npm ci。" : ""}`,
    };
  } finally {
    if (!keepStage) {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
  }
}
