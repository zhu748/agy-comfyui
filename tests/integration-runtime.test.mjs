import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PluginStore } from "../.test-dist/store/store.js";
import { ComfyClient } from "../.test-dist/comfyui/client.js";
import { ComfyWsMonitor } from "../.test-dist/comfyui/ws-monitor.js";
import { JobManager } from "../.test-dist/jobs/job-manager.js";
import { probeComfyEndpoint } from "../.test-dist/comfyui/discovery.js";
import { assertPathAuthorized } from "../.test-dist/config/paths.js";
import { startMockComfyServer, TINY_PNG } from "./mock-comfyui.mjs";
process.env.AGY_COMFYUI_NO_POINTER = "1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const graph = {
  1: { class_type: "LoadImage", inputs: { image: "example.png" } },
  2: {
    class_type: "SaveImage",
    inputs: { images: ["1", 0], filename_prefix: "local" },
  },
};
function temp(t) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "agy-classic-integration-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function job(id, status = "queued", extra = {}) {
  return {
    id,
    promptId: id,
    clientId: "local",
    workflowName: id,
    mode: "async",
    status,
    progress: { label: "", percent: null, isDeterminate: false },
    outputs: [],
    createdAt: new Date().toISOString(),
    ...extra,
  };
}
async function mockRuntime(t, opts = {}) {
  const root = temp(t),
    mock = await startMockComfyServer({
      stepCount: 3,
      stepDelayMs: 8,
      ...opts,
    });
  const store = new PluginStore(root),
    client = new ComfyClient(mock.url),
    ws = new ComfyWsMonitor({ httpUrl: mock.url });
  t.after(async () => {
    ws.stop();
    await mock.close();
  });
  return {
    root,
    mock,
    store,
    client,
    ws,
    jm: new JobManager(store, client, ws),
  };
}
test("v1 store retains both MCP and watcher writes across concurrent independent processes; terminal/notice is monotonic", async (t) => {
  const base = temp(t),
    left = new PluginStore(base),
    right = new PluginStore(base);
  const url = new URL("../.test-dist/store/store.js", import.meta.url);
  const script = `import {PluginStore} from ${JSON.stringify(url.href)};const st=new PluginStore(process.argv[1]);for(let i=0;i<16;i++)st.saveJob({id:process.argv[2]+i,promptId:process.argv[2]+i,clientId:'c',workflowName:'w',mode:'async',status:'queued',progress:{label:'queue'},outputs:[],createdAt:'2026-12-01Z'});`;
  const writes = ["a", "b"].map(
    (key) =>
      new Promise((ok, no) => {
        const p = spawn(
          process.execPath,
          ["--input-type=module", "-e", script, base, key],
          { stdio: ["ignore", "ignore", "pipe"] },
        );
        let err = "";
        p.stderr.on("data", (b) => (err += b));
        p.once("error", no);
        p.once("exit", (c) => (c === 0 ? ok() : no(Error(err))));
      }),
  );
  await Promise.all(writes);
  left.saveJob(job("from-mcp", "completed"));
  right.updateSettings({ language: "en" });
  right.saveJob(job("from-mcp")); // stale queued result cannot overwrite completed
  assert.equal(left.claimAgentNotice("from-mcp"), true);
  assert.equal(right.claimAgentNotice("from-mcp"), false);
  right.enqueueWakeup({
    jobId: "from-mcp",
    promptId: "p",
    workflowName: "w",
    status: "completed",
    createdAt: "now",
  });
  const fresh = new PluginStore(base);
  assert.equal(fresh.listJobs().length, 33);
  assert.equal(fresh.getJob("from-mcp").status, "completed");
  assert.equal(fresh.listPendingWakeups().length, 0);
  assert.equal(fresh.getSettings().language, "en");
});
test("corrupt or unknown historical shared store is preserved byte-for-byte", (t) => {
  const root = temp(t),
    file = path.join(root, "store.json");
  for (const bytes of ['{"version":99}', "{partial"]) {
    fs.writeFileSync(file, bytes);
    assert.throws(() => new PluginStore(root), /not modified/);
    assert.equal(fs.readFileSync(file, "utf8"), bytes);
  }
});
test("private Studio records are not shared media, even with an allowed ancestor; distinct roots mandatory", (t) => {
  const root = temp(t),
    shared = path.join(root, "shared"),
    priv = path.join(root, "private");
  const old = process.env.AGY_COMFY_HOME;
  process.env.AGY_COMFY_HOME = priv;
  t.after(() => {
    if (old === undefined) delete process.env.AGY_COMFY_HOME;
    else process.env.AGY_COMFY_HOME = old;
  });
  fs.mkdirSync(priv);
  fs.mkdirSync(shared);
  assert.throws(() => new PluginStore(root), /overlap/);
  assert.throws(() => new PluginStore(priv), /overlap/);
  assert.throws(
    () => assertPathAuthorized(path.join(priv, "new", "sub", "result"), [root]),
    /SecurityError/,
  );
  assert.equal(
    assertPathAuthorized(path.join(shared, "fresh.png"), [shared]),
    path.join(fs.realpathSync(shared), "fresh.png"),
  );
});
test("generic successful HTTP pages are not a detected Comfy API; discovery and media do not follow redirects", async (t) => {
  let hits = 0;
  const server = createServer((q, r) => {
    if (q.url === "/target") hits++;
    if (q.url.startsWith("/view")) r.writeHead(302, { Location: "/target" });
    else r.writeHead(200, { "Content-Type": "text/html" });
    r.end("local app");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = "http://127.0.0.1:" + server.address().port;
  assert.equal((await probeComfyEndpoint(url)).reachable, false);
  await assert.rejects(
    new ComfyClient(url).viewMedia({
      filename: "a.png",
      subfolder: "",
      type: "output",
    }),
  );
  assert.equal(hits, 0);
});
test("including actual local WS: completion survives delayed history and POST response; missing receipt never resubmits", async (t) => {
  const { store, client, jm } = await mockRuntime(t);
  const queue = client.queuePrompt.bind(client),
    history = client.getHistory.bind(client);
  let hidden = 3,
    posted = 0;
  client.getHistory = async (...args) => {
    const rows = await history(...args);
    return Object.keys(rows).length && hidden-- > 0 ? {} : rows;
  };
  client.queuePrompt = async (...args) => {
    posted++;
    await queue(...args);
    await sleep(100);
    throw Error("response transport lost");
  };
  const submitted = await jm.submitWorkflow({
    prompt: graph,
    workflowName: "lost reply",
    mode: "async",
  });
  const done = await jm.waitForJob(submitted.id, { timeoutMs: 3500 });
  assert.equal(posted, 1);
  assert.equal(done.status, "completed");
  assert.equal(done.outputs.length, 1);
  assert.ok(fs.existsSync(done.outputs[0].localPath));
  assert.equal(store.listAssets().length, 1);
  assert.equal(store.listPendingWakeups().length, 1);
});
test("cancel missing from queue reconciles authoritative history; cannot retry/cancel a job on a different endpoint", async (t) => {
  const { mock, store, client, jm } = await mockRuntime(t, {
    autoComplete: false,
  });
  const submit = await jm.submitWorkflow({
    prompt: graph,
    workflowName: "safe cancellation",
    mode: "async",
  });
  assert.ok(submit.comfyUrl);
  await assert.rejects(jm.retryJob(submit.id), /non-terminal/);
  client.setEndpoint("http://127.0.0.1:1");
  await assert.rejects(jm.cancelJob(submit.id), /original/);
  client.setEndpoint(mock.url);
  mock.completePromptInHistoryOnly(submit.promptId, "recovered.png");
  const done = await jm.cancelJob(submit.id);
  assert.equal(done.status, "completed");
  assert.equal(store.getJob(submit.id).outputs[0].filename, "recovered.png");
});
test("unlabelled legacy previews are dropped across concurrent or reset contexts", () => {
  const w = new ComfyWsMonitor(),
    seen = [];
  w.on("preview", (e) => seen.push(e.promptId));
  const start = (id) =>
    w.handleTextMessage(
      JSON.stringify({ type: "execution_start", data: { prompt_id: id } }),
    );
  const header = Buffer.alloc(8);
  header.writeUInt32BE(1);
  header.writeUInt32BE(2, 4);
  const frame = Buffer.concat([header, TINY_PNG]);
  start("a");
  w.handleBinaryMessage(frame);
  start("b");
  w.handleBinaryMessage(frame);
  w.stop();
  w.handleBinaryMessage(frame);
  assert.deepEqual(seen, ["a"]);
});

test("API-prefix discovery is read-only and an ambiguous write error is never replayed", async (t) => {
  let posts = 0;
  const routes = [];
  const srv = createServer((q, r) => {
    routes.push(q.url);
    if (q.method === "POST") {
      posts++;
      r.writeHead(404);
      r.end("{}");
      return;
    }
    if (q.url === "/api/system_stats") {
      r.writeHead(200, { "Content-Type": "application/json" });
      r.end(
        JSON.stringify({ system: { comfyui_version: "mock" }, devices: [] }),
      );
      return;
    }
    r.writeHead(404);
    r.end("{}");
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => {
    srv.closeAllConnections();
    srv.close();
  });
  const client = new ComfyClient("http://127.0.0.1:" + srv.address().port);
  await assert.rejects(
    client.queuePrompt(graph, { clientId: "local", promptId: "observed" }),
  );
  assert.equal(posts, 1);
  assert.ok(routes.includes("/api/prompt"));
  assert.ok(!routes.includes("/prompt"));
});

test("late queue reply cannot rewind fresh WS or peer-process progress; unmodified peers still reconcile", async (t) => {
  const { root, mock, store, client, ws, jm } = await mockRuntime(t);
  const ids = ["local-live", "other-reader", "unchanged"];
  for (const id of ids)
    store.saveJob(job(id, "queued", { comfyUrl: mock.url }));
  const peer = new PluginStore(root);
  let release;
  client.getQueue = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const reconcile = jm.reconcileActiveJobs();
  assert.equal(typeof release, "function");
  ws.emit("progress", { promptId: ids[0], nodeId: "3", value: 7, max: 10 });
  const peerJob = peer.getJob(ids[1]);
  peerJob.status = "running";
  peerJob.progress = {
    label: "sampler",
    step: 4,
    maxSteps: 6,
    percent: 67,
    isDeterminate: true,
  };
  peer.saveJob(peerJob);
  release({ queue_running: [], queue_pending: ids.map((id, i) => [i, id]) });
  await reconcile;
  const after = new PluginStore(root);
  assert.equal(after.getJob(ids[0]).status, "running");
  assert.equal(after.getJob(ids[0]).progress.step, 7);
  assert.equal(after.getJob(ids[1]).status, "running");
  assert.equal(after.getJob(ids[1]).progress.step, 4);
  assert.equal(after.getJob(ids[2]).progress.queuePosition, 3);
  // Switching the monitored endpoint also invalidates the entire in-flight response.
  const r2 = jm.reconcileActiveJobs();
  client.setEndpoint("http://127.0.0.1:1");
  release({ queue_running: [[0, ids[2]]], queue_pending: [] });
  await r2;
  assert.equal(new PluginStore(root).getJob(ids[2]).status, "queued");
});

test("stable real WS: late history after 2.6 seconds resolves without Sidecar, repolling by agent, or a second POST", async (t) => {
  const { store, client, jm, ws } = await mockRuntime(t);
  let posts = 0,
    firstObserved = 0;
  const queue = client.queuePrompt.bind(client),
    history = client.getHistory.bind(client);
  client.queuePrompt = (...args) => {
    posts++;
    return queue(...args);
  };
  client.getHistory = async (...args) => {
    const result = await history(...args);
    if (Object.keys(result).length) {
      firstObserved ||= Date.now();
      if (Date.now() - firstObserved < 2600) return {};
    }
    return result;
  };
  const submitted = await jm.submitWorkflow({
    prompt: graph,
    workflowName: "late Comfy history",
    mode: "async",
  });
  const done = await jm.waitForJob(submitted.id, { timeoutMs: 12_000 });
  assert.equal(done.status, "completed");
  assert.equal(posts, 1);
  assert.equal(done.outputs.length, 1);
  assert.ok(Date.now() - firstObserved >= 2600);
  assert.equal(ws.getStatus().connected, true);
  assert.equal(store.listAssets().length, 1);
  assert.equal(store.listPendingWakeups().length, 1);
});
test("legacy null-end hint persists through restart, expires honestly without wake or retry, and can recover late interrupted history", async (t) => {
  const { root, mock, store, client, ws, jm } = await mockRuntime(t, {
    autoComplete: false,
  });
  const submitted = await jm.submitWorkflow({
    prompt: graph,
    workflowName: "legacy end",
    mode: "async",
  });
  const id = submitted.id;
  ws.emit("executing", { promptId: submitted.promptId, nodeId: null });
  assert.ok(store.getJob(id).historySignalAt);
  ws.stop();
  const restarted = new PluginStore(root);
  const expired = {
    ...restarted.getJob(id),
    historySignalAt: new Date(Date.now() - 121_000).toISOString(),
  };
  restarted.saveJob(expired);
  const ws2 = new ComfyWsMonitor({ httpUrl: mock.url });
  t.after(() => ws2.stop());
  const manager = new JobManager(restarted, client, ws2);
  await manager.reconcileActiveJobs();
  const unknown = await manager.waitForJob(id, { timeoutMs: 2_000 });
  assert.equal(unknown.status, "unresolved");
  assert.match(unknown.progress.label, /停止后台回查/);
  assert.equal(manager.recoveries.size, 0);
  assert.equal(restarted.listPendingWakeups().length, 0);
  await assert.rejects(manager.retryJob(id), /non-terminal/);
  mock.history[submitted.promptId] = {
    status: {
      status_str: "error",
      completed: false,
      messages: [["execution_interrupted", {}]],
    },
    outputs: {},
  };
  const confirmed = await manager.waitForJob(id, { timeoutMs: 1000 });
  assert.equal(confirmed.status, "canceled");
});
