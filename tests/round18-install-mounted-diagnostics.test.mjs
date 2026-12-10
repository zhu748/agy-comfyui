import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { WebSocketServer } from "ws";
import { prepare } from "../scripts/windows/host-proof.mjs";
import { verifyRuntime } from "../scripts/windows/verify-runtime.mjs";
import { smokeInfo } from "./scoped/host/smoke-fixtures.mjs";

const root = path.resolve(import.meta.dirname, "..");
const launch = promisify(execFile);
const smoke = path.join(root, "scripts/windows/smoke.mjs");

test("the release smoke diagnostic can verify a device exposed only below /api without writing", async t => {
  const calls = [];
  const stats = { system: { os: "fixture" }, devices: [] };
  const replies = new Map([
    ["/api/system_stats", stats],
    ["/api/queue", { queue_running: [], queue_pending: [] }],
    ["/api/object_info", smokeInfo],
    ["/api/models", ["checkpoints"]],
    ["/api/models/checkpoints", ["fixture.safetensors"]],
  ]);
  const srv = createServer((req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    calls.push([req.method, pathname]);
    const response = replies.get(pathname);
    res.writeHead(response && req.method === "GET" ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(response ?? {}));
  });
  const ws = new WebSocketServer({ server: srv, path: "/api/ws" });
  ws.on("connection", socket => {
    calls.push(["WS", "/api/ws"]);
    socket.send(JSON.stringify({ type: "status", data: { status: { exec_info: { queue_remaining: 0 } } } }));
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(async () => {
    for (const client of ws.clients) client.terminate();
    await new Promise(resolve => ws.close(resolve));
    await new Promise(resolve => { srv.close(resolve); srv.closeAllConnections(); });
  });
  const origin = "http://127.0.0.1:" + srv.address().port;
  const { stdout } = await launch(process.execPath, [smoke, "--url", origin + "/api/"], { timeout: 18000 });
  assert.match(stdout, /HTTP \+ WebSocket 已连接：.*\/api\r?\n/);
  assert.match(stdout, /只读模式/);
  assert.ok(calls.some(([method, url]) => method === "GET" && url === "/api/system_stats"));
  assert.ok(calls.some(([method, url]) => method === "WS" && url === "/api/ws"));
  assert.ok(calls.every(([method]) => method === "GET" || method === "WS"));
});

test("both diagnostic entrypoints use the same restricted local URL syntax", async () => {
  const nonce = "d".repeat(32);
  const p = prepare("http://localhost:8188/api/", nonce);
  assert.match(p, /expectedComfyUrl/);
  assert.match(p, /liveValidated:true/);
  assert.equal(prepare("HTTP://LOCALHOST:08188/api", nonce), p);
  for (const value of ["http://127.0.0.1:8188/queue", "http://127.0.0.1:0/api",
    "http://somebody@localhost:8188/api", "https://127.0.0.1:8188/api", "http://127.0.0.1/api?token=not-a-token",
    "http://127.0.0.1/API", "http://127.0.0.1/api\n"]) {
    assert.throws(() => prepare(value, nonce), /需要本机回环/);
    await assert.rejects(launch(process.execPath, [smoke, "--url", value], { timeout: 5000 }),
      e => e.code === 1 && /需要本机回环/.test(e.stderr) && !e.stdout.includes("MCP 握手"));
  }
});

test("runtime preflight stops before launching if the staged manifest loses its native data binding", async t => {
  const stage = await mkdtemp(path.join(tmpdir(), "agy-round18-preflight-"));
  t.after(() => rm(stage, { recursive: true, force: true }));
  const stageCfg = path.join(stage, "mcp_config.json");
  const original = JSON.parse(await readFile(path.join(root, "mcp_config.json"), "utf8"));
  await mkdir(path.join(stage, "dist"));
  // In the bad-manifest paths, no child process should execute this fixture.
  await writeFile(path.join(stage, "dist/mcp-server.mjs"),
    "import { writeFile } from 'node:fs/promises'; await writeFile(new URL('./started', import.meta.url), 'started');");
  for (const value of [undefined, "${PLUGIN_ROOT}/data", ""]) {
    const config = structuredClone(original);
    config.mcpServers.comfyui.env.AGY_COMFYUI_PLUGIN_DATA = value;
    await writeFile(stageCfg, JSON.stringify(config));
    await assert.rejects(verifyRuntime(stage, "0.0.1"), /AGY_COMFYUI_PLUGIN_DATA.*PLUGIN_DATA/);
    assert.deepEqual(await readdir(path.join(stage, "dist")), ["mcp-server.mjs"]);
  }
});
