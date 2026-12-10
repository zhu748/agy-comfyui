import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { zipSync } from "fflate";
import { releasePathRegistry } from "../scripts/windows/release-paths.mjs";
import { BUNDLE_CHECKSUMS, stageBundleChecksums } from "../src/config/bundle-checksums.ts";
import { applyPluginUpdate } from "../src/config/updater.ts";

const run = promisify(execFile);
const project = path.resolve(import.meta.dirname, "..");
const encode = str => Buffer.from(str, "utf8");
const meta = version => JSON.stringify({ name: "agy-comfyui", version });
const sha = "a".repeat(40);
const sum = "0".repeat(64);
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy release r20 "));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 }));
  return dir;
}
async function put(root, rel, data) {
  const file = path.join(root, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data);
}
async function updateSource(t, archive) {
  const server = createServer((req, res) => {
    if (req.url === "/commit") res.end(JSON.stringify({ sha }));
    else if (req.url === "/manifest") res.end(meta("1.2.4"));
    else if (req.url === "/bundle") res.end(archive);
    else { res.writeHead(404); res.end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = "http://127.0.0.1:" + server.address().port;
  return { commitUrl: url + "/commit", manifestUrl: url + "/manifest", archiveUrl: url + "/bundle" };
}

test("portable release names preserve non-ASCII labels but reject ambiguous path components", () => {
  const register = releasePathRegistry();
  register("docs/作品/文件.md");
  register("docs/作品/说明.txt");
  register("docs", "directory");
  assert.throws(() => register("Docs/config.md"), /Conflicting release paths/);
  assert.throws(() => register("docs/作品"), /Conflicting release paths/);
  register("art/café.txt");
  assert.throws(() => register("art/cafe\u0301.txt"), /Conflicting release paths/);
  for (const leaf of ["sample.", "sample ", "sample?.txt", "NUL.txt", "LPT².txt"])
    assert.throws(() => register("art/" + leaf), /Non-portable release path/, leaf);
});

test("archived directory aliases stop the built updater before any swap", async t => {
  const dir = await fixture(t), root = path.join(dir, "installed");
  await put(root, "plugin.json", meta("1.2.3"));
  await put(root, "dist/mcp-server.mjs", "original");
  const zip = zipSync({
    "agy-comfyui-release/plugin.json": encode(meta("1.2.4")),
    "agy-comfyui-release/dist/runtime.txt": encode("runtime"),
    "agy-comfyui-release/Dist/styles.txt": encode("same parent on Windows"),
  });
  const urls = await updateSource(t, zip);
  await assert.rejects(run(process.execPath, [path.join(project, "dist/scoped/configure.mjs"), "--update", "--expected-commit", sha], {
    cwd: dir, env: {
      ...process.env, HOME: dir, USERPROFILE: dir, AGY_COMFYUI_PLUGIN_ROOT: root,
      AGY_COMFYUI_NO_POINTER: "1", AGY_COMFYUI_DATA_DIR: path.join(dir, "data"),
      AGY_COMFYUI_UPDATE_COMMIT_URL: urls.commitUrl, AGY_COMFYUI_UPDATE_MANIFEST_URL: urls.manifestUrl,
      AGY_COMFYUI_UPDATE_ARCHIVE_URL: urls.archiveUrl,
    },
  }), error => error.code === 1 && /Conflicting release paths/.test(error.stderr));
  assert.equal(await fs.readFile(path.join(root, "plugin.json"), "utf8"), meta("1.2.3"));
  assert.deepEqual(await fs.readdir(path.join(root, "dist")), ["mcp-server.mjs"]);
  assert.equal(await fs.readFile(path.join(root, "dist/mcp-server.mjs"), "utf8"), "original");
  assert.deepEqual(await fs.readdir(root), ["dist", "plugin.json"]);
});

test("updating a checksum inventory never blesses a portable alias to an untouched path", async t => {
  const dir = await fixture(t), local = path.join(dir, "local"), stage = path.join(dir, "stage");
  const original = meta("1.2.3");
  const originalSum = createHash("sha256").update(original).digest("hex");
  const before = `${originalSum}  plugin.json\n${sum}  DOCS/local.md\n`;
  await put(local, "plugin.json", original);
  await put(local, BUNDLE_CHECKSUMS, before);
  await put(stage, "plugin.json", meta("1.2.4"));
  await put(stage, "docs/windows.md", "candidate");
  assert.throws(() => stageBundleChecksums(local, stage, ["plugin.json", "docs"]), /Conflicting release paths/);
  assert.equal(await fs.readFile(path.join(local, BUNDLE_CHECKSUMS), "utf8"), before);
  await assert.rejects(fs.access(path.join(stage, BUNDLE_CHECKSUMS)), { code: "ENOENT" });
});

test("the updater keeps using the canonical install even if the named alias moves during a check", async t => {
  const dir = await fixture(t), first = path.join(dir, "first"), second = path.join(dir, "second"), alias = path.join(dir, "current");
  const marker = "operator-identity.txt", originalId = randomUUID(), movedId = randomUUID();
  await put(first, "plugin.json", meta("1.2.3"));
  await put(second, "plugin.json", meta("1.2.2"));
  await put(first, marker, originalId);
  await put(second, marker, movedId);
  try {
    await fs.symlink(first, alias, "junction");
  } catch (e) {
    if (e.code === "EACCES" || e.code === "EPERM") return t.skip("directory aliases are not allowed");
    throw e;
  }
  const identity = dir => fs.readFile(path.join(dir, marker), "utf8");
  assert.equal(await identity(alias), originalId, "the starting junction must lead to the original installation");
  const paths = ["mcp_config.json", "hooks.json", "dist/mcp-server.mjs",
    "dist/ui/studio.html", "dist/ui/inline-card.html", "dist/hook.mjs", "dist/sidecar.mjs",
    "dist/scoped/configure.mjs", "dist/scoped/hook.mjs", "skills/comfyui-studio/SKILL.md"];
  const zip = zipSync({
    ...Object.fromEntries(paths.map(file => [file, encode("release fixture")])),
    "plugin.json": encode(meta("1.2.4")),
  });
  const urls = await updateSource(t, zip);
  let switched = false;
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (...args) => {
    // Move the alias after the check has started, before the old updater
    // would resolve the install again using check.pluginRoot.
    if (!switched && args[0] === urls.commitUrl) {
      switched = true;
      await fs.unlink(alias);
      await fs.symlink(second, alias, "junction");
    }
    return nativeFetch(...args);
  });
  const applied = await applyPluginUpdate({ confirm: true, expectedCommitSha: sha, pluginRoot: alias, ...urls });
  assert.equal(switched, true);
  // Distinct user-file payloads identify the targets even when Windows returns
  // short path names or different stat.dev values through a junction.
  assert.equal(await identity(first), originalId);
  assert.equal(await identity(second), movedId);
  assert.equal(await identity(alias), movedId, "the junction now points to the other installation");
  assert.equal(await identity(applied.pluginRoot), originalId, "the update receipt must identify the originally locked installation");
  assert.equal(await fs.readFile(path.join(first, "plugin.json"), "utf8"), meta("1.2.4"));
  assert.equal(await fs.readFile(path.join(second, "plugin.json"), "utf8"), meta("1.2.2"));
  assert.equal(await fs.readFile(path.join(first, "dist/mcp-server.mjs"), "utf8"), "release fixture");
  assert.deepEqual((await fs.readdir(second)).sort(), [marker, "plugin.json"].sort());
});

test("the stand-alone installer rejects an aliased checksum tree before official validation", async t => {
  const dir = await fixture(t), root = path.join(dir, "bundle");
  const required = ["plugin.json", "mcp_config.json", "hooks.json", "dist/mcp-server.mjs",
    "dist/ui/studio.html", "dist/ui/inline-card.html", "dist/hook.mjs",
    "dist/scoped/configure.mjs", "dist/scoped/hook.mjs", "dist/sidecar.mjs",
    "sidecars/comfyui-watcher/sidecar.json", "skills/comfyui-studio/SKILL.md",
    "Install.ps1", "Uninstall.ps1", "scripts/windows/manage.mjs",
    "scripts/windows/verify-runtime.mjs", "scripts/windows/release-paths.mjs"];
  for (const rel of required) await put(root, rel, await fs.readFile(path.join(project, rel)));
  await put(root, BUNDLE_CHECKSUMS, `${sum}  dist/config.json\n${sum}  Dist/style.css\n`);
  await assert.rejects(run(process.execPath, [path.join(root, "scripts/windows/manage.mjs"), "validate"], {
    cwd: dir,
    env: { ...process.env, HOME: dir, USERPROFILE: dir, PATH: path.dirname(process.execPath) },
  }), error => error.code === 1 && /Conflicting release paths/.test(error.stderr));
  await assert.rejects(fs.access(path.join(dir, ".gemini")), { code: "ENOENT" });
});
