import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { verifyRuntime } from "../scripts/windows/verify-runtime.mjs";

const project = path.resolve(import.meta.dirname, "..");
const cli = process.env.AGY_TEST_CONFIGURE || path.join(project, "dist", "scoped", "configure.mjs");
const run = promisify(execFile);
const git = (cwd, ...args) => execFileSync("git", [
  "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", "-C", cwd, ...args,
], {
  encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
}).trim();

async function temp(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "agy install r21 "));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 }));
  return dir;
}
async function put(dir, rel, value) {
  const file = path.join(dir, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, value);
}

test("Git update validates regular runtime files and protects ignored operator files before moving HEAD", { timeout: 20000 }, async t => {
  const dir = await temp(t), repo = path.join(dir, "published"), checkout = path.join(dir, "installed");
  await mkdir(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "fixture@example.invalid");
  await put(repo, ".gitignore", "/operator-note.txt\n");
  await put(repo, "plugin.json", JSON.stringify({ name: "agy-comfyui", version: "1.0.0" }));
  const runtimeFiles = [
    "mcp_config.json", "hooks.json", "dist/mcp-server.mjs", "dist/ui/studio.html",
    "dist/ui/inline-card.html", "dist/hook.mjs", "dist/sidecar.mjs",
    "dist/scoped/configure.mjs", "dist/scoped/hook.mjs", "skills/comfyui-studio/SKILL.md",
  ];
  for (const rel of runtimeFiles) await put(repo, rel, "original runtime\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Original installed release");
  git(dir, "clone", repo, checkout);
  const installed = git(checkout, "rev-parse", "HEAD");

  // File type in Git must be checked before checkout. Write a fixture index
  // with mode 120000 so this invariant is tested on Windows without symlink rights.
  const version = "1.0.1", manifest = JSON.stringify({ name: "agy-comfyui", version });
  await put(repo, "plugin.json", manifest);
  git(repo, "add", "plugin.json");
  const linkTarget = "missing-runtime";
  await put(repo, ".git/link-target", linkTarget);
  const blob = git(repo, "hash-object", "-w", ".git/link-target");
  git(repo, "update-index", "--cacheinfo", "120000," + blob + ",dist/mcp-server.mjs");
  git(repo, "commit", "-m", "Candidate accidentally stored runtime as a link");
  let head = git(repo, "rev-parse", "HEAD");
  const server = createServer((req, res) => {
    if (req.url === "/commit") res.end(JSON.stringify({ sha: head }));
    else if (req.url === "/manifest") res.end(manifest);
    else { res.writeHead(404); res.end(); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const endpoint = "http://127.0.0.1:" + server.address().port;
  const env = { ...process.env, HOME: dir, USERPROFILE: dir,
    AGY_COMFYUI_PLUGIN_ROOT: checkout, AGY_COMFYUI_DATA_DIR: path.join(dir, "shared"),
    AGY_COMFYUI_NO_POINTER: "1", AGY_COMFYUI_UPDATE_COMMIT_URL: endpoint + "/commit",
    AGY_COMFYUI_UPDATE_MANIFEST_URL: endpoint + "/manifest" };
  const apply = () => run(process.execPath, [cli, "--update", "--expected-commit", head], {
    env, cwd: dir, timeout: 15000,
  });
  // Preserve both real worktree files and the old HEAD, not just report failure.
  await assert.rejects(apply(), error => error.code === 1 && /缺少常规运行文件.*dist\/mcp-server.mjs/.test(error.stderr));
  assert.equal(git(checkout, "rev-parse", "HEAD"), installed);
  assert.equal(await readFile(path.join(checkout, "dist/mcp-server.mjs"), "utf8"), "original runtime\n");

  await put(repo, "dist/mcp-server.mjs", "new runtime\n");
  await put(repo, "operator-note.txt", "new published file\n");
  git(repo, "add", "-f", "operator-note.txt", "dist/mcp-server.mjs");
  git(repo, "commit", "-m", "Regular files including a previously ignored path");
  head = git(repo, "rev-parse", "HEAD");
  await put(checkout, "operator-note.txt", "personal local note\n");
  assert.equal(git(checkout, "status", "--porcelain"), "");
  await assert.rejects(apply(), error => error.code === 1 && /operator-note.txt/.test(error.stderr));
  assert.equal(git(checkout, "rev-parse", "HEAD"), installed);
  assert.equal(await readFile(path.join(checkout, "operator-note.txt"), "utf8"), "personal local note\n");

  await rename(path.join(checkout, "operator-note.txt"), path.join(dir, "backed-up-note.txt"));
  const { stdout } = await apply();
  assert.equal(JSON.parse(stdout).method, "git_fast_forward");
  assert.equal(git(checkout, "rev-parse", "HEAD"), head);
  assert.equal(await readFile(path.join(dir, "backed-up-note.txt"), "utf8"), "personal local note\n");
});

test("release preflight requires manifest tools, both Studio routes and exact served HTML", async t => {
  const root = await temp(t), prefix = "ui://agy-comfyui/", mime = "text/html;profile=mcp-app";
  const config = JSON.parse(await readFile(path.join(project, "mcp_config.json"), "utf8"));
  const toolCfg = config.mcpServers.comfyui.tools;
  const catalog = JSON.parse(await readFile(path.join(project, "docs/MCP-INVENTORY.json"), "utf8")).tools;
  const html = "<html><body>Expected packaged UI</body></html>";
  await put(root, "mcp_config.json", JSON.stringify(config));
  for (const file of ["studio.html", "inline-card.html"]) await put(root, "dist/ui/" + file, html);
  const makeRuntime = async (mode) => {
    const batchProgress = "comfyui_ui_batch_progress";
    const card = ["comfyui_run_workflow", "comfyui_watch_job", batchProgress];
    if (mode === "extra-completion-card") card.push("comfyui_wait_job");
    const studio = ["comfyui_ui_state", "comfyui_ui_job_media", "comfyui_ui_job_action",
      "comfyui_ui_workflow_action", "comfyui_ui_settings_action"];
    const tools = [...catalog]
      .filter(name => mode !== "missing" || name !== "comfyui_list_workflows")
      .filter(name => mode !== "missing-studio-rpc" || name !== "comfyui_ui_job_action")
      .filter(name => mode !== "missing-batch-rpc" || name !== batchProgress)
      .filter(name => mode !== "missing-media" || name !== "comfyui_get_media")
      .map(name => {
        const panel = name === "comfyui_open_panel", appOnly = studio.includes(name) || name === batchProgress;
        const cardPath = name === batchProgress && mode === "dangling-card" ? "gone.html" : "inline-card.html";
        const uri = card.includes(name) ? prefix + cardPath : panel || appOnly ? prefix + "studio.html" : undefined;
        if (name === "comfyui_cancel_job" && mode === "hidden-cancel")
          return { name, _meta: { ui: { visibility: ["app"] } } };
        if (!uri || (mode === "missing-card" && name === "comfyui_watch_job")) return { name };
        return { name, _meta: {
          ui: { resourceUri: uri, ...(appOnly && !(mode === "visible-studio-rpc" && name === "comfyui_ui_job_action")
            ? { visibility: ["app"] } : {}) },
          "ui/resourceUri": mode === "stale-legacy" && name === "comfyui_run_workflow" ? prefix + "studio.html" : uri,
          ...(panel ? { "com.google.antigravity/ui": {
            entrypoints: [{ type: "global" }, ...(mode === "route" ? [] : [{ type: "aux_pane" }])],
          } } : {}),
        } };
      });
    const list = {
      initialize: { serverInfo: { name: "agy-comfyui", version: "1.0.0" }, capabilities: {
        ...(mode === "no-tools" ? {} : { tools: {} }), resources: mode === "bad-resources" ? [] : {},
      } },
      "tools/list": { tools },
      "resources/list": { resources: ["studio.html", "inline-card.html"].map(file => ({ uri: prefix + file, mimeType: mime })) },
    };
    await put(root, "dist/mcp-server.mjs", `import { createInterface } from "node:readline";
const list = ${JSON.stringify(list)};
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const result = list[message.method] || { contents: [{ uri: message.params.uri,
    mimeType: ${JSON.stringify(mime)}, text: ${JSON.stringify(mode === "fallback" ? "<html>fallback</html>" : html)} }] };
  console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
});`);
  };
  await makeRuntime("ok");
  await verifyRuntime(root, "1.0.0");
  for (const [mode, expected] of [
    ["missing-media", /missing required integration tool: comfyui_get_media/],
    ["hidden-cancel", /visibility.*comfyui_cancel_job/],
    ["no-tools", /capability.*tools/],
    ["bad-resources", /capability.*resources/],
    ["missing", /missing required integration tool: comfyui_list_workflows/],
    ["route", /native navigation entrypoint/],
    ["fallback", /does not match packaged HTML/],
    ["dangling-card", /binding.*comfyui_ui_batch_progress/],
    ["extra-completion-card", /binding.*comfyui_wait_job/],
    ["missing-batch-rpc", /missing required integration tool.*comfyui_ui_batch_progress/],
    ["missing-card", /binding.*comfyui_watch_job/],
    ["stale-legacy", /binding.*comfyui_run_workflow/],
    ["missing-studio-rpc", /missing required integration tool.*comfyui_ui_job_action/],
    ["visible-studio-rpc", /visibility.*comfyui_ui_job_action/],
  ]) {
    await makeRuntime(mode);
    await assert.rejects(verifyRuntime(root, "1.0.0"), expected);
  }
  toolCfg.comfyui_wait_job.background = "never";
  await put(root, "mcp_config.json", JSON.stringify(config));
  await assert.rejects(verifyRuntime(root, "1.0.0"), /configured for background execution/);
});
