import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const repo = path.resolve(import.meta.dirname, "..");
const manager = "scripts/windows/manage.mjs";
const receipt = "agy-comfyui.install-receipt.json";
const leaf = process.platform === "win32" ? "agy.exe" : "agy";
const alternateLeaf = process.platform === "win32" ? "agy-review.exe" : "agy-review";
const sha = "c".repeat(40);
const published = [
  "plugin.json", "mcp_config.json", "hooks.json", "dist/mcp-server.mjs",
  "dist/ui/studio.html", "dist/ui/inline-card.html", "dist/hook.mjs", "dist/sidecar.mjs",
  "dist/scoped/configure.mjs", "dist/scoped/hook.mjs", "skills/comfyui-studio/SKILL.md",
  "rules/AGENTS.md", "assets/logo.svg", "sidecars/comfyui-watcher/sidecar.json",
  "package.json", "src/mcp/server.ts", "scripts/build.mjs", "Install.ps1", "Uninstall.ps1",
  manager, "scripts/windows/verify-runtime.mjs", "scripts/windows/release-paths.mjs",
];
const manifest = await fs.readFile(path.join(repo, "plugin.json"));
const write = async (root, rel, bytes) => {
  const full = path.join(root, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, bytes);
};
async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agy CLI selection ")));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 }));
  const home = path.join(root, "home"), tmp = path.join(root, "tmp"), bin = path.join(root, "bin");
  const plugin = path.join(home, ".gemini", "config", "plugins", "agy-comfyui");
  await Promise.all([fs.mkdir(home), fs.mkdir(tmp), fs.mkdir(bin)]);
  const env = {
    PATH: [path.dirname(process.execPath), bin].join(path.delimiter),
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home,
    TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  return { root, home, plugin, bin, env, opts: { cwd: root, env, timeout: 30000, windowsHide: true } };
}

async function serveArchive(t, bytes, env, commit = sha) {
  const requests = [];
  const srv = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === "/manifest") res.end(manifest);
    else if (req.url === "/commit") res.end(JSON.stringify({ sha: commit }));
    else if (req.url === "/bundle.zip") res.end(bytes);
    else { res.statusCode = 404; res.end(); }
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => new Promise(resolve => { srv.close(resolve); srv.closeAllConnections(); }));
  const origin = "http://127.0.0.1:" + srv.address().port;
  Object.assign(env, {
    AGY_COMFYUI_NO_POINTER: "1",
    AGY_COMFYUI_UPDATE_MANIFEST_URL: origin + "/manifest",
    AGY_COMFYUI_UPDATE_COMMIT_URL: origin + "/commit",
    AGY_COMFYUI_UPDATE_ARCHIVE_URL: origin + "/bundle.zip",
  });
  return requests;
}
const jsonResult = async promise => JSON.parse((await promise).stdout);
const update = (opts, commit = sha) => jsonResult(run(process.execPath, [
  process.env.AGY_TEST_CONFIGURE || path.join(repo, "dist/scoped/configure.mjs"),
  "--update", "--expected-commit", commit,
], opts));

export { run, repo, fixture, serveArchive, jsonResult, update, sha, receipt, leaf, alternateLeaf, manifest, published, manager, write };
