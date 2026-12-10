import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { validatePluginDirectory } from "../scripts/validate-plugin.mjs";

const run = promisify(execFile);
const repo = path.resolve(import.meta.dirname, "..");
const rule = "rules/AGENTS.md";
const skill = "skills/comfyui-studio/SKILL.md";
const receipt = "agy-comfyui.install-receipt.json";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

async function fixture(t, official) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "agy install guidance "));
  t.after(() => fs.rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 }));
  const repoCopy = path.join(temp, "bundle"), home = path.join(temp, "home"), tmp = path.join(temp, "tmp");
  await Promise.all([fs.mkdir(repoCopy), fs.mkdir(home), fs.mkdir(tmp)]);
  async function put(rel, data) {
    const file = path.join(repoCopy, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
  }
  for (const rel of [
    "Install.ps1", "Uninstall.ps1", "plugin.json", "mcp_config.json", "hooks.json",
    "package.json", "src/mcp/server.ts", "scripts/build.mjs", "assets/logo.svg", rule, skill,
    "dist/mcp-server.mjs", "dist/ui/studio.html", "dist/ui/inline-card.html",
    "dist/hook.mjs", "dist/sidecar.mjs", "dist/scoped/configure.mjs", "dist/scoped/hook.mjs",
    "sidecars/comfyui-watcher/sidecar.json", "scripts/windows/manage.mjs",
    "scripts/windows/verify-runtime.mjs", "scripts/windows/release-paths.mjs",
  ]) await put(rel, await fs.readFile(path.join(repo, rel)));
  const env = {
    PATH: [path.dirname(process.execPath), ...(official ? [path.dirname(official)] : [])].join(path.delimiter),
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home,
    TMPDIR: tmp, TMP: tmp, TEMP: tmp, LANG: "C.UTF-8",
    ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  const opts = { env, cwd: temp, windowsHide: true, timeout: 30000 };
  const manage = (...args) => run(process.execPath, [path.join(repoCopy, "scripts/windows/manage.mjs"), ...args], opts);
  const agy = (...args) => run(official, ["plugin", ...args], opts);
  return { repoCopy, home, put, manage, agy };
}

test("a differently named rule cannot satisfy raw source install preflight", async t => {
  const { repoCopy, home, manage } = await fixture(t);
  await fs.rename(path.join(repoCopy, rule), path.join(repoCopy, "rules/OTHER.md"));
  assert.match(validatePluginDirectory(repoCopy).errors.join("\n"), /guidance file rules\/AGENTS\.md/);
  await assert.rejects(manage("validate"), e => e.code === 1 &&
    /guidance file rules\/AGENTS\.md.*Nothing installed/.test(e.stderr));
  assert.deepEqual(await fs.readdir(home), [], "preflight reached no host profile mutation");
});

test("empty guidance in a checksum-consistent source tree fails both validators", async t => {
  const { repoCopy, put, manage } = await fixture(t);
  await put(skill, "  \n");
  // Describe the exact files the install manager will stage. File size and
  // integrity are separate: a verified zero-content skill is still unusable.
  const rows = [];
  async function add(dir) {
    for (const item of await fs.readdir(path.join(repoCopy, dir), { withFileTypes: true })) {
      const rel = dir + "/" + item.name;
      if (item.isDirectory()) await add(rel);
      else rows.push(sha(await fs.readFile(path.join(repoCopy, rel))) + "  " + rel);
    }
  }
  for (const rel of ["Install.ps1", "Uninstall.ps1", "plugin.json", "mcp_config.json", "hooks.json"])
    rows.push(sha(await fs.readFile(path.join(repoCopy, rel))) + "  " + rel);
  for (const dir of ["assets", "dist", "rules", "skills", "scripts/windows"]) await add(dir);
  await put("SHA256SUMS.txt", rows.join("\n") + "\n");
  assert.match(validatePluginDirectory(repoCopy).errors.join("\n"), /guidance file skills\/comfyui-studio\/SKILL\.md/);
  await assert.rejects(manage("validate"), e => e.code === 1 &&
    /guidance file skills\/comfyui-studio\/SKILL\.md.*Nothing installed/.test(e.stderr));
});

const official = process.env.AGY_TEST_CLI;
test("official host evidence distinguishes the exact policy rule from just verified installation bytes", {
  skip: !official && "set AGY_TEST_CLI to the absolute official binary path",
  timeout: 60000,
}, async t => {
  const { repoCopy, put, manage, agy } = await fixture(t, official);
  const alternateRule = "---\ntrigger: always_on\n---\n# Other rule\n";
  const originalRule = await fs.readFile(path.join(repoCopy, rule));
  await put("rules/SECOND.md", alternateRule);
  await assert.rejects(manage("validate"), e => e.code === 1 &&
    /Official strict validation did not confirm.*rule/.test(e.stderr));
  await fs.unlink(path.join(repoCopy, "rules/SECOND.md"));

  // This emulates a checksum-consistent receipt from before the stricter gate.
  // Install it via the real CLI (which accepts a plugin with another rule).
  // There is no account, model turn, or tool call in this disposable profile.
  await fs.unlink(path.join(repoCopy, rule));
  await put("rules/OTHER.md", alternateRule);
  const files = {};
  async function inventory(dir) {
    for (const item of await fs.readdir(path.join(repoCopy, dir), { withFileTypes: true })) {
      const rel = dir ? dir + "/" + item.name : item.name;
      if (item.isDirectory()) {
        files[rel + "/"] = "directory";
        await inventory(rel);
      } else files[rel] = sha(await fs.readFile(path.join(repoCopy, rel)));
    }
  }
  await inventory("");
  const version = JSON.parse(await fs.readFile(path.join(repoCopy, "plugin.json"), "utf8")).version;
  await put(receipt, JSON.stringify({
    marker: "agy-comfyui:official-cli-installer:v3",
    id: "agy-comfyui", version, sidecarDefinition: true, files,
  }));
  await agy("install", repoCopy);
  const rows = JSON.parse((await agy("list", "--json")).stdout);
  assert.deepEqual(rows.find(x => x.name === "agy-comfyui").rules, ["OTHER.md"]);
  const state = JSON.parse((await manage("inspect")).stdout);
  assert.equal(state.installed, true);
  assert.equal(state.integrity, "verified");
  assert.equal(state.hostRegistration, "unconfirmed");
  await manage("uninstall", "--check-only"); // cleanup remains available for the exact original receipt
  await manage("uninstall");
  await fs.unlink(path.join(repoCopy, receipt));
  await fs.unlink(path.join(repoCopy, "rules/OTHER.md"));
  await put(rule, originalRule);

  await manage("install");
  const good = JSON.parse((await manage("inspect")).stdout);
  assert.equal(good.hostRegistration, "recognized");
  assert.equal(good.integrity, "verified");
  await manage("uninstall");
});

test("managed preflight checks actual notification binding, not only the hook group name", async t => {
  const { repoCopy, home, put, manage } = await fixture(t);
  const hooks = JSON.parse(await fs.readFile(path.join(repoCopy, "hooks.json"), "utf8"));
  hooks["comfyui-events"].PostToolUse[0].matcher = "^another_tool$";
  await put("hooks.json", JSON.stringify(hooks));
  await assert.rejects(manage("validate"), e => e.code === 1 &&
    /PostToolUse must match .*bind_chat.*Nothing installed/.test(e.stderr));
  assert.deepEqual(await fs.readdir(home), []);
});

test("CLI listing a hook name is insufficient evidence of its notification binding", {
  skip: !official && "set AGY_TEST_CLI to the absolute official binary path",
  timeout: 60000,
}, async t => {
  const { manage, agy } = await fixture(t, official);
  await manage("install");
  const [row] = JSON.parse((await agy("list", "--json")).stdout);
  assert.deepEqual(row.hooks, ["comfyui-events"]);
  const file = path.join(row.path, "hooks.json");
  const hooks = JSON.parse(await fs.readFile(file, "utf8"));
  hooks["comfyui-events"].PostToolUse[0].matcher = "^another_tool$";
  const bytes = JSON.stringify(hooks);
  // Emulate a checksum-consistent older managed installation. This deliberately
  // tests recognition and clean removal, not permission to repair user edits.
  const receiptFile = path.join(row.path, receipt);
  const saved = JSON.parse(await fs.readFile(receiptFile, "utf8"));
  saved.files["hooks.json"] = sha(bytes);
  await fs.writeFile(file, bytes);
  await fs.writeFile(receiptFile, JSON.stringify(saved));
  const state = JSON.parse((await manage("inspect")).stdout);
  assert.equal(state.integrity, "verified");
  assert.equal(state.hostRegistration, "unconfirmed");
  assert.equal(await fs.readFile(file, "utf8"), bytes);
  await manage("uninstall");
  assert.deepEqual(JSON.parse((await agy("list", "--json")).stdout), []);
});
