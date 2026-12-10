import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { zipSync } from "fflate";
import { run, repo, fixture, serveArchive, jsonResult, update, receipt, leaf, manifest, published, manager, write } from "./managed-update-fixture.mjs";

const official = process.env.AGY_TEST_CLI;
test("a disabled managed plugin stays disabled and byte-identical on an explicit configure update", {
  skip: !official && "set AGY_TEST_CLI to the official executable", timeout: 75000,
}, async t => {
  const { root, env, opts, plugin } = await fixture(t);
  const bundle = path.join(root, "bundle"), bytes = {};
  for (const rel of published) {
    bytes[rel] = await fs.readFile(path.join(repo, rel));
    await write(bundle, rel, bytes[rel]);
  }
  Object.assign(env, { AGY_CLI: official, AGY_COMFYUI_PLUGIN_ROOT: plugin, AGY_COMFYUI_DATA_DIR: path.join(root, "data") });
  const manage = (...args) => run(process.execPath, [path.join(bundle, manager), ...args], opts);
  const agy = (...args) => run(official, ["plugin", ...args], opts);
  await manage("install");
  const original = await fs.readFile(path.join(plugin, receipt));
  await agy("disable", "agy-comfyui");
  assert.equal((await jsonResult(manage("inspect"))).pluginEnabled, false);
  await serveArchive(t, zipSync(bytes), env);
  await assert.rejects(update(opts), e => e.code === 1 && /重装可能自动启用.*未卸载/.test(e.stderr));
  // Also exercise the last manager-side read after a prior positive check.
  await agy("enable", "agy-comfyui");
  await manage("uninstall", "--check-only", "--require-enabled");
  await agy("disable", "agy-comfyui");
  await assert.rejects(manage("uninstall", "--require-enabled"), e => e.code === 1 && /refusing update uninstall/.test(e.stderr));
  const [registered] = await jsonResult(agy("list", "--json"));
  assert.equal(registered.enabled, false);
  assert.deepEqual(await fs.readFile(path.join(plugin, receipt)), original);
  await assert.rejects(fs.access(path.join(plugin,"dist/build-origin.json")), {code:"ENOENT"});
  await manage("uninstall"); // explicit operator removal remains available
  assert.deepEqual(await jsonResult(agy("list", "--json")), []);
});

for (const positiveInspect of [false, true]) test("an older manager that cannot guard uninstall is never asked to uninstall (positive inspect: " + positiveInspect + ")", async t => {
  const { root, env, opts, plugin, bin } = await fixture(t);
  const log = path.join(root, "actions");
  const managerBytes = Buffer.from(`import fs from "node:fs";const cmd=process.argv[2];
    fs.appendFileSync(${JSON.stringify(log)},cmd+"\\n"); if(cmd==="inspect") console.log(JSON.stringify({installed:true,version:${JSON.stringify(JSON.parse(manifest).version)},integrity:"verified",pluginEnabled:${positiveInspect ? "true" : "undefined"}}));`);
  await write(plugin, manager, managerBytes);
  await write(plugin, "plugin.json", manifest);
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  const original = JSON.stringify({ id:"agy-comfyui", marker:"agy-comfyui:official-cli-installer:v3",
    version:JSON.parse(manifest).version, sidecarDefinition:false, files:{
      "scripts/":"directory", "scripts/windows/":"directory", [manager]:hash(managerBytes), "plugin.json":hash(manifest),
    }});
  await write(plugin, receipt, original);
  const bytes = Object.fromEntries(published.map(rel => [rel, rel === manager ? managerBytes : rel === "plugin.json" ? manifest : Buffer.from("fixture")]));
  const selected = path.join(bin, leaf);
  await fs.writeFile(selected, "not invoked", {mode:0o700});
  Object.assign(env, {AGY_CLI:selected, AGY_COMFYUI_PLUGIN_ROOT:plugin, AGY_COMFYUI_DATA_DIR:path.join(root,"data")});
  await serveArchive(t, zipSync(bytes), env);
  await assert.rejects(update(opts), e => e.code === 1 && (positiveInspect ? /不能在卸载时复核/ : /无法确认启用状态.*未卸载/).test(e.stderr));
  assert.deepEqual((await fs.readFile(log,"utf8")).trim().split("\n"), ["validate", "inspect"]);
  assert.deepEqual(await fs.readFile(path.join(plugin,receipt),"utf8"), original);
});
