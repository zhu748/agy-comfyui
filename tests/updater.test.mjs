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

      state.failCommit = false;
      const savedVersion=state.remoteVersion;
      state.remoteVersion="0.2.3-beta.1";
      const versionOnly=await checkPluginUpdate({pluginRoot:pluginDir,dataDir,...mockSrv});
      assert.equal(versionOnly.updateReason,"version_match_only");assert.equal(versionOnly.updateAvailable,false);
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
    } finally {
      await mockSrv?.close();
      fs.rmSync(tmp, { recursive: true, force: true });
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
        const browser = await chromium.launch({ headless: true, executablePath: executable });
        try {
          const page = await browser.newPage({ viewport: { width: 1000, height: 820 } });
          await page.exposeFunction("initialScene", () => ({ content: [{ type: "text", text: "{}" }] }));
          await page.exposeFunction("abortRelay", () => {});
          await page.exposeFunction("proxyTool", async (_id, p) => client.callTool(p));
          await page.goto(`http://127.0.0.1:${uiSrv.address().port}/`);
          const f = page.frameLocator("iframe");
          await f.getByRole("button", { name: "设置", exact: true }).click();
          await f.getByRole("button", { name: "检测更新" }).click();
          await f.getByText("发现可用更新", { exact: true }).waitFor();
          await f.getByText("feat: 0.9.0 on main").waitFor();
          await f.getByRole("button", { name: "从 main 分支更新" }).click();
          await f.getByRole("button", { name: "确认更新插件 (main)" }).click();
          await f.getByText(/更新已完成，请重载 Antigravity 插件/).waitFor();
          const updatedMeta = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
          assert.equal(updatedMeta.version, "0.9.0");
          assert.match(fs.readFileSync(path.join(pluginDir, "dist/mcp-server.mjs"), "utf8"), /mcp-e2e-updated/);
        } finally {
          await browser.close();
          await new Promise((r) => uiSrv.close(r));
        }
      }
    } finally {
      await client.close().catch(() => {});
      await mockSrv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
