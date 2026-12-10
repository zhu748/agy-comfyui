import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const root = path.resolve(import.meta.dirname, "..");
const configure = process.env.AGY_TEST_CONFIGURE || path.join(root, "dist/scoped/configure.mjs");
const run = promisify(execFile);
const git = (cwd, ...args) => execFileSync("git",
  ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", "-C", cwd, ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const manifest = version => JSON.stringify({ name: "agy-comfyui", version });
async function put(root, name, data) {
  const file = path.join(root, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, data);
}

test("a failed Git update to an existing branch leaves both branch refs and the original checkout untouched", { timeout: 30000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "agy update r22 "));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 }));
  const published = path.join(dir, "published"), installed = path.join(dir, "installed");
  await mkdir(published);
  git(published, "init", "-b", "main");
  git(published, "config", "user.name", "Fixture");
  git(published, "config", "user.email", "fixture@example.invalid");
  await put(published, ".gitignore", "/operator.txt\n");
  await put(published, "plugin.json", manifest("1.2.3"));
  for (const file of ["mcp_config.json", "hooks.json", "dist/mcp-server.mjs", "dist/ui/studio.html",
    "dist/ui/inline-card.html", "dist/hook.mjs", "dist/sidecar.mjs", "dist/scoped/configure.mjs",
    "dist/scoped/hook.mjs", "skills/comfyui-studio/SKILL.md"])
    await put(published, file, "regular runtime fixture\n");
  git(published, "add", ".");
  git(published, "commit", "-m", "Installed main");
  const main = git(published, "rev-parse", "HEAD");

  git(published, "switch", "-c", "fix/candidate");
  await put(published, "selected-branch.txt", "old candidate branch\n");
  git(published, "add", ".");
  git(published, "commit", "-m", "Earlier candidate branch");
  const previousBranchTip = git(published, "rev-parse", "HEAD");
  git(dir, "clone", "-b", "main", published, installed);
  git(installed, "branch", "fix/candidate", previousBranchTip);

  const candidate = manifest("1.2.4");
  await put(published, "plugin.json", candidate);
  await put(published, "operator.txt", "newly tracked published file");
  git(published, "add", ".");
  git(published, "add", "-f", "operator.txt");
  git(published, "commit", "-m", "New candidate branch");
  const latest = git(published, "rev-parse", "HEAD");
  await put(installed, "operator.txt", "ignore-protected operator file");

  const server = createServer((req, res) => {
    if (req.url === "/commit") res.end(JSON.stringify({ sha: latest }));
    else if (req.url === "/manifest") res.end(candidate);
    else { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = "http://127.0.0.1:" + server.address().port;
  const apply = () => run(process.execPath, [
    configure, "--update", "--branch", "fix/candidate", "--expected-commit", latest,
  ], { cwd: dir, timeout: 12000, env: {
    ...process.env, HOME: dir, USERPROFILE: dir, AGY_COMFYUI_PLUGIN_ROOT: installed,
    AGY_COMFYUI_DATA_DIR: path.join(dir, "data"), AGY_COMFYUI_NO_POINTER: "1",
    AGY_COMFYUI_UPDATE_COMMIT_URL: base + "/commit", AGY_COMFYUI_UPDATE_MANIFEST_URL: base + "/manifest",
  } });

  await assert.rejects(apply(), e => e.code === 1 && /operator\.txt/.test(e.stderr));
  assert.equal(git(installed, "branch", "--show-current"), "main");
  assert.equal(git(installed, "rev-parse", "HEAD"), main);
  assert.equal(git(installed, "rev-parse", "fix/candidate"), previousBranchTip);
  assert.equal(await readFile(path.join(installed, "operator.txt"), "utf8"), "ignore-protected operator file");
  await assert.rejects(readFile(path.join(installed, "selected-branch.txt")), { code: "ENOENT" });

  await rm(path.join(installed, "operator.txt"));
  const other = path.join(dir, "other-worktree");
  git(installed, "worktree", "add", other, "fix/candidate");
  await assert.rejects(apply(), e => e.code === 1 && /worktree/i.test(e.stderr));
  assert.equal(git(installed, "branch", "--show-current"), "main");
  assert.equal(git(other, "rev-parse", "HEAD"), previousBranchTip);
  git(installed, "worktree", "remove", other);

  // A transactional checkout must not turn the fast-forward policy into a
  // force update. Leave a local-only tip, then restore the fixture's ancestor.
  git(installed, "config", "user.name", "Fixture");
  git(installed, "config", "user.email", "fixture@example.invalid");
  const tree = git(installed, "rev-parse", previousBranchTip + "^{tree}");
  const divergent = git(installed, "commit-tree", tree, "-p", previousBranchTip, "-m", "Local-only branch commit");
  git(installed, "update-ref", "refs/heads/fix/candidate", divergent, previousBranchTip);
  await assert.rejects(apply(), e => e.code === 1 && /分叉/.test(e.stderr));
  assert.equal(git(installed, "branch", "--show-current"), "main");
  assert.equal(git(installed, "rev-parse", "fix/candidate"), divergent);
  git(installed, "update-ref", "refs/heads/fix/candidate", previousBranchTip, divergent);

  // With no refusal, the same pinned update fast-forwards the chosen branch
  // while leaving the original branch's commit intact.
  const completed = JSON.parse((await apply()).stdout);
  assert.equal(completed.method, "git_branch_switch");
  assert.equal(completed.newSha, latest);
  assert.equal(completed.requiresReload, true);
  assert.equal(git(installed, "branch", "--show-current"), "fix/candidate");
  assert.equal(git(installed, "rev-parse", "HEAD"), latest);
  assert.equal(git(installed, "rev-parse", "main"), main);
  assert.equal(await readFile(path.join(installed, "plugin.json"), "utf8"), candidate);
});
