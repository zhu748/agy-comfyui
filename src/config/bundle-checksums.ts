import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFile } from "./paths.js";
import { assertReleasePath, releasePathRegistry } from "../../scripts/windows/release-paths.mjs";

export const BUNDLE_CHECKSUMS = "SHA256SUMS.txt";
const maxManifestBytes = 16 * 1024 * 1024;
const fileStat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });

// Update only the checksum rows for entries supplied by the pinned archive.
// Never re-hash untouched local files to make a modified file appear verified.
// This is a local integrity inventory, not a signature or publisher receipt.
export function stageBundleChecksums(root: string, stage: string, swap: readonly string[]): boolean {
  const current = path.join(root, BUNDLE_CHECKSUMS);
  const previous = fileStat(current);
  if (!previous) return false; // Raw source archives have no generated inventory.
  const invalid = "当前安装包的 SHA256SUMS.txt 无法核验，未更新。请从完整发行包重新解压。";
  if (!previous.isFile() || previous.size > maxManifestBytes) throw Error(invalid);
  const baseline = new Map<string, string>();
  const baselinePaths = releasePathRegistry();
  baselinePaths(BUNDLE_CHECKSUMS);
  for (const line of fs.readFileSync(current, "utf8").split(/\r?\n/)) {
    if (!line) continue;
    const row = /^([a-f0-9]{64})  (.+)$/.exec(line);
    if (!row || row[2].toUpperCase() === BUNDLE_CHECKSUMS || baseline.has(row[2])) throw Error(invalid);
    try { baselinePaths(row[2]); } catch { throw Error(invalid); }
    baseline.set(row[2], row[1]);
  }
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
