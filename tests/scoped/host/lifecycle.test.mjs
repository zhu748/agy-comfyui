/**
 * Supply an installed official agy on PATH, or AGY_TEST_CLI=/absolute/path/to/agy.
 * If PowerShell 7 is available, supply AGY_TEST_PWSH or put pwsh on PATH. All
 * operations use newly created synthetic profiles. Nothing from an existing
 * Antigravity account/configuration is read or copied.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mock } from "../engine/mock.mjs";
import { smokeInfo, smokePNG } from "./smoke-fixtures.mjs";
import { createInterface } from "node:readline";
import { once } from "node:events";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const cli = process.env.AGY_TEST_CLI || "agy",
  ps = process.env.AGY_TEST_PWSH || "pwsh";
const trim = (res) => [res.stdout, res.stderr].filter(Boolean).join("\n").slice(-1300);
const pathParts = [
  ...(process.env.AGY_TEST_CLI ? [path.dirname(cli)] : []),
  path.dirname(process.execPath),
  process.env.PATH,
].filter(Boolean);
async function withProfile(fn) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-host-")),
    home = path.join(temp, "profile with 空格");
  const cwd = path.join(temp, "work"),
    cfg = path.join(home, ".gemini", "config"),
    installed = path.join(cfg, "plugins", "agy-comfyui");
  for (const d of [home, cwd, cfg, path.join(temp, "tmp")]) await fs.mkdir(d, { recursive: true });
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    LOCALAPPDATA: path.join(home, "local"),
    APPDATA: path.join(home, "roaming"),
    TMPDIR: path.join(temp, "tmp"),
    TMP: path.join(temp, "tmp"),
    TEMP: path.join(temp, "tmp"),
    PATH: pathParts.join(path.delimiter),
    LANG: "C.UTF-8",
    POWERSHELL_TELEMETRY_OPTOUT: "1",
    DOTNET_CLI_TELEMETRY_OPTOUT: "1",
    NO_COLOR: "1",
  };
  if (process.platform === "win32") {
    env.SystemRoot = process.env.SystemRoot;
    env.ComSpec = process.env.ComSpec;
    env.PATHEXT = process.env.PATHEXT;
  }
  const invoke = (exe, argv) =>
    spawnSync(exe, argv, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 120000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  try {
    await fn({ temp, home, cwd, cfg, installed, invoke, env });
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}
// Read the installed manifest, not the development entry point or a bundler.
// The host protocol client can initialize and list/read without opening a studio
// or starting an image generation job; the synthetic profile never needs a token.
async function installedHandshake(installed, env, cwd, operation) {
  const { mcpServers } = JSON.parse(await fs.readFile(path.join(installed, "mcp_config.json"), "utf8"));
  const studio = mcpServers.comfyui || mcpServers.studio;
  const args = studio.args.map((x) => x.replaceAll("${PLUGIN_ROOT}", installed));
  const child = spawn(studio.command, args, {
    cwd,
    env: {
      ...env,
      AGY_COMFYUI_PREFLIGHT: "1",
      ...(mcpServers.comfyui ? { AGY_COMFYUI_NATIVE_HOST: "1" } : {}),
      PLUGIN_ROOT: installed,
      PLUGIN_DATA: path.join(cwd, "data"),
    },
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exit = once(child, "close").catch(() => []),
    lines = createInterface({ input: child.stdout }),
    waiting = new Map();
  let errors = "";
  child.stderr.on("data", (s) => {
    errors = (errors + s.toString()).slice(-400);
  });
  const rejectAll = (why) => {
    for (const done of waiting.values()) done(new Error(why));
    waiting.clear();
  };
  child.on("error", (e) => rejectAll("MCP launch failed: " + e.code));
  lines.on("line", (line) => {
    try {
      const r = JSON.parse(line);
      if (r.id != null) waiting.get(r.id)?.(r.error ? new Error(JSON.stringify(r.error)) : null, r.result);
    } catch {
      rejectAll("Non-JSON protocol output");
    }
  });
  child.once("close", () => rejectAll("MCP closed early: " + errors));
  const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
  async function request(id, method, params = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error("MCP timed out: " + method));
      }, 8000);
      waiting.set(id, (err, res) => {
        clearTimeout(timer);
        waiting.delete(id);
        err ? reject(err) : resolve(res);
      });
      send({ jsonrpc: "2.0", id, method, params });
    });
  }
  try {
    const hello = await request(1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "isolated-installed-runtime", version: "1.0.0" },
    });
    assert.equal(hello.serverInfo.name, "agy-comfyui");
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const { tools } = await request(2, "tools/list");
    for (const t of ["comfyui_connect", "comfyui_watch_job", "comfyui_open_panel", "comfyui_bind_chat"])
      assert.ok(
        tools.some((x) => x.name === t),
        t,
      );
    const { resources } = await request(3, "resources/list"),
      panel = resources.find((r) => r.mimeType === "text/html;profile=mcp-app");
    assert.ok(panel);
    const { contents } = await request(4, "resources/read", { uri: panel.uri });
    assert.match(contents[0].text, /<html/i);
    if (operation) {
      let seq = 5;
      const call = async (name, args) => {
        const r = await request(seq++, "tools/call", {
          name: "comfyui_" + name,
          arguments: args,
          ...(mcpServers.comfyui
            ? { _meta: { "antigravity.google/root_conversation_id": "temporary-upgrade-fixture" } }
            : {}),
        });
        assert.notEqual(r.isError, true, r.content?.[0]?.text);
        return r.structuredContent || JSON.parse(r.content?.find((x) => x.type === "text")?.text || "null");
      };
      assert.equal(hello.serverInfo.version, operation.version);
      if (operation.create) {
        const created = await call("open_session", {}),
          key = created.sessionKey;
        assert.match(key, /^[0-9a-f]{32}$/);
        const graph = JSON.parse(
          await fs.readFile(path.join(installed, "examples", "01-local-smoke.api.json"), "utf8"),
        );
        const { workflow } = await call("import_workflow", {
          sessionKey: key,
          name: "Upgrade retained local template",
          graph,
        });
        assert.ok(workflow?.id);
        let native;
        if (mcpServers.comfyui && operation.nativeUrl) {
          await call("connect", { url: operation.nativeUrl, autoDetect: false });
          const { workflow: w } = await call("import_workflow", {
            name: "Native 0.2.0 retained template",
            workflowJson: graph,
          });
          const { job: j } = await call("run_workflow", {
            workflowId: w.id,
            mode: "async",
            idempotencyKey: "upgrade-native-retained",
          });
          const { job: done } = await call("wait_job", { jobId: j.id, timeoutSec: 10 });
          assert.equal(done.status, "completed");
          const { receipt } = await call("create_receipt", { jobId: j.id });
          assert.match(receipt, /^[0-9a-f]{48}$/);
          native = { workflowId: w.id, jobId: j.id, promptId: done.promptId, receipt };
        }
        return { sessionKey: key, workflowId: workflow.id, native };
      }
      if (mcpServers.comfyui) {
        const pre = await call("list_workflows", {});
        if (operation.studio.native) {
          const n = operation.studio.native;
          assert.ok(
            pre.workflows.some((w) => w.id === n.workflowId && w.name === "Native 0.2.0 retained template"),
          );
          const { job } = await call("get_job", { jobId: n.jobId });
          assert.equal(job.status, "completed");
          assert.equal(job.promptId, n.promptId);
          const { job: one } = await call("read_completion", { receipt: n.receipt });
          assert.equal(one.id, n.jobId);
          const outputs = await call("get_outputs", { jobId: n.jobId, includeImageBlocks: false });
          assert.ok(outputs.assets.some((a) => a.kind === "image" && a.filename === "old-native-0001.png"));
        }

        assert.ok(
          !pre.workflows.some((w) => w.name === "Upgrade retained local template"),
          "No legacy disclosure before explicit link",
        );
        await call("ui_settings_action", {
          action: "link_legacy",
          sessionKey: operation.studio.sessionKey,
          confirm: true,
        });
        const rows = await call("list_workflows", {});
        const visible = rows.workflows.find((x) => x.name === "Upgrade retained local template");
        assert.ok(visible?.id, "Old workflow appears in the singular ordinary GitHub catalog");
        // Compat clients can still look it up by the original ID+known capability.
        const oldRows = await call("list_workflows", { sessionKey: operation.studio.sessionKey });
        assert.ok(oldRows.workflows.some((x) => x.id === operation.studio.workflowId));
      } else {
        const recovered = await call("open_session", { sessionKey: operation.studio.sessionKey });
        assert.equal(recovered.sessionKey, operation.studio.sessionKey);
        const rows = await call("list_workflows", { sessionKey: operation.studio.sessionKey });
        assert.ok(
          rows.workflows.some(
            (x) => x.id === operation.studio.workflowId && x.name === "Upgrade retained local template",
          ),
        );
      }
    }
  } finally {
    lines.close();
    child.stdin.end();
    const guard = setTimeout(() => child.kill("SIGKILL"), 1700);
    try {
      await exit;
    } finally {
      clearTimeout(guard);
    }
  }
}
test("actual official agy + packaged Windows management entrypoints in an isolated profile", async (t) =>
  withProfile(async ({ temp, cwd, cfg, installed, invoke, env }) => {
    if (invoke(cli, ["--version"]).status !== 0) {
      t.skip("official agy not provided");
      return;
    }
    try {
      await fs.access(path.join(root, "dist", "mcp-server.mjs"));
    } catch {
      t.skip("build the project before running release lifecycle tests");
      return;
    }
    const usePs =
      invoke(ps, ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"])
        .status === 0;
    const manage = (action, ...args) =>
      usePs
        ? invoke(ps, [
            "-NoProfile",
            "-NonInteractive",
            "-File",
            path.join(root, action === "install" ? "Install.ps1" : "Uninstall.ps1"),
            ...args,
          ])
        : invoke(process.execPath, [
            path.join(root, "scripts/windows/manage.mjs"),
            action,
            ...args.map((x) => ({ "-CheckOnly": "--check-only", "-WithSidecar": "--with-sidecar" })[x]),
          ]);
    const ok = (r) => assert.equal(r.status, 0, trim(r)),
      no = (r) => assert.notEqual(r.status, 0, trim(r));
    const inventory = () => JSON.parse(invoke(cli, ["plugin", "list", "--json"]).stdout);
    const configSentinel = '{"sidecars":{"another-worker":{"enabled":false}}}\n';
    await fs.writeFile(path.join(cfg, "config.json"), configSentinel);
    const unrelated = path.join(temp, "other");
    await fs.mkdir(unrelated);
    await fs.writeFile(
      path.join(unrelated, "plugin.json"),
      '{"name":"lifecycle-sentinel","version":"1.0.0","description":"test"}',
    );
    ok(invoke(cli, ["plugin", "install", unrelated]));
    const sentinelPath = path.join(cfg, "plugins", "lifecycle-sentinel", "plugin.json"),
      sentinel = await fs.readFile(sentinelPath, "utf8");
    // Untracked folder (not discovered by host) must survive the default agy overwrite behavior.
    await fs.mkdir(installed);
    await fs.writeFile(path.join(installed, "other.txt"), "keep");
    no(manage("install"));
    assert.equal(await fs.readFile(path.join(installed, "other.txt"), "utf8"), "keep");
    await fs.rm(installed, { recursive: true });
    ok(manage("install", "-CheckOnly"));
    assert.equal(inventory().length, 1);
    ok(manage("install"));
    assert.ok(inventory().some((x) => x.name === "agy-comfyui"));
    await assert.rejects(fs.access(path.join(installed, "sidecars", "comfyui-watcher", "sidecar.json")));
    await installedHandshake(installed, env, cwd);
    ok(manage("uninstall", "-CheckOnly"));
    no(manage("install"));
    const ownershipSentinel = path.join(installed, "__proto__");
    await fs.writeFile(ownershipSentinel, "manual notes");
    no(manage("uninstall"));
    assert.equal(await fs.readFile(ownershipSentinel, "utf8"), "manual notes");
    await fs.unlink(ownershipSentinel);
    ok(manage("uninstall"));
    ok(manage("install", "-WithSidecar"));
    await fs.access(path.join(installed, "sidecars", "comfyui-watcher", "sidecar.json"));
    assert.equal(await fs.readFile(path.join(cfg, "config.json"), "utf8"), configSentinel);
    ok(manage("uninstall"));
    assert.equal(inventory().length, 1);
    assert.equal(await fs.readFile(sentinelPath, "utf8"), sentinel);
    assert.equal(await fs.readFile(path.join(cfg, "config.json"), "utf8"), configSentinel);
    t.diagnostic(
      "Test driver: " +
        (usePs ? "PowerShell entrypoints" : "Node lifecycle core") +
        "; installed stdio handshake, registered tools and bundled UI resource; host CLI " +
        invoke(cli, ["--version"]).stdout.trim() +
        "; no real account/App/Desktop",
    );
  }));

const legacyHashes = {
  "0.2.0": "b8ec6af7e700bb7a961befd8f196d3c89dca1b2636da32b1c8b996dfbde198d9",
  "0.1.0": "1f8f4c3f4331dd236061ab621c8852f5e8e7e5def8a4709d05a1be28ac8d088b",
  "0.1.1": "5aa1ae8b0d0e36b035dd01ee08f8a4395d98f462d25d6b78d802a3d20ce50c91",
};
const sha = (b) => createHash("sha256").update(b).digest("hex");
for (const legacyVersion of ["0.1.0", "0.1.1", "0.2.0"]) {
  const envOld =
    process.env[
      legacyVersion === "0.1.0"
        ? "AGY_TEST_PREVIOUS_ZIP"
        : legacyVersion === "0.1.1"
          ? "AGY_TEST_PREVIOUS_011_ZIP"
          : "AGY_TEST_PREVIOUS_020_ZIP"
    ];
  const legacySha = legacyHashes[legacyVersion];
  test(
    "actual " +
      legacyVersion +
      " install ZIP → integrated release → controlled rollback, preserving local studio",
    {
      skip: envOld
        ? false
        : "set " +
          (legacyVersion === "0.1.0"
            ? "AGY_TEST_PREVIOUS_ZIP"
            : legacyVersion === "0.1.1"
              ? "AGY_TEST_PREVIOUS_011_ZIP"
              : "AGY_TEST_PREVIOUS_020_ZIP") +
          " to the published " +
          legacyVersion +
          " install ZIP; optionally AGY_TEST_RELEASE_ZIP to the exact new install ZIP",
      timeout: 360000,
    },
    async (t) =>
      withProfile(async ({ temp, cwd, cfg, installed, invoke, env }) => {
        // Never inherit a real home, real ComfyUI endpoint or host configuration.
        env.AGY_COMFY_HOME = path.join(temp, "保留工作室 data");
        await fs.mkdir(env.AGY_COMFY_HOME);
        const appFile = path.join(env.AGY_COMFY_HOME, "user-owned-sentinel.txt");
        await fs.writeFile(appFile, "DO NOT REMOVE");
        const check = (r) => assert.equal(r.status, 0, trim(r)),
          deny = (r, re) => {
            assert.notEqual(r.status, 0);
            if (re) assert.match(trim(r), re);
          };
        check(invoke(cli, ["--version"]));
        const psVer = invoke(ps, [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$PSVersionTable.PSVersion.ToString()",
        ]);
        check(psVer);
        const config = path.join(cfg, "config.json"),
          sentinel =
            '{"sidecars":{"agy-comfyui/studio":{"enabled":true},"other-plugin/worker":{"enabled":false}}}\n';
        await fs.writeFile(config, sentinel);
        const other = path.join(temp, "other plugin");
        await fs.mkdir(other);
        await fs.writeFile(
          path.join(other, "plugin.json"),
          '{"name":"upgrade-bystander","version":"1.0.0","description":"fixture"}',
        );
        check(invoke(cli, ["plugin", "install", other]));
        const bystander = path.join(cfg, "plugins", "upgrade-bystander", "plugin.json"),
          beforeBystander = await fs.readFile(bystander);
        const old = path.resolve(envOld);
        assert.equal(
          sha(await fs.readFile(old)),
          legacySha,
          "Not the verified published 0.1.0 install ZIP",
        );
        const currentMeta = JSON.parse(await fs.readFile(path.join(root, "plugin.json"), "utf8"));
        assert.notEqual(currentMeta.version, "0.1.0", "Build the NEW release before testing upgrade");
        let newer = process.env.AGY_TEST_RELEASE_ZIP
          ? path.resolve(process.env.AGY_TEST_RELEASE_ZIP)
          : null;
        if (!newer) {
          const dest = path.join(temp, "new output");
          check(invoke(process.execPath, [path.join(root, "scripts", "package.mjs"), "--out", dest]));
          newer = path.join(dest, "agy-comfyui-" + currentMeta.version + ".zip");
        }
        const newSha = sha(await fs.readFile(newer));
        if (process.env.AGY_TEST_RELEASE_SHA256) assert.equal(newSha, process.env.AGY_TEST_RELEASE_SHA256);
        const oldDir = path.join(temp, "老版本 " + legacyVersion),
          newDir = path.join(temp, "新版 " + currentMeta.version);
        const unpacker = path.join(cwd, "unpack.ps1");
        await fs.writeFile(
          unpacker,
          "#requires -Version 5.1\nparam([string]$Archive,[string]$Destination)\n$ErrorActionPreference = 'Stop'\nExpand-Archive -LiteralPath $Archive -DestinationPath $Destination\n",
          "ascii",
        );
        for (const [zip, dir] of [
          [old, oldDir],
          [newer, newDir],
        ])
          check(invoke(ps, ["-NoProfile", "-NonInteractive", "-File", unpacker, zip, dir]));
        assert.equal(
          JSON.parse(await fs.readFile(path.join(newDir, "plugin.json"), "utf8")).version,
          currentMeta.version,
        );
        const wrapper = (dir, action, ...args) =>
          invoke(ps, ["-NoProfile", "-NonInteractive", "-File", path.join(dir, action + ".ps1"), ...args]);
        const inspect = () => {
          const result = wrapper(newDir, "Install", "-InspectInstalled");
          check(result);
          return JSON.parse(result.stdout);
        };
        const unchanged = async () => {
          assert.equal(await fs.readFile(config, "utf8"), sentinel);
          assert.deepEqual(await fs.readFile(bystander), beforeBystander);
          assert.equal(await fs.readFile(appFile, "utf8"), "DO NOT REMOVE");
        };
        const version = async () =>
          JSON.parse(await fs.readFile(path.join(installed, "plugin.json"), "utf8")).version;
        assert.equal(inspect().installed, false);
        // Old sidecar registration is explicitly enabled for this fixture. No real App is launched.
        check(wrapper(oldDir, "Install", "-WithSidecar"));
        assert.equal(await version(), legacyVersion);
        const oldState = inspect();
        // The new manager inspects old receipt formats; component recognition
        // of those original releases need not meet today's integration contract.
        assert.ok(["recognized", "unconfirmed"].includes(oldState.hostRegistration));
        assert.deepEqual(oldState, {
          hostRegistration: oldState.hostRegistration,
          pluginEnabled: true,
          canRequireEnabledForUninstall: true,
          installed: true,
          version: legacyVersion,
          sidecarDefinition: true,
          integrity: "verified",
          hostEnabled: "not-read",
        });
        const oldComfy =
          legacyVersion === "0.2.0"
            ? await mock({
                objectInfo: smokeInfo,
                onSubmit(s, id) {
                  s.media.set("old-native-0001.png", smokePNG(128, 96));
                  setTimeout(
                    () =>
                      s.finish(id, {
                        outputs: {
                          2: {
                            images: [
                              { filename: "old-native-0001.png", subfolder: "agy-studio", type: "output" },
                            ],
                          },
                        },
                      }),
                    50,
                  );
                },
              })
            : undefined;
        let studio;
        try {
          studio = await installedHandshake(installed, env, cwd, {
            version: legacyVersion,
            create: true,
            nativeUrl: oldComfy?.base,
          });
        } finally {
          await oldComfy?.stop();
        }
        // Independently validate the replacement while a verified, working old install is still in place.
        check(wrapper(newDir, "Install", "-ValidateBundle", "-WithSidecar"));
        check(wrapper(newDir, "Install", "-ValidateBundle"));
        assert.equal(await version(), legacyVersion);
        deny(wrapper(newDir, "Install"), /Existing plugin/);
        deny(wrapper(newDir, "Uninstall"), /matching original/);
        const edit = path.join(newDir, "dist", "ui", "studio.html"),
          original = await fs.readFile(edit);
        await fs.appendFile(edit, "<!-- changed sample -->");
        deny(wrapper(newDir, "Install", "-ValidateBundle"), /Release checksum mismatch/);
        await fs.writeFile(edit, original);
        const unknown = path.join(newDir, "assets", "local-user-note.txt");
        await fs.writeFile(unknown, "not from release");
        deny(wrapper(newDir, "Install", "-ValidateBundle"), /Release checksum mismatch/);
        await fs.unlink(unknown);
        // A perfectly consistent checksum list can describe the wrong built binary.
        // This simulates stale dist/ from a legitimate previous build, not a tampered old ZIP.
        const newServer = path.join(newDir, "dist", "mcp-server.mjs");
        const correctBinary = await fs.readFile(newServer);
        const oldBinary = await fs.readFile(
          path.join(oldDir, "dist", legacyVersion === "0.2.0" ? "mcp-server.mjs" : "server.mjs"),
        );
        const sumsPath = path.join(newDir, "SHA256SUMS.txt");
        const correctSums = await fs.readFile(sumsPath, "utf8");
        await fs.unlink(sumsPath);
        deny(wrapper(newDir, "Install", "-ValidateBundle"), /Missing release SHA256SUMS/);
        await fs.writeFile(sumsPath, correctSums);
        await fs.writeFile(newServer, oldBinary);
        await fs.writeFile(
          sumsPath,
          correctSums.replace(/^[0-9a-f]{64}(  dist\/mcp-server\.mjs)$/m, sha(oldBinary) + "$1"),
        );
        deny(wrapper(newDir, "Install", "-ValidateBundle"), /identity.version does not match/);
        await fs.writeFile(newServer, correctBinary);
        await fs.writeFile(sumsPath, correctSums);
        assert.equal(await version(), legacyVersion);
        await unchanged();
        check(wrapper(oldDir, "Uninstall", "-CheckOnly"));
        check(wrapper(oldDir, "Uninstall"));
        // A consciously chosen STANDARD install does not turn a lingering host preference into a Sidecar.
        check(wrapper(newDir, "Install", "-CheckOnly"));
        check(wrapper(newDir, "Install"));
        assert.equal(await version(), currentMeta.version);
        assert.deepEqual(inspect(), {
          hostRegistration: "recognized",
          pluginEnabled: true,
          canRequireEnabledForUninstall: true,
          installed: true,
          version: currentMeta.version,
          sidecarDefinition: false,
          integrity: "verified",
          hostEnabled: "not-read",
        });
        await assert.rejects(
          fs.access(path.join(installed, "sidecars", "comfyui-watcher", "sidecar.json")),
        );
        deny(wrapper(oldDir, "Uninstall"), /Not a managed|Not a recognized|matching original/);
        assert.equal(await version(), currentMeta.version);
        await unchanged();
        await installedHandshake(installed, env, cwd, { version: currentMeta.version, studio });
        // Launch the smoke script out of the INSTALLED directory, not a checkout or unpacked source.
        const base = await mock({
          objectInfo: smokeInfo,
          onSubmit(s, id, d) {
            const stem = d.prompt["2"].inputs.filename_prefix;
            assert.match(stem, /^agy-studio\/smoke-[0-9a-f-]+$/);
            const file = stem.split("/").at(-1) + "_00001_.png";
            s.media.set(file, smokePNG(128, 96));
            setTimeout(
              () =>
                s.finish(id, {
                  outputs: { 2: { images: [{ type: "output", subfolder: "agy-studio", filename: file }] } },
                }),
              60,
            );
          },
        });
        try {
          const smoke = path.join(installed, "scripts", "windows", "smoke.mjs");
          const run = promisify(execFile),
            opts = { cwd, env, timeout: 25000, windowsHide: true };
          const read = await run(process.execPath, [smoke, "--url", base.base], opts);
          assert.match(read.stdout, /PASS 本机 ComfyUI HTTP \+ WebSocket/);
          assert.equal(base.posts.length, 0);
          const written = await run(process.execPath, [smoke, "--url", base.base, "--generate"], opts);
          assert.match(written.stdout, /PASS 已校验完整 PNG 色卡，尺寸 128×96/);
          assert.equal(base.posts.length, 1);
        } finally {
          await base.stop();
        }
        // An explicit alternate install choice can re-register the definition without writing config.
        check(wrapper(newDir, "Uninstall"));
        check(wrapper(newDir, "Install", "-WithSidecar"));
        assert.equal(inspect().sidecarDefinition, true);
        await unchanged();
        // Roll back with the matching NEW uninstaller, then install the original verified OLD ZIP and original choice.
        check(wrapper(newDir, "Uninstall", "-CheckOnly"));
        check(wrapper(newDir, "Uninstall"));
        check(wrapper(oldDir, "Install", "-WithSidecar"));
        assert.equal(await version(), legacyVersion);
        assert.equal(inspect().sidecarDefinition, true);
        await installedHandshake(installed, env, cwd, { version: legacyVersion, studio });
        await unchanged();
        check(wrapper(oldDir, "Uninstall"));
        assert.equal(inspect().installed, false);
        await unchanged();
        t.diagnostic(
          "Upgrade and rollback: original " +
            legacyVersion +
            " SHA-256 " +
            legacySha +
            " → " +
            currentMeta.version +
            " " +
            newSha +
            " → " +
            legacyVersion +
            "; official " +
            invoke(cli, ["--version"]).stdout.trim() +
            "; PowerShell " +
            psVer.stdout.trim() +
            " on " +
            process.platform +
            "; package-installed MCP/UI/old studio & PNG smoke verified; no real App/GPU/user settings",
        );
      }),
  );
}

test(
  "unmanaged upstream installation is never overwritten or removed by integrated manager",
  {
    skip: !process.env.AGY_TEST_UPSTREAM_DIR
      ? "set AGY_TEST_UPSTREAM_DIR to a clean upstream checkout or exported upstream tree"
      : false,
  },
  async (t) =>
    withProfile(async ({ temp, cfg, installed, invoke }) => {
      const upstream = path.resolve(process.env.AGY_TEST_UPSTREAM_DIR);
      if (invoke(cli, ["--version"]).status !== 0) return t.skip("official CLI unavailable");
      const meta = JSON.parse(await fs.readFile(path.join(upstream, "plugin.json"), "utf8"));
      assert.equal(meta.name, "agy-comfyui");
      assert.equal(meta.version, "0.1.0");
      const base = path.join(temp, "upstream-runtime");
      await fs.mkdir(base);
      for (const key of [
        "plugin.json",
        "mcp_config.json",
        "hooks.json",
        "dist",
        "sidecars",
        "rules",
        "skills",
        "assets",
        "NOTICE",
        "LICENSE",
      ]) {
        await fs.cp(path.join(upstream, key), path.join(base, key), { recursive: true });
      }
      const install = invoke(cli, ["plugin", "install", base]);
      assert.equal(install.status, 0, trim(install));
      const sentinel = path.join(installed, "user-asset.keep");
      await fs.writeFile(sentinel, "do not remove");
      const config = path.join(cfg, "config.json");
      const conf =
        '{"sidecars":{"agy-comfyui/comfyui-watcher":{"enabled":true,"projectId":"existing-project"}}}\n';
      await fs.writeFile(config, conf);
      const before = await fs.readFile(path.join(installed, "dist/mcp-server.mjs"));
      const hasPowerShell = invoke(ps, ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"]).status === 0;
      // The refusal belongs to the shipped manager, so cover it on every OS
      // with the real unmanaged tree. Exercise the PowerShell launchers *as
      // well* when available; never substitute Node and claim Windows coverage.
      for (const [action, script, pattern] of [
        ["install", "Install.ps1", /Existing plugin/],
        ["uninstall", "Uninstall.ps1", /No valid owner receipt/],
      ]) {
        const commands = [[process.execPath, [path.join(root, "scripts/windows/manage.mjs"), action]]];
        if (hasPowerShell) commands.push([ps, ["-NoProfile", "-NonInteractive", "-File", path.join(root, script)]]);
        for (const [program, argv] of commands) {
          const result = invoke(program, argv);
          assert.notEqual(result.status, 0);
          assert.match(trim(result), pattern);
          assert.deepEqual(await fs.readFile(path.join(installed, "dist/mcp-server.mjs")), before);
          assert.equal(await fs.readFile(sentinel, "utf8"), "do not remove");
          assert.equal(await fs.readFile(config, "utf8"), conf);
        }
      }
      t.diagnostic(hasPowerShell ? "unmanaged upstream: manager and PowerShell launchers" : "unmanaged upstream: manager only; no PowerShell launcher available");
    }),
);
