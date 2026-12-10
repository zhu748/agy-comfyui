import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import layout from "../../scripts/package-layout.json" with {type:"json"};
import { atomicWriteFile } from "./paths.js";
import { assertReleasePath, parseReleaseChecksums, releasePathRegistry } from "../../scripts/windows/release-paths.mjs";

export const BUNDLE_CHECKSUMS = "SHA256SUMS.txt";
const maxManifestBytes = 16 * 1024 * 1024;
const fileStat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

// A source ZIP must retain buildable source from the same revision as dist.
export const sourceBundleRoots = [...new Set(layout.sourceOnly.map(rel => rel.split("/")[0]))];
export function prepareBundleLayout(root: string, stage: string): boolean {
  const sums = path.join(root, BUNDLE_CHECKSUMS), stat = fileStat(sums);
  const rawSource = fileStat(path.join(root, "src/mcp/server.ts"))?.isFile() &&
    fileStat(path.join(root, "package.json"))?.isFile();
  const declaration = path.join(stage, "scripts/package-layout.json");
  const candidate = fileStat(declaration);
  let source = false;
  if (stat) {
    if (!stat.isFile() || stat.size > maxManifestBytes) throw Error("当前安装包的 SHA256SUMS.txt 无法核验，未更新。");
    const rows = parseReleaseChecksums(fs.readFileSync(sums, "utf8"));
    // The swap only sees roots present in the candidate, and sidecars are
    // optional in older layouts. A missing root must not preserve yesterday's
    // bytes (or stay missing) while provenance is advanced to the new commit.
    const dirs = new Set<string>();
    for (const rel of rows.keys()) {
      for (let i = rel.indexOf("/"); i >= 0; i = rel.indexOf("/", i+1)) dirs.add(rel.slice(0,i));
    }
    // Pre-layout releases did not declare the surrounding documentation. If
    // not supplied, leave such local files and their original hashes alone.
    // Host launch and registration inputs, however, must not be mixed.
    const required = candidate ? layout.common : ["plugin.json", "mcp_config.json", "hooks.json",
      "Install.ps1", "Uninstall.ps1", "scripts/windows", "sidecars", "rules", "skills", "dist"];
    for (const rel of new Set([...required, "rules/AGENTS.md", "skills/comfyui-studio/SKILL.md",
      "scripts/windows/manage.mjs", "sidecars/comfyui-watcher/sidecar.json"])) {
      const directory = dirs.has(rel);
      if (!directory && !rows.has(rel)) continue; // absent in the installed edition
      const sameKind = (base: string) => {
        const st = fileStat(path.join(base,rel));
        return directory ? st?.isDirectory() : st?.isFile();
      };
      if (!sameKind(root)) throw Error("当前发行包存在本地改动或缺失，未更新：" + rel);
      if (!sameKind(stage)) throw Error("目标提交缺少既有发行组件，未更新：" + rel);
    }
    source = rows.has("src/mcp/server.ts") || rows.has("package-lock.json");
  }
  if (!source && rawSource) {
    throw Error("当前源码目录缺少可核验的源码包清单，无法安全原地更新。请将目标提交的完整源码解压到新目录，或从干净 Git 检出更新。");
  }
  const mismatch = "目标版本使用不同或不完整的发行布局，未原地更新。请将目标版本的完整发行包解压到新目录。";
  if (candidate) {
    if (!candidate.isFile() || candidate.size > 64 * 1024) throw Error(mismatch);
    let next: Record<string, unknown>;
    try { next = JSON.parse(fs.readFileSync(declaration, "utf8")); } catch { throw Error(mismatch); }
    for (const key of ["common", "sourceOnly"] as const) {
      const values = next?.[key];
      if (!Array.isArray(values) || values.some(v => typeof v !== "string") ||
          JSON.stringify([...values].sort()) !== JSON.stringify([...layout[key]].sort())) throw Error(mismatch);
    }
  } else {
    // Older releases kept their layout inline. A new packager without its
    // declared input is not one of those older releases.
    const packager = path.join(stage, "scripts/package.mjs");
    if (fileStat(packager)?.isFile() && fs.readFileSync(packager,"utf8").includes("./package-layout.json"))
      throw Error(mismatch);
  }
  if (source) {
    for (const rel of [...layout.sourceOnly, "src/mcp/server.ts", "scripts/build.mjs", "scripts/package.mjs"]) {
      const st = fileStat(path.join(stage, rel));
      if (!(["src", "tests", "scripts", ".github", "docs/upstream"].includes(rel) ? st?.isDirectory() : st?.isFile()))
        throw Error("目标提交缺少完整源码包条目，未更新：" + rel);
    }
  } else if (stat) {
    // GitHub commit archives contain developer files not shipped in the runtime ZIP.
    // Filter only the temporary candidate. Existing files are checked before swap.
    for (const group of ["scripts", "docs"]) {
      const dir = path.join(stage, group);
      if (!fileStat(dir)?.isDirectory()) continue;
      const keep = new Set(layout.common.filter(rel => rel.startsWith(group + "/")).map(rel => rel.split("/")[1]));
      for (const leaf of fs.readdirSync(dir))
        if (!keep.has(leaf)) fs.rmSync(path.join(dir, leaf), {recursive:true, force:true});
    }
  }
  return source;
}

// Update only the checksum rows for entries supplied by the pinned archive.
// Never re-hash untouched local files to make a modified file appear verified.
// This is a local integrity inventory, not a signature or publisher receipt.
export function stageBundleChecksums(root: string, stage: string, swap: readonly string[]): boolean {
  const current = path.join(root, BUNDLE_CHECKSUMS);
  const previous = fileStat(current);
  if (!previous) return false; // Raw source archives have no generated inventory.
  const invalid = "当前安装包的 SHA256SUMS.txt 无法核验，未更新。请从完整发行包重新解压。";
  if (!previous.isFile() || previous.size > maxManifestBytes) throw Error(invalid);
  let baseline: Map<string, string>;
  try { baseline = parseReleaseChecksums(fs.readFileSync(current, "utf8")); }
  catch { throw Error(invalid); }
  if (!baseline.has("plugin.json")) throw Error(invalid);

  const selected = new Set(swap.filter(rel => fileStat(path.join(stage, rel))));
  // Each selected top-level directory is replaced as a unit. A valid
  // inventory is not permission to discard edits or locally added files.
  // Inspect only the roots this update will replace; leave every other
  // checksum row (including locally edited files) exactly as it was.
  const remaining = new Map<string, string>();
  const managedDirs = new Set<string>();
  for (const [name, hash] of baseline) {
    if (!selected.has(name.split("/")[0])) continue;
    remaining.set(name, hash);
    let parent = name;
    while (parent.includes("/")) {
      parent = parent.slice(0, parent.lastIndexOf("/"));
      managedDirs.add(parent);
    }
  }
  const changed = (rel: string): never => {
    throw Error("更新将覆盖本地改动、缺失或不在原校验清单内的内容，未更新。请先备份并使用干净的发行包：" + JSON.stringify(rel));
  };
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const checkLocal = (rel: string) => {
    const full = path.join(root, rel), st = fileStat(full);
    if (st?.isDirectory() && managedDirs.has(rel)) {
      for (const leaf of fs.readdirSync(full)) checkLocal(rel + "/" + leaf);
      return;
    }
    const hash = remaining.get(rel);
    if (!st?.isFile() || !hash) return changed(rel);
    const digest = createHash("sha256");
    const fd = fs.openSync(full, "r");
    try {
      for (let read; (read = fs.readSync(fd, buffer, 0, buffer.length, null));)
        digest.update(buffer.subarray(0, read));
    } finally { fs.closeSync(fd); }
    if (digest.digest("hex") !== hash) changed(rel);
    remaining.delete(rel);
    baseline.delete(rel);
  };
  for (const rel of selected) {
    // Entirely new roots may be added if neither the inventory nor the
    // installation already owns them. Missing tracked files are edits too.
    if (fileStat(path.join(root, rel))) checkLocal(rel);
  }
  if (remaining.size) changed(remaining.keys().next().value!);
  const visit = (rel: string) => {
    assertReleasePath(rel);
    const full = path.join(stage, rel), st = fs.lstatSync(full);
    if (st.isDirectory()) {
      for (const leaf of fs.readdirSync(full)) visit(rel + "/" + leaf);
    } else if (st.isFile()) {
      baseline.set(rel, createHash("sha256").update(fs.readFileSync(full)).digest("hex"));
    } else {
      throw Error("更新包包含非普通文件，未更新。");
    }
  };
  for (const rel of selected) visit(rel);
  const nextPaths = releasePathRegistry();
  nextPaths(BUNDLE_CHECKSUMS);
  for (const rel of baseline.keys()) nextPaths(rel);
  const sums = [...baseline.keys()].sort().map(rel => `${baseline.get(rel)}  ${rel}`).join("\n") + "\n";
  if (Buffer.byteLength(sums) > maxManifestBytes) throw Error("更新包的文件校验清单过大，未更新。");
  atomicWriteFile(path.join(stage, BUNDLE_CHECKSUMS), sums);
  return true;
}
