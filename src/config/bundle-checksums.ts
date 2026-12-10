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
  for (const name of baseline.keys()) if (selected.has(name.split("/")[0])) baseline.delete(name);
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
