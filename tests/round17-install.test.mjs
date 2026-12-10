import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { zipSync } from "fflate";
import { configureDirectories } from "../src/merged/directory-policy.ts";
import { PluginStore } from "../src/store/store.ts";

process.env.AGY_COMFYUI_NO_POINTER = "1";
const exec = promisify(execFile);
const repo = path.resolve(import.meta.dirname, "..");
const configure = path.join(repo, "dist", "scoped", "configure.mjs");
async function fixture(t) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "agy release r17 "));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  return fs.realpath(temporary);
}
async function put(root, file, data) {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, data);
}
function env(root) {
  const home = path.join(root, "home");
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    AGY_COMFYUI_DATA_DIR: path.join(root, "shared"),
    AGY_COMFY_HOME: path.join(root, "private"),
    AGY_COMFYUI_NO_POINTER: "1",
  };
}

test("local directory grants evaluate overlap on the writer's current index", async t => {
  const root = await fixture(t);
  const vars = env(root);
  const stale = new PluginStore(vars.AGY_COMFYUI_DATA_DIR);
  const models = path.join(root, "operator", "models");
  const nested = path.join(models, "nested");
  const separate = path.join(root, "operator", "output");
  await Promise.all([fs.mkdir(nested, { recursive: true }), fs.mkdir(separate, { recursive: true })]);

  const first = await exec(process.execPath, [configure, "--models-dir", models], { env: vars });
  assert.deepEqual(JSON.parse(first.stdout), { ok: true, updated: ["models"] });
  assert.equal(stale.getSettings().comfyModelsDir, undefined);
  const index = path.join(vars.AGY_COMFYUI_DATA_DIR, "store.json");
  const before = await fs.readFile(index);
  assert.throws(() => configureDirectories(stale, { output: nested }), /授权目录不能重叠/);
  assert.deepEqual(await fs.readFile(index), before);
  configureDirectories(stale, { output: separate });
  assert.equal(stale.getSettings().comfyModelsDir, models);
  assert.equal(stale.getSettings().comfyOutputDir, separate);
});

const encode = text => Buffer.from(text, "utf8");
const oldManifest = JSON.stringify({ name: "agy-comfyui", version: "1.0.0" });
const newManifest = JSON.stringify({ name: "agy-comfyui", version: "1.0.1" });
async function updateFixture(t, root) {
  let calls = 0;
  const files = Object.fromEntries([
    "mcp_config.json", "dist/mcp-server.mjs", "dist/ui/studio.html", "dist/ui/inline-card.html",
    "dist/hook.mjs", "dist/sidecar.mjs", "dist/scoped/configure.mjs", "dist/scoped/hook.mjs",
    "skills/comfyui-studio/SKILL.md",
  ].map(file => ["agy-comfyui-main/" + file, encode("staged fixture")]));
  files["agy-comfyui-main/plugin.json"] = encode(newManifest);
  const zip = zipSync(files);
  const server = createServer((req, res) => {
    if (req.url === "/commit") res.end(JSON.stringify({ sha: "a".repeat(40) }));
    else if (req.url === "/manifest") res.end(newManifest);
    else if (req.url === "/bundle") {
      calls++;
      res.end(zip);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = "http://127.0.0.1:" + server.address().port;
  return {
    vars: {
      ...env(root),
      AGY_COMFYUI_UPDATE_MANIFEST_URL: origin + "/manifest",
      AGY_COMFYUI_UPDATE_COMMIT_URL: origin + "/commit",
      AGY_COMFYUI_UPDATE_ARCHIVE_URL: origin + "/bundle",
    },
    downloads: () => calls,
  };
}

test("update CLI refuses an incomplete bundle before swapping any installed runtime", async t => {
  const root = await fixture(t);
  const install = path.join(root, "unpacked");
  const { vars, downloads } = await updateFixture(t, root);
  await put(install, "plugin.json", oldManifest);
  await put(install, "hooks.json", "original hooks");
  await put(install, "dist/mcp-server.mjs", "original runtime");

  await assert.rejects(exec(process.execPath, [configure, "--update"], {
    env: { ...vars, AGY_COMFYUI_PLUGIN_ROOT: install },
  }), error => error.code === 1 && /缺少必要运行文件: hooks\.json/.test(error.stderr));
  assert.equal(downloads(), 1);
  assert.equal(await fs.readFile(path.join(install, "plugin.json"), "utf8"), oldManifest);
  assert.equal(await fs.readFile(path.join(install, "hooks.json"), "utf8"), "original hooks");
  assert.equal(await fs.readFile(path.join(install, "dist/mcp-server.mjs"), "utf8"), "original runtime");
});

test("a copied receipt is never treated as the active installation by the update CLI", async t => {
  const root = await fixture(t);
  const { vars, downloads } = await updateFixture(t, root);
  const live = path.join(vars.HOME, ".gemini", "config", "plugins", "agy-comfyui");
  const backup = path.join(root, "backup");
  await put(live, "plugin.json", oldManifest);
  await put(backup, "plugin.json", oldManifest);
  await put(backup, "agy-comfyui.install-receipt.json", JSON.stringify({ sidecarDefinition: false }));
  const overrides = { ...vars, AGY_COMFYUI_PLUGIN_ROOT: backup };
  const { stdout } = await exec(process.execPath, [configure, "--check-update"], { env: overrides });
  const report = JSON.parse(stdout);
  assert.equal(report.installMode, "managed");
  assert.match(report.manualCommands.join("\n"), /不是本机配置中的标准受管安装/);
  assert.ok(report.manualCommands.every(command => !command.includes("manage.mjs")));
  await assert.rejects(exec(process.execPath, [configure, "--update"], { env: overrides }),
    error => error.code === 1 && /未执行受管卸载或覆盖/.test(error.stderr));
  assert.equal(downloads(), 0);
  assert.equal(await fs.readFile(path.join(live, "plugin.json"), "utf8"), oldManifest);
});

test("installer rejects bundle files traversed through a redirected parent", async t => {
  const root = await fixture(t);
  const release = path.join(root, "release"), detached = path.join(root, "other");
  const files = ["plugin.json", "mcp_config.json", "hooks.json", "dist/mcp-server.mjs",
    "dist/ui/studio.html", "dist/ui/inline-card.html", "dist/hook.mjs",
    "dist/scoped/configure.mjs", "dist/scoped/hook.mjs", "dist/sidecar.mjs",
    "sidecars/comfyui-watcher/sidecar.json", "skills/comfyui-studio/SKILL.md",
    "Install.ps1", "Uninstall.ps1", "scripts/windows/manage.mjs", "scripts/windows/verify-runtime.mjs",
    "scripts/windows/release-paths.mjs"];
  for (const file of files) await put(release, file, await fs.readFile(path.join(repo, file)));
  await put(detached, "host/WINDOWS.md", "redirected text");
  try {
    await fs.symlink(detached, path.join(release, "docs"), process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (error.code === "EPERM" || error.code === "EACCES") return t.skip("cannot create a directory symlink in this environment");
    throw error;
  }
  await assert.rejects(exec(process.execPath, [path.join(release, "scripts/windows/manage.mjs"), "validate"], {
    env: env(root),
  }), error => error.code === 1 && /Refusing symbolic link or junction in path: .*docs/.test(error.stderr));
  await assert.rejects(fs.access(path.join(root, "home", ".gemini")), { code: "ENOENT" });
});
