import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { BUNDLE_TRANSACTION_DIR, recoverBundleSwap } from "../src/config/bundle-update.ts";
import { managedHandoff } from "../src/config/managed-backup.ts";
import { applyPluginUpdate } from "../src/config/updater.ts";
import { validatePluginDirectory } from "../scripts/validate-plugin.mjs";

const fixture = t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "agy release-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};
const write = (file, bytes) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
};
const read = file => fs.readFileSync(file, "utf8");

test("interrupted bundle recovery checks every row before changing the install", t => {
  const root = fixture(t), tx = path.join(root, BUNDLE_TRANSACTION_DIR);
  const put = (f, data) => write(path.join(root, f), data);
  const rows = [{ name: "manifest", existed: true }, { name: "runtime", existed: true }];
  put(path.join(BUNDLE_TRANSACTION_DIR, "journal.json"), JSON.stringify({
    marker: "agy-comfyui:bundle-swap:1", committed: false, rows,
  }));
  fs.mkdirSync(path.join(tx, "new"));
  put("runtime", "replacement");
  put(path.join(BUNDLE_TRANSACTION_DIR, "old", "runtime"), "original");

  // Reverse iteration would roll back the intact runtime before seeing the
  // manifest's missing replacement. Leave the entire transaction untouched.
  put(path.join(BUNDLE_TRANSACTION_DIR, "old", "manifest"), "old manifest");
  assert.throws(() => recoverBundleSwap(root, new Set(rows.map(row => row.name))), /恢复内容缺失/);
  assert.equal(read(path.join(root, "runtime")), "replacement");
  assert.equal(read(path.join(tx, "old", "runtime")), "original");
  assert.equal(read(path.join(tx, "old", "manifest")), "old manifest");

  put(path.join(BUNDLE_TRANSACTION_DIR, "new", "manifest"), "new manifest");
  recoverBundleSwap(root, new Set(rows.map(row => row.name)));
  assert.equal(read(path.join(root, "runtime")), "original");
  assert.equal(read(path.join(root, "manifest")), "old manifest");
  assert.equal(fs.existsSync(tx), false);
});

test("portable validation rejects inert or incomplete named ComfyUI hook groups", t => {
  const root = fixture(t);
  const copy = file => write(path.join(root, file), fs.readFileSync(new URL("../" + file, import.meta.url)));
  for (const file of ["plugin.json", "mcp_config.json", "hooks.json", "assets/logo.svg", "rules/AGENTS.md",
    "skills/comfyui-studio/SKILL.md"]) copy(file);
  for (const file of ["dist/mcp-server.mjs", "dist/hook.mjs", "dist/scoped/hook.mjs",
    "dist/ui/studio.html", "dist/ui/inline-card.html"]) write(path.join(root, file), "");
  const config = path.join(root, "hooks.json"), original = JSON.parse(read(config));
  const results = value => {
    write(config, JSON.stringify(value));
    return validatePluginDirectory(root);
  };
  assert.equal(results(original).valid, true);
  assert.match(results(original["comfyui-events"]).errors.join("\n"), /enabled "comfyui-events"/);
  assert.match(results({ "comfyui-events": { ...original["comfyui-events"], enabled: false } }).errors.join("\n"), /enabled "comfyui-events"/);
  const invalid = structuredClone(original);
  invalid["comfyui-events"].PostToolUse[0].matcher = "^other_tool$";
  invalid["comfyui-events"].PreToolUse[0].matcher = "[";
  delete invalid["comfyui-events"].SessionStart;
  const errors = results(invalid).errors.join("\n");
  assert.match(errors, /comfyui-events\.PostToolUse/);
  assert.match(errors, /comfyui-events\.PreToolUse/);
  assert.match(errors, /comfyui-events\.SessionStart/);
  fs.unlinkSync(path.join(root, "dist/scoped/hook.mjs"));
  assert.match(results(original).errors.join("\n"), /Missing file dist\/scoped\/hook\.mjs/);
});

test("one updater lock protects the same install reached through an alias", { timeout: 10000 }, async t => {
  const root = fixture(t), install = path.join(root, "install"), alias = path.join(root, "alias");
  write(path.join(install, "plugin.json"), JSON.stringify({ name: "agy-comfyui", version: "1.2.3" }));
  try {
    fs.symlinkSync(install, alias, "junction");
  } catch (err) {
    if (err.code === "EPERM" || err.code === "EACCES") return t.skip("creating a directory alias is not allowed here");
    throw err;
  }
  let entered;
  const checking = new Promise(resolve => { entered = resolve; });
  let finish;
  const release = new Promise(resolve => { finish = resolve; });
  let commitCalls = 0;
  const server = createServer(async (req, res) => {
    if (req.url === "/commit") {
      if (++commitCalls === 1) {
        entered();
        await release;
      }
      res.end(JSON.stringify({ sha: "a".repeat(40) }));
    } else {
      // No replacement should be written: local version is newer.
      res.end(JSON.stringify({ name: "agy-comfyui", version: "1.2.2" }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  const opts = { confirm: true, commitUrl: url + "/commit", manifestUrl: url + "/manifest" };
  const first = applyPluginUpdate({ ...opts, pluginRoot: alias });
  try {
    await Promise.race([checking, first]);
    // Verify before releasing the first updater: the alias cannot advance to
    // even the remote version check while the real installation is locked.
    await assert.rejects(applyPluginUpdate({ ...opts, pluginRoot: install }), { code: "ELOCKED" });
    assert.equal(commitCalls, 1);
  } finally {
    finish();
    // If the first update itself rejects (e.g. a failed junction lookup or
    // invalid readback), still release the listener; otherwise the failed
    // test is printed but the Windows CI worker can remain alive indefinitely.
    try {
      await first;
    } finally {
      await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
  }
  assert.equal(JSON.parse(read(path.join(install, "plugin.json"))).version, "1.2.3");
});

test("backup cleanup failure never masks which version was installed or restored", t => {
  const root = fixture(t), backup = path.join(root, "backup");
  write(path.join(backup, "original"), "original");
  const rm = fs.rmSync;
  t.mock.method(fs, "rmSync", (file, opts) => {
    if (file === backup) throw Object.assign(Error("Windows file handle still open"), { code: "EBUSY" });
    return rm(file, opts);
  });

  let version = "v1";
  const warning = managedHandoff(backup, () => { version = "v2"; },
    () => assert.fail("install succeeded"), () => assert.fail("install succeeded"));
  assert.equal(version, "v2");
  assert.match(warning, /临时回退备份未能完全清理/);

  const failure = Error("new version refused");
  assert.throws(() => managedHandoff(backup, () => { throw failure; }, () => true, () => { version = "v1"; }),
    error => error.cause === failure && /原版已从校验过的备份恢复.*临时回退备份未能完全清理/.test(error.message));
  assert.equal(version, "v1");
  assert.equal(read(path.join(backup, "original")), "original");
});
