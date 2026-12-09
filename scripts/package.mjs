import { zipSync } from "fflate";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validatePluginDirectory } from "./validate-plugin.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
const version = pkgJson.version || "0.1.0";

const releaseRoot = path.join(rootDir, "release");
const stagedPluginDir = path.join(releaseRoot, "agy-comfyui");
const zipOutPath = path.join(releaseRoot, `agy-comfyui-v${version}.zip`);

fs.rmSync(stagedPluginDir, { recursive: true, force: true });
fs.mkdirSync(stagedPluginDir, { recursive: true });

const INCLUDE_ENTRIES = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "sidecars",
  "rules",
  "skills",
  "assets",
  "dist",
  "LICENSE",
  "NOTICE",
  "README.md",
  "scripts/install.ps1",
  "scripts/install.cmd",
  "scripts/uninstall.ps1",
];

function copyRecursive(src, dst) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const child of fs.readdirSync(src)) {
      copyRecursive(path.join(src, child), path.join(dst, child));
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

for (const entry of INCLUDE_ENTRIES) {
  const src = path.join(rootDir, entry);
  if (fs.existsSync(src)) {
    copyRecursive(src, path.join(stagedPluginDir, entry));
  }
}

// Validate staged bundle strictly before zipping
const validation = validatePluginDirectory(stagedPluginDir);
if (!validation.valid) {
  for (const err of validation.errors) {
    console.error("Staged release error:", err);
  }
  process.exit(1);
}

const zipEntries = {};
function collectZip(dir, prefix) {
  for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, child.name);
    const rel = prefix ? `${prefix}/${child.name}` : child.name;
    if (child.isDirectory()) {
      collectZip(full, rel);
    } else {
      zipEntries[`agy-comfyui/${rel}`] = new Uint8Array(fs.readFileSync(full));
    }
  }
}
collectZip(stagedPluginDir, "");

const zipBytes = zipSync(zipEntries, { level: 9 });
fs.writeFileSync(zipOutPath, zipBytes);

console.log(`Packaged installable Antigravity plugin:`);
console.log(`  - Folder: ${stagedPluginDir}`);
console.log(`  - Zip:    ${zipOutPath} (${(zipBytes.byteLength / 1024).toFixed(1)} KB)`);
