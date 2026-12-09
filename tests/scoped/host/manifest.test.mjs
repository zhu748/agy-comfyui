import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const load = async (f) => JSON.parse(await fs.readFile(path.join(root, f), "utf8"));
test("one combined MCP/Sidecar, correct executable resolution and zero reserved env overrides", async () => {
  const m = await load("plugin.json"),
    servers = (await load("mcp_config.json")).mcpServers;
  assert.equal(m.name, "agy-comfyui");
  assert.deepEqual(Object.keys(servers), ["comfyui"]);
  assert.equal(servers.comfyui.command, "node");
  assert.deepEqual(servers.comfyui.args, ["${PLUGIN_ROOT}/dist/mcp-server.mjs"]);
  for (const k of ["PLUGIN_ROOT", "PLUGIN_DATA"]) assert.equal(servers.comfyui.env?.[k], undefined);
  assert.deepEqual(await fs.readdir(path.join(root, "sidecars")), ["comfyui-watcher"]);
  const sc = await load("sidecars/comfyui-watcher/sidecar.json");
  assert.equal(sc.command, "node");
  assert.equal(sc.restart_policy, "on-failure");
  assert.deepEqual(sc.args, ["../../dist/sidecar.mjs"]);
  assert.equal(sc.agent_permissions, undefined);
  assert.equal(
    path.resolve(root, "sidecars/comfyui-watcher", sc.args[0]),
    path.join(root, "dist/sidecar.mjs"),
  );
});
test("eager chat binding uses exact integrated MCP tool; upstream Session/PreToolUse hooks remain reachable", async () => {
  const h = (await load("hooks.json"))["comfyui-events"],
    server = (await load("mcp_config.json")).mcpServers.comfyui;
  assert.equal(server.tools.comfyui_bind_chat.eager, true);
  const spec = h.PostToolUse[0],
    rx = new RegExp(spec.matcher),
    name = "mcp_agy-comfyui_comfyui_comfyui_bind_chat";
  assert.ok(rx.test(name));
  for (const other of [
    "call_mcp_tool",
    "mcp_agy-comfyui_studio_comfyui_bind_chat",
    "x" + name,
    name + "_debug",
  ])
    assert.ok(!rx.test(other));
  assert.deepEqual(spec.hooks, [{ type: "command", command: "node ./dist/scoped/hook.mjs", timeout: 5 }]);
  for (const event of ["SessionStart", "PreInvocation"])
    assert.equal(h[event][0].command, "node ./dist/hook.mjs");
  assert.equal(h.PreToolUse[0].hooks[0].command, "node ./dist/hook.mjs");
});
