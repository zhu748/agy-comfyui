import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { zipSync } from "fflate";
import {fixture, repo, run, jsonResult, manager, receipt, published, write, update, serveArchive} from "./managed-update-fixture.mjs";

const official = process.env.AGY_TEST_CLI;
for (const mode of ["no-install", "missing-origin"]) {
  test("configure does not confirm an unverified replacement after a successful manager exit: " + mode, {
    skip: !official && "set AGY_TEST_CLI to the official executable", timeout: 75000,
  }, async t => {
    const { root, env, opts, plugin } = await fixture(t);
    const bundle = path.join(root, "bundle"), bytes = {};
    for (const rel of published) {
      bytes[rel] = await fs.readFile(path.join(repo, rel));
      await write(bundle, rel, bytes[rel]);
    }
    Object.assign(env, { AGY_CLI: official, AGY_COMFYUI_PLUGIN_ROOT: plugin, AGY_COMFYUI_DATA_DIR: path.join(root,"data") });
    const manage = (...args) => run(process.execPath, [path.join(bundle, manager), ...args], opts);
    await manage("install");
    const original = await fs.readFile(path.join(plugin, receipt));
    const stub = mode === "no-install" ? "process.exit(0)" :
      'await (await import("node:fs/promises")).unlink(new URL("../../dist/build-origin.json", import.meta.url))';
    bytes[manager] = Buffer.concat([Buffer.from('if (process.argv[2] === "install") { '+stub+'; }\n'),bytes[manager]]);
    await serveArchive(t,zipSync(bytes),env);
    const reason = mode === "no-install" ? /原版已从校验过的备份恢复/ : /已保留经校验的原版备份/;
    await assert.rejects(update(opts), e => e.code === 1 && reason.test(e.stderr));
    const backups = await fs.readdir(path.join(root,"data","updates"));
    if (mode === "no-install") {
      assert.deepEqual(await fs.readFile(path.join(plugin,receipt)),original);
      assert.deepEqual(backups,[]);
    } else {
      // The occupied registration is not removed just because its origin is uncertain.
      assert.equal(backups.length,1);
      assert.deepEqual(await fs.readFile(path.join(root,"data","updates",backups[0],receipt)),original);
      await assert.rejects(fs.access(path.join(plugin,"dist/build-origin.json")), {code:"ENOENT"});
    }
    const actual = await jsonResult(manage("inspect"));
    assert.equal(actual.hostRegistration,"recognized");
    assert.equal(actual.integrity,"verified");
    await manage("uninstall");
  });
}
