import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { ComfyClient } from "../.test-dist/comfyui/client.js";
import { assertAllowedComfyUrl, probeComfyEndpoint, selectBestComfyEndpoint } from "../.test-dist/comfyui/discovery.js";
import { ComfyWsMonitor } from "../.test-dist/comfyui/ws-monitor.js";
import { ManagedBatches } from "../.test-dist/jobs/managed-batches.js";
import { PluginStore } from "../.test-dist/store/store.js";

process.env.AGY_COMFYUI_NO_POINTER = "1";
const target = "http://127.0.0.1:8188";
const batchId = "batch_" + "b".repeat(32);
const jobId = "job_" + "a".repeat(32);

test("WebSocket connects through the official API alias when the direct route is absent", async t => {
  const upgrades = [];
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const route = new URL(req.url, "http://127.0.0.1");
    upgrades.push(route.pathname);
    if (route.pathname === "/api/ws") wss.handleUpgrade(req, socket, head, () => {});
    else socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const ws = new ComfyWsMonitor({ httpUrl: "http://127.0.0.1:" + server.address().port });
  t.after(async () => {
    ws.stop();
    for (const peer of wss.clients) peer.terminate();
    await new Promise(resolve => wss.close(resolve));
    await new Promise(resolve => server.close(resolve));
  });
  await ws.ready(2000);
  assert.deepEqual(upgrades, ["/ws", "/api/ws"]);
  assert.equal(new URL(ws.getStatus().url).pathname, "/api/ws");
});

async function until(predicate) {
  for (let n = 0; n < 150; n++) {
    if (predicate()) return;
    await delay(20);
  }
  assert.fail("Expected state not observed within 3s");
}

function batchFixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-admission-test-"));
  const folder = path.join(home, "managed-batches");
  const store = new PluginStore(home);
  const ws = new EventEmitter();
  const jobs = new EventEmitter();
  ws.getStatus = () => ({ connected: true });
  const batches = new ManagedBatches(store, jobs, { getBaseUrl: () => target }, ws);
  t.after(() => { batches.stop(); fs.rmSync(home, { recursive: true, force: true }); });
  const save = (plan,status="completed") => {
    const j = {
      id: plan.reservedJobId, promptId: "completed-id", clientId: "local",
      comfyUrl: target, studioScope: plan.studioScope,
      createdAt: new Date().toISOString(), status, mode: "async",
      workflowName: "managed", outputs: [], progress: { label: "done", percent: 100, isDeterminate: true },
    };
    store.saveJob(j);
    return j;
  };
  const create = (jobIds=[jobId]) => batches.create({
    id: batchId, scope: "batch-scope", title: "Audit", endpoint: target,
    plans: jobIds.map(reservedJobId=>({reservedJobId,studioScope:"batch-scope",endpoint:target})),
  });
  return { store, jobs, create, save, batches, folder };
}

test("a malformed persisted batch does not block a different queued batch", async (t) => {
  const f = batchFixture(t);
  fs.mkdirSync(f.folder);
  fs.writeFileSync(path.join(f.folder, "batch_" + "0".repeat(32) + ".json"), "{ invalid-json");
  f.jobs.submitWorkflow = async plan => { plan.beforeDispatch(); return f.save(plan); };
  await f.create();
  await until(() => f.store.getJob(jobId)?.status === "completed");
  assert.equal(f.batches.list("batch-scope").length, 1);
});

test("a terminal commit from a peer store wakes the next batch entry before the periodic scan", async t => {
  const f = batchFixture(t);
  const second = "job_" + "c".repeat(32);
  const submitted = [];
  f.jobs.submitWorkflow = async plan => {
    plan.beforeDispatch();
    submitted.push(plan.reservedJobId);
    return f.save(plan,plan.reservedJobId===jobId?"running":"completed");
  };
  await f.create([jobId,second]);
  await until(()=>f.store.getJob(jobId)?.status==="running");
  assert.deepEqual(submitted,[jobId]);
  const peer = new PluginStore(f.store.paths.dataDir);
  peer.saveJob({...peer.getJob(jobId),status:"completed"});
  await until(()=>f.store.getJob(second)?.status==="completed");
  assert.deepEqual(submitted,[jobId,second]);
});

for (const action of ["pause", "cancel"]) {
  test(`managed ${action} during preflight preserves the no-dispatch guarantee`, async (t) => {
    const f = batchFixture(t);
    let release, admitted = 0;
    f.jobs.submitWorkflow = async plan => {
      if (!release) await new Promise(resolve => { release = resolve; });
      plan.beforeDispatch();
      admitted++;
      return f.save(plan);
    };
    await f.create();
    await until(() => release);
    if (action === "pause") await f.batches.pause("batch-scope", batchId, true);
    else {
      const canceled = await f.batches.cancel("batch-scope", batchId);
      // The initial cancel could not prove the claim had not reached dispatch.
      assert.deepEqual(canceled.results, [{ jobId, status: "unconfirmed" }]);
    }
    release();
    await until(() => f.batches.details("batch-scope", batchId).entries[0].status ===
      (action === "pause" ? "staged" : "skipped"));
    assert.equal(admitted, 0);
    assert.equal(f.store.getJob(jobId), undefined);
    if (action === "pause") {
      await f.batches.pause("batch-scope", batchId, false);
      await until(() => f.store.getJob(jobId)?.status === "completed");
      assert.equal(admitted, 1);
    }
  });
}

async function httpFixture(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

test("endpoint discovery does not follow redirects and still validates the prefixed API", async (t) => {
  let redirected = 0;
  const { url } = await httpFixture(t, (req, res) => {
    if (req.url === "/system_stats") {
      res.writeHead(302, { Location: "/frontend" });
    } else if (req.url === "/api/system_stats") {
      res.end(JSON.stringify({ system: {}, devices: [] }));
      return;
    } else if (req.url === "/frontend") {
      redirected++;
    } else {
      res.statusCode = 404;
    }
    res.end();
  });
  assert.equal((await probeComfyEndpoint(url)).reachable, true);
  assert.equal(redirected, 0);
  assert.throws(() => assertAllowedComfyUrl("ftp://127.0.0.1:8188", true), /protocol/);
  assert.throws(() => assertAllowedComfyUrl("http://name:secret@127.0.0.1:8188"), /credentials/);
  const old = process.env.COMFYUI_URL;
  t.after(() => { if (old === undefined) delete process.env.COMFYUI_URL; else process.env.COMFYUI_URL = old; });
  process.env.COMFYUI_URL = url;
  const discovered = await selectBestComfyEndpoint({ preferredUrl: "http://[", lockDirs: [], timeoutMs: 1000 });
  assert.equal(discovered.selected?.url, url);
});

test("history query applies the requested list limit but never broadens an exact ID lookup", async (t) => {
  const observed = [];
  const { url } = await httpFixture(t, (req, res) => {
    observed.push(req.url);
    res.end("{}");
  });
  const client = new ComfyClient(url);
  await client.getHistory(undefined, 20);
  await client.getHistory("own-job");
  assert.deepEqual(observed, ["/history?max_items=20", "/history/own-job"]);
});

test("WebSocket handshake timeout reconnects after a stalled TCP upgrade", async (t) => {
  const { server, url } = await httpFixture(t);
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set();
  t.after(() => { for (const s of sockets) s.destroy(); wss.close(); });
  let attempts = 0;
  server.on("upgrade", (req, socket, head) => {
    sockets.add(socket);
    if (++attempts === 1) return;
    wss.handleUpgrade(req, socket, head, peer => wss.emit("connection", peer));
  });
  // The first socket never upgrades. Give the second (healthy) loopback
  // upgrade enough scheduler time under the parallel browser/CPU suite.
  const ws = new ComfyWsMonitor({ httpUrl: url, handshakeTimeoutMs: 300, maxReconnectDelayMs: 15 });
  t.after(() => ws.stop());
  await ws.ready(2000);
  assert.equal(attempts, 2);
  const [peer] = wss.clients;
  let progressCalls = 0;
  ws.on("progress", () => { progressCalls += 1; });
  peer.send(JSON.stringify({ type: "progress", data: { prompt_id: "own-job", value: "bad", max: 3 } }));
  const progress = once(ws, "progress");
  peer.send(JSON.stringify({ type: "progress", data: { prompt_id: "own-job", value: 2, max: 3 } }));
  assert.equal((await progress)[0].value, 2);
  assert.equal(progressCalls, 1);
});

test("a delayed queue snapshot does not override newer running WebSocket identity", async (t) => {
  const { server, url } = await httpFixture(t);
  const wss = new WebSocketServer({ server });
  const ws = new ComfyWsMonitor({ httpUrl: url });
  t.after(() => { ws.stop(); for (const peer of wss.clients) peer.terminate(); wss.close(); });
  await ws.ready(2000);
  const [peer] = wss.clients;
  let respond;
  const refresh = ws.refreshRunningIds(() => new Promise(resolve => { respond = resolve; }));
  const started = once(ws, "execution_start");
  peer.send(JSON.stringify({ type: "execution_start", data: { prompt_id: "newer-job" } }));
  await started;
  respond(["stale-job"]);
  await refresh;
  const progress = once(ws, "progress");
  peer.send(JSON.stringify({ type: "progress", data: { value: 1, max: 2 } }));
  assert.equal((await progress)[0].promptId, "newer-job");
});
