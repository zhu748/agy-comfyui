import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { zipSync } from "fflate";
import { run, repo, fixture, serveArchive, jsonResult, update, sha, receipt, leaf, alternateLeaf, manifest, published, manager, write } from "./managed-update-fixture.mjs";

test("manager honors an absolute executable override and does not fall through to PATH when it is invalid", async t => {
  const { env, opts, bin, home } = await fixture(t);
  const canonical = path.join(bin, leaf);
  // Resolution only; the canonical fixture must not need to be executed.
  await fs.writeFile(canonical, "# not executed\n", { mode: 0o755 });
  const locate = () => jsonResult(run(process.execPath, [path.join(repo, manager), "cli-path"], opts));
  assert.equal(path.relative((await locate()).path, canonical), "");
  env.AGY_CLI = process.execPath; // non-canonical executable name, deliberately not launched
  assert.equal((await locate()).path, process.execPath);
  env.AGY_CLI = path.join(bin, alternateLeaf);
  await assert.rejects(locate(), err => err.code === 1 && /AGY_CLI does not refer to an executable/.test(err.stderr));
  env.AGY_CLI = alternateLeaf;
  await assert.rejects(locate(), err => err.code === 1 && /AGY_CLI must be the absolute path/.test(err.stderr));
  env.AGY_CLI = path.join(bin, "not-an-executable.cmd");
  await fs.writeFile(env.AGY_CLI, "@echo off\n", { mode: 0o644 });
  await assert.rejects(locate(), err => err.code === 1 && (process.platform === "win32"
    ? /AGY_CLI must be the absolute path/.test(err.stderr)
    : /AGY_CLI does not refer to an executable/.test(err.stderr)));
  assert.deepEqual(await fs.readdir(home), []);
});

test("configure stages rather than invoking an older manager that does not pin the selected noncanonical CLI", async t => {
  const { root, env, opts, plugin, bin } = await fixture(t);
  await write(plugin, "plugin.json", manifest);
  await write(plugin, receipt, "{}");
  const log = path.join(root, "manager-actions.log");
  const olderManager = (label = "") => `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(label)} + process.argv[2] + "\\n");
if (process.argv[2] !== "validate") process.exit(1);`;
  await write(plugin, manager, olderManager());
  // No need for real runtime/CLI subprocesses in this early-refusal fixture.
  const bundle = Object.fromEntries(published.map(rel => [
    rel, rel === "plugin.json" ? manifest : Buffer.from("fixture file"),
  ]));
  bundle[manager] = Buffer.from(olderManager("candidate:"));
  const requests = await serveArchive(t, zipSync(bundle), env);
  Object.assign(env, {
    AGY_COMFYUI_PLUGIN_ROOT: plugin,
    AGY_COMFYUI_DATA_DIR: path.join(root, "data"),
    AGY_CLI: process.execPath,
  });
  const staged = await update(opts);
  assert.equal(staged.method, "staged_manual");
  assert.equal(staged.updated, false);
  assert.match(staged.message, /不能确认 AGY_CLI.*未卸载/);
  assert.equal(await fs.readFile(log, "utf8"), "cli-path\n");
  assert.deepEqual(await fs.readFile(path.join(plugin, "plugin.json")), manifest);
  assert.deepEqual(requests, ["/commit", "/manifest", "/bundle.zip"]);

  await fs.unlink(log);
  await fs.writeFile(path.join(bin, leaf), "# not executed\n", { mode: 0o755 });
  env.AGY_CLI = path.join(root, "missing", alternateLeaf);
  const unavailable = await update(opts);
  assert.equal(unavailable.method, "staged_manual");
  assert.match(unavailable.message, /指定的 AGY_CLI 不可用/);
  await assert.rejects(fs.access(log), { code: "ENOENT" });
});

const official = process.env.AGY_TEST_CLI;
test("real AGY with a noncanonical absolute filename installs and updates in the same disposable profile", {
  skip: !official && "set AGY_TEST_CLI to the official executable",
  timeout: 75000,
}, async t => {
  const { root, env, opts, plugin, bin } = await fixture(t);
  const bundle = path.join(root, "unpacked"), picked = path.join(bin, alternateLeaf);
  await fs.copyFile(official, picked);
  if (process.platform !== "win32") await fs.chmod(picked, 0o700);
  const bytes = {};
  for (const rel of published) {
    bytes[rel] = await fs.readFile(path.join(repo, rel));
    await write(bundle, rel, bytes[rel]);
  }
  env.AGY_CLI = picked;
  const manage = (...args) => run(process.execPath, [path.join(bundle, manager), ...args], opts);
  const list = () => jsonResult(run(picked, ["plugin", "list", "--json"], opts));
  assert.deepEqual(await list(), []);
  await manage("validate", "--with-sidecar");
  await manage("install", "--with-sidecar");
  assert.equal((await jsonResult(manage("inspect"))).hostRegistration, "recognized");
  Object.assign(env, { AGY_COMFYUI_PLUGIN_ROOT: plugin, AGY_COMFYUI_DATA_DIR: path.join(root, "data") });
  await serveArchive(t, zipSync(bytes), env);
  const result = await update(opts);
  assert.equal(result.method, "agy_managed_reinstall");
  assert.equal(result.newSha, sha);
  const inspected = await jsonResult(manage("inspect"));
  assert.equal(inspected.hostRegistration, "recognized");
  assert.equal(inspected.sidecarDefinition, true);
  assert.equal(inspected.hostEnabled, "not-read");
  assert.equal((await list()).length, 1);

  // The real CLI must also be selected on the recovery path. Simulate a
  // failure after uninstall but before the new manager contacts AGY.
  const expectedReceipt = await fs.readFile(path.join(plugin, receipt));
  const expectedOrigin = await fs.readFile(path.join(plugin, "dist/build-origin.json"));
  const nextCommit = "d".repeat(40);
  const failing = {
    ...bytes,
    [manager]: Buffer.concat([
      Buffer.from('if (process.argv[2] === "install") process.exit(37);\n'),
      bytes[manager],
    ]),
  };
  await serveArchive(t, zipSync(failing), env, nextCommit);
  await assert.rejects(update(opts, nextCommit), err => err.code === 1 && /原版已/.test(err.stderr));
  assert.deepEqual(await fs.readFile(path.join(plugin, receipt)), expectedReceipt);
  assert.deepEqual(await fs.readFile(path.join(plugin, "dist/build-origin.json")), expectedOrigin);
  assert.equal((await jsonResult(manage("inspect"))).hostRegistration, "recognized");
  await manage("uninstall");
  assert.deepEqual(await list(), []);
});
