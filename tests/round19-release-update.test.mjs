import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { zipSync } from "fflate";
import { stageBundleChecksums, BUNDLE_CHECKSUMS } from "../src/config/bundle-checksums.ts";
import { swapBundleEntries } from "../src/config/bundle-update.ts";
import { verifyRuntime } from "../scripts/windows/verify-runtime.mjs";

const project = path.resolve(import.meta.dirname, "..");
const run = promisify(execFile);
const sha = data => createHash("sha256").update(data).digest("hex");
const fullCommit = "a".repeat(40);
const runtimeFiles = [
  "plugin.json", "mcp_config.json", "hooks.json", "dist/mcp-server.mjs",
  "dist/ui/studio.html", "dist/ui/inline-card.html", "dist/hook.mjs", "dist/sidecar.mjs",
  "dist/scoped/configure.mjs", "dist/scoped/hook.mjs", "skills/comfyui-studio/SKILL.md",
];
const fixture = t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "agy-round19-release-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 }));
  return dir;
};
function write(root, rel, content) {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}
const read = (where, rel) => fs.readFileSync(path.join(where, rel));
const lines = pairs => pairs.map(([rel, data]) => sha(data) + "  " + rel).join("\n") + "\n";
const inventory = root => Object.fromEntries(
  read(root, BUNDLE_CHECKSUMS).toString().trimEnd().split("\n").map(line => [line.slice(66), line.slice(0, 64)]),
);

test("the built configure entrypoint pins the SHA, preserves operator changes and refreshes verified bundle inventory", async t => {
  const dir = fixture(t), local = path.join(dir, "bundle"), data = path.join(dir, "data");
  const published = runtimeFiles.map(rel => [rel, read(project, rel)]);
  const manifest = JSON.parse(published[0][1]);
  for (const [rel, content] of published) write(local, rel, content);
  write(local, "dist/obsolete-note.txt", "removed by the newer release");
  write(local, "README.md", "updated outside the plugin");
  write(local, "my-local-data.txt", "not in the release");
  write(local, BUNDLE_CHECKSUMS, lines([...published, ["dist/obsolete-note.txt", read(local, "dist/obsolete-note.txt")],
    ["README.md", "ORIGINAL PUBLISHED README"]]));
  const before = read(local, BUNDLE_CHECKSUMS);
  const requests = [];
  let remoteCommit = "b".repeat(40);
  const remote = zipSync(Object.fromEntries([
    ...published.map(([rel, bytes]) => ["agy-comfyui-updated/" + rel, bytes]),
    ["agy-comfyui-updated/dist/new-release-note.txt", Buffer.from("new release note")],
  ]));
  const srv = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === "/manifest") res.end(JSON.stringify(manifest));
    else if (req.url === "/commit") res.end(JSON.stringify({ sha: remoteCommit }));
    else if (req.url === "/bundle.zip") res.end(remote);
    else { res.statusCode = 404; res.end(); }
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => new Promise(resolve => { srv.close(resolve); srv.closeAllConnections(); }));
  const origin = "http://127.0.0.1:" + srv.address().port;
  const argv = [process.env.AGY_TEST_CONFIGURE || path.join(project, "dist/scoped/configure.mjs")];
  const env = { ...process.env, AGY_COMFYUI_PLUGIN_ROOT: local, AGY_COMFYUI_DATA_DIR: data,
    AGY_COMFYUI_NO_POINTER: "1",
    AGY_COMFYUI_UPDATE_MANIFEST_URL: origin + "/manifest", AGY_COMFYUI_UPDATE_COMMIT_URL: origin + "/commit",
    AGY_COMFYUI_UPDATE_ARCHIVE_URL: origin + "/bundle.zip" };
  const cli = (...args) => run(process.execPath, [...argv, ...args], { env, cwd: dir, timeout: 20000 });

  const checked = JSON.parse((await cli("--check-update", "--branch", "review/candidate")).stdout);
  assert.equal(checked.remoteCommitSha, remoteCommit);
  assert.equal(checked.updateAvailable, true);
  remoteCommit = fullCommit; // branch moved after the operator's check
  await assert.rejects(cli("--update", "--expected-commit", checked.remoteCommitSha, "--branch", "review/candidate"),
    error => /目标提交已变化/.test(error.stderr));
  assert.deepEqual(requests, ["/commit", "/manifest", "/commit", "/manifest"]);
  assert.deepEqual(read(local, BUNDLE_CHECKSUMS), before);
  assert.equal(fs.existsSync(path.join(local, "dist/obsolete-note.txt")), true);
  await assert.rejects(cli("--update", "--expected-commit", "aa"), error => /完整提交/.test(error.stderr));
  await assert.rejects(cli("--check-update", "--expected-commit", remoteCommit), error => /完整提交/.test(error.stderr));
  assert.equal(requests.length, 4, "invalid arguments are rejected before contacting the update source");

  const update = () => cli("--update", "--branch", "review/candidate", "--expected-commit", remoteCommit);
  const oldFile = "dist/obsolete-note.txt";
  const oldBytes = read(local, oldFile);
  const edited = "locally edited release file";
  write(local, oldFile, edited);
  await assert.rejects(update(), err => /本地改动.*dist\/obsolete-note\.txt/.test(err.stderr));
  assert.equal(read(local, oldFile).toString(), edited);
  assert.deepEqual(read(local, BUNDLE_CHECKSUMS), before);
  assert.equal(fs.existsSync(path.join(local, "dist/new-release-note.txt")), false);

  fs.unlinkSync(path.join(local, oldFile));
  await assert.rejects(update(), err => /缺失.*dist\/obsolete-note\.txt/.test(err.stderr));
  assert.equal(fs.existsSync(path.join(local, oldFile)), false);
  assert.deepEqual(read(local, BUNDLE_CHECKSUMS), before);
  write(local, oldFile, oldBytes);

  const note = "skills/comfyui-studio/operator-notes.md";
  write(local, note, "locally added operator notes");
  await assert.rejects(update(), err => /不在原校验清单.*operator-notes\.md/.test(err.stderr));
  assert.equal(read(local, note).toString(), "locally added operator notes");
  assert.deepEqual(read(local, BUNDLE_CHECKSUMS), before);
  fs.unlinkSync(path.join(local, note));

  const extra = path.join(local, "dist", "local-empty");
  fs.mkdirSync(extra);
  await assert.rejects(update(), err => /不在原校验清单.*local-empty/.test(err.stderr));
  assert.ok(fs.statSync(extra).isDirectory());
  fs.rmdirSync(extra);
  assert.equal(fs.readdirSync(local).some(name => name.startsWith(".agy-comfyui-")), false,
    "preflight refusals never create an installation transaction");

  const updated = JSON.parse((await update()).stdout);
  assert.equal(updated.newSha, fullCommit);
  assert.equal(updated.requiresReload, true);
  assert.equal(updated.updated, true);
  assert.equal(requests.filter(req => req === "/bundle.zip").length, 5);
  const sums = inventory(local);
  for (const [rel, bytes] of published) assert.equal(sums[rel], sha(bytes), rel);
  assert.equal(sums["dist/new-release-note.txt"], sha(read(local, "dist/new-release-note.txt")));
  assert.equal(sums["dist/build-origin.json"], sha(read(local, "dist/build-origin.json")));
  assert.equal(sums["dist/obsolete-note.txt"], undefined);
  assert.equal(sums["my-local-data.txt"], undefined);
  assert.equal(sums["README.md"], sha("ORIGINAL PUBLISHED README"), "untouched modified local files are not re-certified");
  assert.equal(read(local, "README.md").toString(), "updated outside the plugin");
  assert.equal(read(local, "my-local-data.txt").toString(), "not in the release");
  await verifyRuntime(local, manifest.version);
});

test("a failed bundle swap never leaves a new checksum inventory with the previous runtime", t => {
  const dir = fixture(t), local = path.join(dir, "local"), stage = path.join(dir, "archive");
  write(local, "plugin.json", "original");
  write(local, "dist/mcp-server.mjs", "old runtime");
  const old = lines([["plugin.json", "original"], ["dist/mcp-server.mjs", "old runtime"]]);
  write(local, BUNDLE_CHECKSUMS, old);
  write(stage, "plugin.json", "candidate");
  write(stage, "dist/mcp-server.mjs", "new runtime");
  const paths = ["plugin.json", "dist"];
  assert.equal(stageBundleChecksums(local, stage, paths), true);
  paths.push(BUNDLE_CHECKSUMS);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (from.endsWith(path.join("new", BUNDLE_CHECKSUMS)) && to === path.join(local, BUNDLE_CHECKSUMS))
      throw Error("simulated locked checksum");
    return rename(from, to);
  });
  assert.throws(() => swapBundleEntries(local, stage, new Set(paths), paths), /simulated locked checksum/);
  assert.equal(read(local, "plugin.json").toString(), "original");
  assert.equal(read(local, "dist/mcp-server.mjs").toString(), "old runtime");
  assert.equal(read(local, BUNDLE_CHECKSUMS).toString(), old);
});

test("a damaged checksum inventory is not replaced, and a raw source archive does not acquire release checksums", t => {
  const dir = fixture(t), local = path.join(dir, "local"), stage = path.join(dir, "archive");
  write(local, "plugin.json", "original");
  write(stage, "plugin.json", "candidate");
  assert.equal(stageBundleChecksums(local, stage, ["plugin.json"]), false);
  assert.equal(fs.existsSync(path.join(stage, BUNDLE_CHECKSUMS)), false);
  const damaged = "unfinished download\n";
  write(local, BUNDLE_CHECKSUMS, damaged);
  assert.throws(() => stageBundleChecksums(local, stage, ["plugin.json"]), /无法核验/);
  assert.equal(read(local, BUNDLE_CHECKSUMS).toString(), damaged);
  assert.equal(fs.existsSync(path.join(stage, BUNDLE_CHECKSUMS)), false);
});
