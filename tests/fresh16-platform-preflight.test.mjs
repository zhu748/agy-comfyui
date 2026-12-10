import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { validatePluginDirectory } from "../scripts/validate-plugin.mjs";

const exec = promisify(execFile);
const project = path.resolve(import.meta.dirname, "..");
const sidecar = "sidecars/comfyui-watcher/sidecar.json";
const original = JSON.parse(await fs.readFile(path.join(project, sidecar), "utf8"));
const official = process.env.AGY_TEST_CLI;

async function fixture(t, cli) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agy sidecar preflight ")));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 }));
  const home = path.join(root, "home"), tmp = path.join(root, "temp"), dir = path.join(root, "bundle");
  await Promise.all([fs.mkdir(home), fs.mkdir(tmp)]);
  const put = async (rel, bytes) => {
    const file = path.join(dir, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes);
  };
  for (const rel of [
    "Install.ps1", "Uninstall.ps1", "plugin.json", "mcp_config.json", "hooks.json",
    "package.json", "src/mcp/server.ts", "scripts/build.mjs", "assets/logo.svg",
    "rules/AGENTS.md", "skills/comfyui-studio/SKILL.md", sidecar,
    "dist/mcp-server.mjs", "dist/ui/studio.html", "dist/ui/inline-card.html",
    "dist/hook.mjs", "dist/sidecar.mjs", "dist/scoped/configure.mjs", "dist/scoped/hook.mjs",
    "scripts/windows/manage.mjs", "scripts/windows/verify-runtime.mjs", "scripts/windows/release-paths.mjs",
  ]) await put(rel, await fs.readFile(path.join(project, rel)));
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home,
    TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    PATH: [path.dirname(process.execPath), ...(cli ? [path.dirname(cli)] : [])].join(path.delimiter),
    ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  const opts = { cwd: root, env, timeout: 25000, windowsHide: true };
  const manage = (...argv) => exec(process.execPath, [path.join(dir, "scripts/windows/manage.mjs"), ...argv], opts);
  const list = async () => JSON.parse((await exec(cli, ["plugin", "list", "--json"], opts)).stdout);
  return { dir, put, home, tmp, manage, list, opts };
}

test("malformed JSON/config shapes return actionable local validation instead of an exception", async t => {
  const { dir, put, opts } = await fixture(t);
  assert.equal(validatePluginDirectory(dir).valid, true);
  for (const [rel, invalid, message] of [
    ["plugin.json", "null", /Invalid plugin\.json.*expected a JSON object/],
    ["mcp_config.json", "{", /Invalid mcp_config\.json/],
    ["mcp_config.json", '{"mcpServers":{"comfyui":null}}', /mcpServers\.comfyui must be an object/],
    ["mcp_config.json", '{"mcpServers":{"comfyui":{"args":"wrong","env":[]}}}', /args must be an array of strings/],
    [sidecar, "[", /Invalid sidecars\/comfyui-watcher\/sidecar\.json/],
  ]) {
    await put(rel, invalid);
    const result = validatePluginDirectory(dir);
    assert.equal(result.valid, false);
    assert.match(result.errors.join("\n"), message);
    // Missing official CLI is a distraction when local files are invalid.
    await assert.rejects(exec(process.execPath, [path.join(project, "scripts/validate-plugin.mjs"), dir], opts),
      error => error.code === 1 && message.test(error.stderr) && !/Official agy/.test(error.stderr));
    await put(rel, await fs.readFile(path.join(project, rel)));
  }
});

test("opt-in preflight rejects the wrong Sidecar entrypoint before calling AGY", async t => {
  const { dir, put, home, tmp, manage } = await fixture(t);
  for (const altered of [
    { ...original, args: ["../../dist/hook.mjs"] },
    { ...original, args: [...original.args, "--help"] },
    { ...original, restart_policy: "always" },
  ]) {
    await put(sidecar, JSON.stringify(altered));
    assert.match(validatePluginDirectory(dir).errors.join("\n"), /sidecar\.json must (launch node|use the on-failure)/);
    await assert.rejects(manage("validate", "--with-sidecar"),
      error => error.code === 1 && /sidecar\.json must (launch node|use the on-failure).*Nothing installed/.test(error.stderr));
    assert.deepEqual(await fs.readdir(home), []);
    assert.deepEqual(await fs.readdir(tmp), []);
  }
});

test("official AGY recognizes the canonical opt-in Sidecar installation without running it", {
  skip: !official && "set AGY_TEST_CLI to the absolute official binary path",
  timeout: 60000,
}, async t => {
  const { manage, list } = await fixture(t, official);
  await manage("validate", "--with-sidecar");
  assert.deepEqual(await list(), []);
  await manage("install", "--with-sidecar");
  const got = JSON.parse((await manage("inspect")).stdout);
  assert.equal(got.installed, true);
  assert.equal(got.hostRegistration, "recognized");
  assert.equal(got.sidecarDefinition, true);
  assert.equal(got.hostEnabled, "not-read");
  const [registration] = await list();
  assert.equal(registration.name, "agy-comfyui");
  await manage("uninstall");
  assert.deepEqual(await list(), []);
});

test("official strict warnings retain their specific diagnostic on failure", {
  skip: (!official || path.dirname(official) === path.dirname(process.execPath)) && "requires a separate official AGY executable directory",
  timeout: 30000,
}, async t => {
  const { dir, home, opts } = await fixture(t, official);
  await assert.rejects(exec(process.execPath, [path.join(dir, "scripts/windows/manage.mjs"), "validate"], {
    ...opts, env: { ...opts.env, PATH: path.dirname(official) },
  }), error => error.code === 1 &&
    /mcp_config\.json: command "node".+isn't on this machine's PATH/.test(error.stderr));
  const installed = path.join(home, ".gemini", "config", "plugins", "agy-comfyui");
  await assert.rejects(fs.access(installed), { code: "ENOENT" });
});
