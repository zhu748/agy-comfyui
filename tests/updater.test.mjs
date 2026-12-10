import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { zipSync } from "fflate";
const execFileAsync = promisify(execFile);
import { chromium } from "playwright-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  applyPluginUpdate,
  checkPluginUpdate,
  compareSemver,
  detectInstallInfo,
  findOfficialAgyCli,
  isTestVersion,
  parseSemver,
} from "../.test-dist/config/updater.js";

const rootDir = path.resolve(import.meta.dirname, "..");

async function startMockUpdateServer(state) {
  const server = createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (urlPath === "/plugin.json") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ name: "agy-comfyui", version: state.remoteVersion }));
      return;
    }
    if (urlPath === "/commit") {
      if (state.failCommit) {
        res.statusCode = 403;
        res.end(JSON.stringify({ message: "rate limit" }));
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          sha: state.remoteSha,
          html_url: `https://github.com/zhu748/agy-comfyui/commit/${state.remoteSha}`,
          commit: {
            message: state.commitMessage || "chore: test main update commit",
            committer: { date: "2026-12-09T18:50:00Z" },
          },
        }),
      );
      return;
    }
    if (urlPath === "/main.zip") {
      res.setHeader("content-type", "application/zip");
      res.end(state.zipBuffer);
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    manifestUrl: `${baseUrl}/plugin.json`,
    commitUrl: `${baseUrl}/commit`,
    archiveUrl: `${baseUrl}/main.zip`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function makeArchiveZip(version, markerContent = "updated-content") {
  const enc = (s) => new Uint8Array(Buffer.from(s, "utf8"));
  const files = {
    "agy-comfyui-main/plugin.json": enc(JSON.stringify({ name: "agy-comfyui", version }, null, 2)),
    "agy-comfyui-main/hooks.json": enc("{}"),
    "agy-comfyui-main/mcp_config.json": enc(
      JSON.stringify({ mcpServers: { comfyui: { command: "node", args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs"] } } }),
    ),
    "agy-comfyui-main/dist/mcp-server.mjs": enc(`// ${markerContent}\n`),
    "agy-comfyui-main/dist/ui/studio.html": enc("<!doctype html><html><body>Studio</body></html>"),
    "agy-comfyui-main/dist/ui/inline-card.html": enc("<!doctype html><html><body>Card</body></html>"),
    "agy-comfyui-main/dist/hook.mjs": enc("// hook\n"),
    "agy-comfyui-main/dist/sidecar.mjs": enc("// sidecar\n"),
    "agy-comfyui-main/dist/scoped/configure.mjs": enc("// configure\n"),
    "agy-comfyui-main/dist/scoped/hook.mjs": enc("// scoped-hook\n"),
    "agy-comfyui-main/skills/comfyui-studio/SKILL.md": enc("---\nname: comfyui-studio\ndescription: test\n---\n"),
  };
  return Buffer.from(zipSync(files));
}

function writeMinimalPluginDir(dir, version) {
  const write = (rel, txt) => {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, txt, "utf8");
  };
  write("plugin.json", JSON.stringify({ name: "agy-comfyui", version }, null, 2));
  write("hooks.json", "{}");
  write("mcp_config.json", JSON.stringify({ mcpServers: { comfyui: { command: "node", args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs"] } } }));
  write("dist/mcp-server.mjs", "// initial\n");
  write("dist/ui/studio.html", "<!doctype html><html><body>initial</body></html>");
  write("dist/ui/inline-card.html", "<!doctype html><html><body>initial</body></html>");
  write("dist/hook.mjs", "// initial\n");
  write("dist/sidecar.mjs", "// initial\n");
  write("dist/scoped/configure.mjs", "// initial\n");
  write("dist/scoped/hook.mjs", "// initial\n");
  write("skills/comfyui-studio/SKILL.md", "---\nname: comfyui-studio\ndescription: test\n---\n");
}

function runGit(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("GitHub main-branch update detection & self-updater", () => {
  test("semver ordering and test/beta version detection", () => {
    assert.equal(isTestVersion("0.2.3-beta.1"), true);
    assert.equal(isTestVersion("0.2.3"), false);
    assert.equal(isTestVersion("0.0.1"), false);
    assert.equal(compareSemver("0.0.1", "0.2.3-beta.1"), -1);
    assert.equal(compareSemver("0.2.3-beta.1", "0.2.2"), 1);
    assert.equal(compareSemver("0.2.3-beta.2", "0.2.3-beta.1"), 1);
    assert.equal(compareSemver("0.2.3", "0.2.3-beta.2"), 1);
    assert.equal(parseSemver("0.2.3-beta..1"),null);
    assert.equal(parseSemver("0.2.3-beta.01"),null);
    assert.equal(compareSemver("0.2.3-beta.9007199254740993","0.2.3-beta.9007199254740992"),1);
    assert.equal(compareSemver("0.2.3-rc.1", "0.2.3-beta.9"), 1);
  });

  test("bundle mode checks main branch (with commit API fallback) and applies verified ZIP update", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-upd-bundle-"));
    const pluginDir = path.join(tmp, "plugin");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    writeMinimalPluginDir(pluginDir, "0.2.3-beta.1");

    const state = {
      remoteVersion: "0.2.3-beta.2",
      remoteSha: "abcdef1234567890abcdef1234567890abcdef12",
      commitMessage: "feat: beta 2 improvements",
      failCommit: true,
      zipBuffer: makeArchiveZip("0.2.3-beta.2", "marker-beta-2"),
    };
    const mockSrv = await startMockUpdateServer(state);
    try {
      const check1 = await checkPluginUpdate({
        pluginRoot: pluginDir,
        dataDir,
        manifestUrl: mockSrv.manifestUrl,
        commitUrl: mockSrv.commitUrl,
      });
      assert.equal(check1.installMode, "bundle");
      assert.equal(check1.isTestBuild, true);
      assert.equal(check1.updateAvailable, true);
      assert.equal(check1.updateReason, "version_newer");
      assert.ok(check1.commitCheckNote);

      await assert.rejects(
        () => applyPluginUpdate({ confirm: false, pluginRoot: pluginDir, dataDir, ...mockSrv }),
        /confirm: true/,
      );

      const savedVersion=state.remoteVersion;
      state.remoteVersion="0.2.3-beta.1";
      const versionOnly=await checkPluginUpdate({pluginRoot:pluginDir,dataDir,...mockSrv});
      assert.equal(versionOnly.updateReason,"version_match_only");assert.equal(versionOnly.updateAvailable,false);
      state.failCommit = false;
      const oldBundle=await checkPluginUpdate({pluginRoot:pluginDir,dataDir,...mockSrv});
      assert.equal(oldBundle.updateReason,"commit_unknown");assert.equal(oldBundle.updateAvailable,true);
      state.remoteVersion=savedVersion;
      const checkedZip = state.zipBuffer;
      state.zipBuffer = makeArchiveZip("0.2.3-beta.3", "different-build");
      await assert.rejects(() => applyPluginUpdate({confirm: true, pluginRoot: pluginDir, dataDir, ...mockSrv}), /不一致/);
      assert.equal(detectInstallInfo(pluginDir, dataDir).currentVersion, "0.2.3-beta.1");
      assert.match(fs.readFileSync(path.join(pluginDir, "dist/mcp-server.mjs"), "utf8"), /initial/);
      state.zipBuffer = checkedZip;
      const applied = await applyPluginUpdate({
        confirm: true,
        pluginRoot: pluginDir,
        dataDir,
        manifestUrl: mockSrv.manifestUrl,
        commitUrl: mockSrv.commitUrl,
        archiveUrl: mockSrv.archiveUrl,
      });
      assert.equal(applied.ok, true);
      assert.equal(applied.updated, true);
      assert.equal(applied.method, "github_main_archive");
      assert.equal(applied.requiresReload, true);
      assert.equal(applied.previousVersion, "0.2.3-beta.1");
      assert.equal(applied.newVersion, "0.2.3-beta.2");
      assert.match(fs.readFileSync(path.join(pluginDir, "dist/mcp-server.mjs"), "utf8"), /marker-beta-2/);

      const checkAfterSame = await checkPluginUpdate({
        pluginRoot: pluginDir,
        dataDir,
        manifestUrl: mockSrv.manifestUrl,
        commitUrl: mockSrv.commitUrl,
      });
      assert.equal(checkAfterSame.updateAvailable, false);
      assert.equal(checkAfterSame.updateReason, "up_to_date");

      // New commit on main with same version should trigger commit_ahead via update-state.json
      state.remoteSha = "9999991234567890abcdef1234567890abcdef99";
      const checkCommitAhead = await checkPluginUpdate({
        pluginRoot: pluginDir,
        dataDir,
        manifestUrl: mockSrv.manifestUrl,
        commitUrl: mockSrv.commitUrl,
      });
      assert.equal(checkCommitAhead.updateAvailable, true);
      assert.equal(checkCommitAhead.updateReason, "commit_ahead");
    } finally {
      await mockSrv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("git mode detects dirty worktree, checks origin/main, and fast-forwards cleanly", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-upd-git-"));
    const bareRepo = path.join(tmp, "origin.git");
    const seedRepo = path.join(tmp, "seed");
    const cloneRepo = path.join(tmp, "clone");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    let mockSrv;
    try {
      runGit(tmp, ["init", "--bare", "-b", "main", bareRepo]);
      runGit(tmp, ["clone", bareRepo, seedRepo]);
      runGit(seedRepo, ["config", "user.name", "zhu748"]);
      runGit(seedRepo, ["config", "user.email", "212748551+zhu748@users.noreply.github.com"]);
      writeMinimalPluginDir(seedRepo, "0.2.3-beta.1");
      runGit(seedRepo, ["add", "."]);
      runGit(seedRepo, ["commit", "-m", "init beta 1"]);
      runGit(seedRepo, ["push", "-u", "origin", "main"]);

      runGit(tmp, ["clone", "-b", "main", bareRepo, cloneRepo]);
      runGit(cloneRepo, ["config", "user.name", "zhu748"]);
      runGit(cloneRepo, ["config", "user.email", "212748551+zhu748@users.noreply.github.com"]);

      // Push commit 2 to bare origin/main
      writeMinimalPluginDir(seedRepo, "0.2.3");
      fs.writeFileSync(path.join(seedRepo, "dist/mcp-server.mjs"), "// updated-in-git-main\n");
      runGit(seedRepo, ["add", "."]);
      runGit(seedRepo, ["commit", "-m", "release 0.2.3"]);
      runGit(seedRepo, ["push", "origin", "main"]);
      const headSha = runGit(seedRepo, ["rev-parse", "HEAD"]);

      const remoteState = {
        remoteVersion: "0.2.3",
        remoteSha: headSha,
        commitMessage: "release 0.2.3",
        zipBuffer: Buffer.alloc(0),
      };
      mockSrv = await startMockUpdateServer(remoteState);

      const info = detectInstallInfo(cloneRepo, dataDir);
      assert.equal(info.installMode, "git");
      assert.equal(info.localBranch, "main");
      assert.equal(info.dirty, false);

      // Dirty worktree refuses update
      fs.writeFileSync(path.join(cloneRepo, "dirty.txt"), "uncommitted");
      await assert.rejects(
        () => applyPluginUpdate({ confirm: true, pluginRoot: cloneRepo, dataDir, manifestUrl: mockSrv.manifestUrl, commitUrl: mockSrv.commitUrl }),
        /未提交的本地修改/,
      );
      fs.rmSync(path.join(cloneRepo, "dirty.txt"));

      const beforeUpdate = runGit(cloneRepo, ["rev-parse", "HEAD"]);
      remoteState.remoteSha = "f".repeat(40);
      await assert.rejects(() => applyPluginUpdate({confirm: true, pluginRoot: cloneRepo, dataDir, ...mockSrv}), /不一致/);
      assert.equal(runGit(cloneRepo, ["rev-parse", "HEAD"]), beforeUpdate);
      remoteState.remoteSha = headSha;
      const updated = await applyPluginUpdate({
        confirm: true,
        pluginRoot: cloneRepo,
        dataDir,
        manifestUrl: mockSrv.manifestUrl,
        commitUrl: mockSrv.commitUrl,
      });
      assert.equal(updated.ok, true);
      assert.equal(updated.updated, true);
      assert.equal(updated.method, "git_fast_forward");
      assert.equal(updated.newVersion, "0.2.3");
      assert.equal(updated.newSha, headSha);
      assert.match(fs.readFileSync(path.join(cloneRepo, "dist/mcp-server.mjs"), "utf8"), /updated-in-git-main/);

      const branch="fix/experimental";
      runGit(seedRepo,["switch","-c",branch]);
      fs.writeFileSync(path.join(seedRepo,"dist/mcp-server.mjs"),"// experimental-same-version\n");
      runGit(seedRepo,["add","."]);
      runGit(seedRepo,["commit","-m","same version on another branch"]);
      runGit(seedRepo,["push","origin",branch]);
      remoteState.remoteSha=runGit(seedRepo,["rev-parse","HEAD"]);
      const branchCheck=await checkPluginUpdate({pluginRoot:cloneRepo,dataDir,branch,...mockSrv});
      assert.equal(branchCheck.updateReason,"branch_changed");
      assert.equal(branchCheck.remoteBuildKind,"experimental");
      const switched=await applyPluginUpdate({confirm:true,pluginRoot:cloneRepo,dataDir,branch,
        expectedCommitSha:branchCheck.remoteCommitSha,...mockSrv});
      assert.equal(switched.method,"git_branch_switch");
      assert.equal(switched.previousVersion,switched.newVersion);
      assert.equal(runGit(cloneRepo,["branch","--show-current"]),branch);
      assert.equal(runGit(cloneRepo,["rev-parse","main"]),headSha);
      assert.equal(runGit(cloneRepo,["rev-parse","HEAD"]),remoteState.remoteSha);
    } finally {
      await mockSrv?.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("release commit classification and same-version update persist across restarts without shared state", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(),"agy-release-commit-"));
    const pluginRoot = path.join(tmp,"plugin");
    const formal = "5a106180bc01837a9f9139c141e322f59f196434";
    const experimental = "b".repeat(40);
    writeMinimalPluginDir(pluginRoot,"0.0.1");
    const source = path.join(pluginRoot,"dist/build-origin.json");
    fs.writeFileSync(source,JSON.stringify({version:"0.0.1",commit:formal,branch:"main",dirty:false}));
    assert.equal(detectInstallInfo(pluginRoot).buildKind,"official");
    const state = {remoteVersion:"0.0.1",remoteSha:experimental,zipBuffer:makeArchiveZip("0.0.1","experimental")};
    const mockSrv = await startMockUpdateServer(state);
    try {
      const branch = "fix/experimental";
      const options = {pluginRoot,branch,...mockSrv};
      const check = await checkPluginUpdate(options);
      assert.equal(check.localBuildKind,"official");
      assert.equal(check.remoteBuildKind,"experimental");
      assert.equal(check.remoteOfficialCommitSha,formal);
      assert.equal(check.updateAvailable,true);
      state.remoteSha = "c".repeat(40);
      await assert.rejects(applyPluginUpdate({...options,confirm:true,expectedCommitSha:experimental}),/目标提交已变化/);
      assert.equal(detectInstallInfo(pluginRoot).localCommitSha,formal);
      state.remoteSha = experimental;
      const result = await applyPluginUpdate({...options,confirm:true,expectedCommitSha:experimental});
      assert.equal(result.newBuildKind,"experimental");
      assert.equal(result.previousVersion,result.newVersion);
      const reopened = detectInstallInfo(pluginRoot);
      assert.equal(reopened.localCommitSha,experimental);
      assert.equal(reopened.localBranch,branch);
      assert.equal(reopened.buildKind,"experimental");
      assert.equal((await checkPluginUpdate(options)).updateAvailable,false);
      state.remoteSha = formal;
      assert.equal((await checkPluginUpdate({...options,branch:"main"})).remoteBuildKind,"official");
      await assert.rejects(checkPluginUpdate({...options,branch:"../outside"}),/分支名无效/);
    } finally {
      await mockSrv.close();
      fs.rmSync(tmp,{recursive:true,force:true});
    }
  });

  test("packaged stdio MCP exposes comfyui_check_update, comfyui_update_plugin, configure CLI, and Settings UI update flow", { timeout: 30000 }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-upd-e2e-"));
    const pluginDir = path.join(tmp, "plugin");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.cpSync(path.join(rootDir, "plugin.json"), path.join(pluginDir, "plugin.json"));
    fs.cpSync(path.join(rootDir, "mcp_config.json"), path.join(pluginDir, "mcp_config.json"));
    fs.cpSync(path.join(rootDir, "skills"), path.join(pluginDir, "skills"), { recursive: true });
    fs.cpSync(path.join(rootDir, "dist"), path.join(pluginDir, "dist"), { recursive: true });

    const remoteMeta = {
      remoteVersion: "0.9.0",
      remoteSha: "1234567890abcdef1234567890abcdef12345678",
      commitMessage: "feat: 0.9.0 on main",
      zipBuffer: makeArchiveZip("0.9.0", "mcp-e2e-updated"),
    };
    const mockSrv = await startMockUpdateServer(remoteMeta);
    const env = {
      ...process.env,
      HOME: tmp,
      USERPROFILE: tmp,
      AGY_COMFY_HOME: path.join(tmp, "home"),
      AGY_COMFYUI_DATA_DIR: dataDir,
      AGY_COMFYUI_NO_POINTER: "1",
      AGY_COMFYUI_PLUGIN_ROOT: pluginDir,
      AGY_COMFYUI_UPDATE_MANIFEST_URL: mockSrv.manifestUrl,
      AGY_COMFYUI_UPDATE_COMMIT_URL: mockSrv.commitUrl,
      AGY_COMFYUI_UPDATE_ARCHIVE_URL: mockSrv.archiveUrl,
      AGY_COMFYUI_PREFLIGHT: "1",
    };

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(pluginDir, "dist/mcp-server.mjs")],
      cwd: pluginDir,
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "updater-e2e-client", version: "1.0.0" });

    try {
      // 1. configure.mjs --check-update CLI
      const cliCheck = await execFileAsync(process.execPath, [path.join(pluginDir, "dist/scoped/configure.mjs"), "--check-update"], {
        env,
        encoding: "utf8",
      });
      const cliJson = JSON.parse(cliCheck.stdout);
      assert.equal(cliJson.updateAvailable, true);
      assert.equal(cliJson.remoteVersion, "0.9.0");

      // 2. Packaged MCP tools
      await client.connect(transport);
      const chk = await client.callTool({ name: "comfyui_check_update", arguments: {} });
      const chkData = chk.structuredContent || JSON.parse(chk.content[0].text);
      assert.equal(chkData.updateAvailable, true);
      assert.equal(chkData.remoteVersion, "0.9.0");
      const currentVersion = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8")).version;
      assert.equal(chkData.currentVersion, currentVersion);
      assert.equal(chkData.isTestBuild, isTestVersion(currentVersion));

      const denied = await client.callTool({ name: "comfyui_update_plugin", arguments: {} });
      assert.equal(denied.isError, true);

      // 3. Playwright UI test in Settings tab clicking "检测更新" -> "从 main 分支更新" -> "确认更新插件 (main)"
      const executable = [process.env.AGY_CHROMIUM, chromium.executablePath(), "/usr/bin/chromium"].find((p) => {
        try {
          return Boolean(p && fs.existsSync(p));
        } catch {
          return false;
        }
      });
      if (executable) {
        const html = fs.readFileSync(path.join(rootDir, "dist/ui/studio.html"), "utf8");
        const bridge = fs.readFileSync(path.join(rootDir, "tests/ui/pipeline-host.mjs"), "utf8");
        const top = '<!doctype html><meta charset="utf-8"><style>html,body,iframe{height:100%;width:100%;border:0;margin:0}</style><iframe sandbox="allow-scripts"></iframe><script type="module" src="/bridge"></script>';
        const uiSrv = createServer((req, res) => {
          const p = (req.url || "/").split("?")[0];
          res.setHeader("content-type", p === "/bridge" ? "text/javascript" : "text/html; charset=utf-8");
          res.end(p === "/" ? top : p === "/studio" ? html : bridge);
        });
        await new Promise((r) => uiSrv.listen(0, "127.0.0.1", r));
        let browser;
        try {
          browser = await chromium.launch({ headless: true, executablePath: executable });
          const page = await browser.newPage({ viewport: { width: 1000, height: 820 } });
          await page.exposeFunction("initialScene", () => ({ content: [{ type: "text", text: "{}" }] }));
          await page.exposeFunction("abortRelay", () => {});
          await page.exposeFunction("proxyTool", async (_id, p) => client.callTool(p));
          await page.goto(`http://127.0.0.1:${uiSrv.address().port}/`);
          const f = page.frameLocator("iframe");
          await f.getByRole("button", { name: "设置", exact: true }).click();
          await f.getByRole("textbox", {name:"更新分支"}).fill("fix/experimental");
          await f.getByRole("button", { name: "检测更新" }).click();
          await f.getByText("feat: 0.9.0 on main").waitFor();
          await f.getByRole("button", { name: "实验版本更新" }).click();
          await f.getByRole("button", { name: "确认更新插件 · fix/experimental" }).click();
          await f.getByText(/更新已完成，请重载 Antigravity 插件/).waitFor();
          const updatedMeta = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
          assert.equal(updatedMeta.version, "0.9.0");
          assert.match(fs.readFileSync(path.join(pluginDir, "dist/mcp-server.mjs"), "utf8"), /mcp-e2e-updated/);
          assert.equal(detectInstallInfo(pluginDir).localBranch,"fix/experimental");
        } finally {
          try { await browser?.close(); }
          finally { await new Promise((r) => uiSrv.close(r)); }
        }
      }
    } finally {
      await client.close().catch(() => {});
      await mockSrv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("findOfficialAgyCli and managed-mode upgrades respect executable checks, AGY_CLI, non-locking CWD, and PS 5.1 commands", { skip: process.platform === "win32" && "POSIX executable shim fixture" }, async () => {
    const { createHash } = await import("node:crypto");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-upd-managed-"));
    const prevPath = process.env.PATH;
    const prevAgyCli = process.env.AGY_CLI;
    const prevHome = process.env.HOME;

    const brokenDir = path.join(tmp, "bin-broken");
    const nonExecDir = path.join(tmp, "bin-nonexec");
    const validDir = path.join(tmp, "bin-valid");
    const overrideBin = path.join(tmp, "override-agy");
    const pluginDir = path.join(tmp, ".gemini", "config", "plugins", "agy-comfyui");
    const dataDir = path.join(tmp, "data");
    const cwdLog = path.join(tmp, "cwds.log");
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.mkdirSync(nonExecDir, { recursive: true });
    fs.mkdirSync(validDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    try {
      // 1. findOfficialAgyCli ignores dangling symlinks & non-executable files, honors valid PATH & AGY_CLI
      fs.symlinkSync(path.join(tmp, "missing-target"), path.join(brokenDir, "agy"));
      fs.writeFileSync(path.join(nonExecDir, "agy"), "#!/bin/sh\necho bad\n", { mode: 0o644 });
      const validBin = path.join(validDir, "agy");
      fs.writeFileSync(validBin, '#!/bin/sh\nif [ "$1" = "plugin" ] && [ "$2" = "list" ]; then\n  if [ -e "' + pluginDir + '" ]; then printf "[{\\"name\\":\\"agy-comfyui\\",\\"version\\":\\"0.2.3-beta.1\\"}]" ; else printf "[]"; fi\nfi\n', { mode: 0o755 });
      fs.writeFileSync(overrideBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });

      delete process.env.AGY_CLI;
      process.env.PATH = [brokenDir, nonExecDir, validDir].join(path.delimiter);
      assert.equal(findOfficialAgyCli(), validBin);

      process.env.AGY_CLI = overrideBin;
      assert.equal(findOfficialAgyCli(), overrideBin);

      // 2. Managed install WITHOUT agy CLI -> staged_manual with lock-free PS 5.1 commands (no cd "${pluginDir}" / no &&)
      writeMinimalPluginDir(pluginDir, "0.2.3-beta.1");
      fs.mkdirSync(path.join(pluginDir, "sidecars/comfyui-watcher"), { recursive: true });
      fs.writeFileSync(path.join(pluginDir, "sidecars/comfyui-watcher/sidecar.json"), '{"display_name":"w","description":"d","command":"node","args":["x"],"restart_policy":"on-failure"}');
      const receipt = { marker: "agy-comfyui:official-cli-installer:v3", id: "agy-comfyui", version: "0.2.3-beta.1", sidecarDefinition: true, files: {} };
      const walkHash = (dir, rel = "") => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const r = rel ? `${rel}/${ent.name}` : ent.name;
          if (r === "agy-comfyui.install-receipt.json") continue;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            receipt.files[`${r}/`] = "directory";
            walkHash(full, r);
          } else {
            receipt.files[r] = createHash("sha256").update(fs.readFileSync(full)).digest("hex");
          }
        }
      };

      const oldManageScript = [
        'import fs from "node:fs";',
        'const [cmd] = process.argv.slice(2);',
        `fs.appendFileSync(${JSON.stringify(cwdLog)}, cmd + ":" + process.cwd() + "\\n");`,
        `if (cmd === "inspect") { const version=JSON.parse(fs.readFileSync(${JSON.stringify(path.join(pluginDir,"plugin.json"))}, "utf8")).version;
          console.log(JSON.stringify({ installed: true, version, integrity: "verified", hostRegistration: "recognized",
            sidecarDefinition: fs.existsSync(${JSON.stringify(path.join(pluginDir,"sidecars/comfyui-watcher/sidecar.json"))}),
            pluginEnabled: true, canRequireEnabledForUninstall: true })); }`,
        `else if (cmd === "uninstall") { if (!process.argv.includes("--require-enabled")) process.exit(42); fs.rmSync(${JSON.stringify(pluginDir)}, { recursive: true, force: true }); }`,
      ].join("\n");
      fs.mkdirSync(path.join(pluginDir, "scripts/windows"), { recursive: true });
      fs.writeFileSync(path.join(pluginDir, "scripts/windows/manage.mjs"), oldManageScript);
      walkHash(pluginDir);
      fs.writeFileSync(path.join(pluginDir, "agy-comfyui.install-receipt.json"), JSON.stringify(receipt, null, 2));

      assert.equal(detectInstallInfo(pluginDir, dataDir).receiptSidecar, true);

      const newManageScript = [
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const [cmd] = process.argv.slice(2);',
        'if (cmd === "validate") { process.exit(0); }',
        'if (cmd === "install") {',
        `  fs.mkdirSync(${JSON.stringify(pluginDir)}, { recursive: true });`,
        `  fs.cpSync(path.resolve(import.meta.dirname, "../.."), ${JSON.stringify(pluginDir)}, { recursive: true });`,
        '}',
      ].join("\n");

      const enc = (s) => new Uint8Array(Buffer.from(s, "utf8"));
      const managedZip = Buffer.from(
        zipSync({
          "agy-comfyui-main/plugin.json": enc(JSON.stringify({ name: "agy-comfyui", version: "0.2.4" })),
          "agy-comfyui-main/hooks.json": enc("{}"),
          "agy-comfyui-main/mcp_config.json": enc(JSON.stringify({ mcpServers: { comfyui: { command: "node", args: ["${PLUGIN_ROOT}/dist/mcp-server.mjs"] } } })),
          "agy-comfyui-main/dist/mcp-server.mjs": enc("// managed-updated\n"),
          "agy-comfyui-main/dist/ui/studio.html": enc("<!doctype html><html><body>Studio</body></html>"),
          "agy-comfyui-main/dist/ui/inline-card.html": enc("<!doctype html><html><body>Card</body></html>"),
          "agy-comfyui-main/dist/hook.mjs": enc("// hook\n"),
          "agy-comfyui-main/dist/sidecar.mjs": enc("// sidecar\n"),
          "agy-comfyui-main/dist/scoped/configure.mjs": enc("// configure\n"),
          "agy-comfyui-main/dist/scoped/hook.mjs": enc("// scoped-hook\n"),
          "agy-comfyui-main/skills/comfyui-studio/SKILL.md": enc("---\nname: comfyui-studio\ndescription: test\n---\n"),
          "agy-comfyui-main/rules/AGENTS.md": enc("Use the plugin for ComfyUI jobs."),
          "agy-comfyui-main/sidecars/comfyui-watcher/sidecar.json": fs.readFileSync(path.join(pluginDir,"sidecars/comfyui-watcher/sidecar.json")),
          "agy-comfyui-main/scripts/windows/manage.mjs": enc(newManageScript),
        }),
      );
      const mockSrv = await startMockUpdateServer({
        remoteVersion: "0.2.4",
        remoteSha: "1111222233334444555566667777888899990000",
        zipBuffer: managedZip,
      });

      try {
        delete process.env.AGY_CLI;
        process.env.HOME = tmp;
        process.env.PATH = nonExecDir; // no agy CLI available
        const staged = await applyPluginUpdate({ confirm: true, pluginRoot: pluginDir, dataDir, ...mockSrv });
        assert.equal(staged.ok, true);
        assert.equal(staged.stagedForManualInstall, true);
        assert.equal(staged.method, "staged_manual");
        assert.ok(staged.manualCommands && staged.manualCommands.length === 2);
        assert.ok(!staged.manualCommands[0].includes("cd "), "manual uninstall command must not lock pluginDir via cd");
        assert.ok(!staged.manualCommands.some((c) => c.includes("&&")), "manual commands must work in Windows PowerShell 5.1");
        assert.match(staged.manualCommands[0], /validate --with-sidecar/);
        assert.match(staged.manualCommands[1], /--update.*--expected-commit/);

        // 3. Managed install WITH agy CLI invokes oldManage from stageDir (not pluginDir) and succeeds
        const managedRes = await applyPluginUpdate({
          confirm: true,
          pluginRoot: pluginDir,
          dataDir,
          agyBin: validBin,
          ...mockSrv,
        });
        assert.equal(managedRes.ok, true);
        assert.equal(managedRes.updated, true);
        assert.equal(managedRes.method, "agy_managed_reinstall");
        const recordedCwds = fs.readFileSync(cwdLog, "utf8").trim().split("\n");
        assert.deepEqual(recordedCwds.map(row => row.split(":")[0]), ["inspect", "uninstall", "inspect"]);
        for (const line of recordedCwds) {
          assert.ok(!line.endsWith(":" + pluginDir), `Child manage.mjs must not lock pluginRoot as CWD: ${line}`);
        }
        assert.equal(JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8")).version, "0.2.4");
      } finally {
        await mockSrv.close();
      }
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevAgyCli === undefined) delete process.env.AGY_CLI;
      else process.env.AGY_CLI = prevAgyCli;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
