import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ComfyClient, ComfyResponseTooLargeError } from "../src/comfyui/client.ts";
import { ComfyWsMonitor } from "../src/comfyui/ws-monitor.ts";
import { JobManager } from "../src/jobs/job-manager.ts";
import { PluginStore } from "../src/store/store.ts";
import { mock } from "./scoped/engine/mock.mjs";

const devUrl = "http://127.0.0.1:8188";
const tmpStore = (t) => {
  process.env.AGY_COMFYUI_NO_POINTER = "1";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-native-review-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new PluginStore(dir);
};

test("native ComfyUI consumes recursive v2 workflow listing in one request", async () => {
  const client = new ComfyClient(devUrl);
  const routes = [];
  client.requestRaw = async (url) => {
    routes.push(url);
    return Response.json([
      { type: "directory", path: "workflows/folder" },
      { type: "directory", path: "workflows/folder/dots" },
      { type: "file", path: "workflows/folder/dots/样例.json" },
      { type: "file", path: "workflows/top.json" },
      { type: "file", path: "workflows/top.json" },
      { type: "file", path: "workflows/notes.txt" },
      { type: "directory", path: "workflows/archive.json" },
      null,
    ]);
  };
  assert.deepEqual(await client.listUserDataWorkflows(), ["folder/dots/样例.json", "top.json"]);
  assert.deepEqual(routes, ["/api/v2/userdata?path=workflows"]);
});

test("older ComfyUI gets a recursive v1 workflow listing with the same cap", async () => {
  const client = new ComfyClient(devUrl);
  const routes = [];
  client.requestRaw = async (url) => {
    routes.push(url);
    return routes.length === 1
      ? new Response(null, { status: 404 })
      : Response.json(Array.from({ length: 250 }, (_, i) => `nested/${i}.json`));
  };
  const files = await client.listUserDataWorkflows();
  assert.equal(files.length, 200);
  assert.equal(files[0], "nested/0.json");
  assert.deepEqual(routes, ["/api/v2/userdata?path=workflows", "/api/userdata?dir=workflows&recurse=true"]);
});

test("workflow listing and file reading enforce their byte budgets before buffering", async () => {
  const client = new ComfyClient(devUrl);
  let calls = 0;
  client.requestRaw = async () => {
    calls += 1;
    return new Response("{}", { headers: { "content-length": String(33 * 1024 * 1024) } });
  };
  await assert.rejects(client.listUserDataWorkflows(), ComfyResponseTooLargeError);
  assert.equal(calls, 1);
  await assert.rejects(client.getUserDataFile("workflows/example.json"), ComfyResponseTooLargeError);
  assert.equal(calls, 2);
});

test("legacy ID job retains bounded WebSocket diagnostics received before HTTP acknowledgment", async (t) => {
  const store = tmpStore(t);
  const graph = {
    a: { class_type: "EmptyImage", inputs: { width: 64, height: 64, batch_size: 1, color: 1 } },
    b: { class_type: "SaveImage", inputs: { images: ["a", 0], filename_prefix: "review" } },
  };
  const message = "Failed early: " + "x".repeat(1800);
  let received;
  const m = await mock({
    legacyIds: true,
    objectInfo: {
      EmptyImage: {
        output: ["IMAGE"],
        input: { required: { width: ["INT"], height: ["INT"], batch_size: ["INT"], color: ["INT"] } },
        python_module: "nodes",
      },
      SaveImage: {
        output_node: true, output: [],
        input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } },
        python_module: "nodes",
      },
    },
    async onSubmit(s, id) {
      s.event(id, "execution_start");
      s.event(id, "execution_error", {
        node_id: "b",
        node_type: "SaveImage",
        exception_type: "RuntimeError",
        exception_message: message,
        traceback: ["debug trace not needed for early replay"],
      });
      await received;
      // The older backend can finish before history is visible to this process.
      s.queue.delete(id);
    },
  });
  const client = new ComfyClient(m.base);
  const ws = new ComfyWsMonitor({ httpUrl: m.base });
  const jm = new JobManager(store, client, ws);
  received = once(ws, "execution_error");
  t.after(async () => {
    ws.stop();
    await m.stop();
  });
  const job = await jm.submitWorkflow({
    prompt: graph, workflowName: "legacy early failure", mode: "async", noticePlan: null,
  });
  assert.equal(job.promptId, m.posts[0].id);
  assert.notEqual(job.promptId, m.posts[0].prompt_id);
  assert.equal(job.status, "failed");
  assert.equal(job.error.message, message.slice(0, 1600));
  assert.equal(job.error.nodeId, "b");
  assert.equal(job.error.nodeType, "SaveImage");
  assert.equal(job.error.exceptionType, "RuntimeError");
  assert.equal(job.error.traceback, undefined);
  assert.equal(m.posts.length, 1);
});

test("stale queue snapshot cannot adopt or mutate a job after endpoint switch away and back", async (t) => {
  const store = tmpStore(t);
  const client = new ComfyClient(devUrl);
  const jm = new JobManager(store, client, new EventEmitter());
  let posted = 0;
  const change = () => {
    client.setEndpoint("http://127.0.0.1:8189");
    client.setEndpoint(devUrl);
  };
  client.getQueue = async () => {
    change();
    return { queue_running: [[1, "native-job"]], queue_pending: [] };
  };
  client.getHistory = () => assert.fail("stale caller must not read history");
  client.clearPendingQueue = client.interruptActive = async () => { posted++; };
  await assert.rejects(jm.attachExternalJob("native-job", "test-scope"), /连接已切换/);
  await assert.rejects(jm.clearPendingQueue(), /no clear request was sent/);
  await assert.rejects(jm.interruptActive(), /no interrupt request was sent/);
  assert.equal(store.listJobs().length, 0);
  assert.equal(posted, 0);
});

test("progress clears stale queue position and does not borrow another node's identity", (t) => {
  const store = tmpStore(t);
  const client = new ComfyClient(devUrl);
  const ws = new EventEmitter();
  const jm = new JobManager(store, client, ws);
  store.saveJob({
    id: "local", comfyUrl: devUrl, promptId: "native-job", clientId: "client",
    createdAt: new Date().toISOString(), status: "queued", mode: "async",
    workflowName: "review", outputs: [],
    progress: {
      percent: null, isDeterminate: false, label: "queued", queuePosition: 3,
      currentNodeId: "old", currentNodeTitle: "Old node", currentNodeType: "OldClass",
    },
  });
  // A reconnected monitor may first see a progress message, not execution_start.
  ws.emit("progress", { promptId: "native-job", nodeId: "new", value: 1, max: 4 });
  const state = store.getJob("local");
  assert.equal(state.status, "running");
  assert.equal(state.progress.queuePosition, 0);
  assert.equal(state.progress.currentNodeTitle, "Node #new");
  assert.equal(state.progress.currentNodeType, undefined);

  ws.emit("progress", { promptId: "external-a", nodeId: "node-a", value: 1, max: 4 });
  ws.emit("progress", { promptId: "external-b", value: 1, max: 4 });
  assert.equal(jm.getExternalExecution()?.promptId, "external-b");
  assert.equal(jm.getExternalExecution()?.currentNodeId, undefined);
});

test("exact unresolved recovery requested during an ordinary queue refresh is coalesced, not dropped", async (t) => {
  const store = tmpStore(t);
  const client = new ComfyClient(devUrl);
  const jm = new JobManager(store, client, new EventEmitter());
  const job = (id, status) => ({
    id, comfyUrl: devUrl, promptId: `prompt-${id}`, clientId: "client",
    createdAt: new Date().toISOString(), status, mode: "async",
    workflowName: "recovery", outputs: [],
    progress: { percent: null, isDeterminate: false, label: status },
  });
  store.saveJob(job("active", "queued"));
  store.saveJob(job("needs-proof", "unresolved"));
  const pending = { queue_running: [], queue_pending: [[1, "prompt-active"]] };
  let releaseQueue;
  let queueCalls = 0;
  client.getQueue = async () => {
    if (++queueCalls === 1) return new Promise(resolve => { releaseQueue = resolve; });
    return pending;
  };
  const historyReads = [];
  client.getHistory = async (promptId) => {
    historyReads.push(promptId);
    return {
      [promptId]: {
        status: { status_str: "success", completed: true },
        outputs: { one: { text: ["late output"] } },
      },
    };
  };
  client.queuePrompt = () => assert.fail("reconciliation must never send a prompt");
  const regular = jm.reconcileActiveJobs();
  const first = jm.reconcileActiveJobs({ includeUnresolved: true });
  const second = jm.reconcileActiveJobs({ includeUnresolved: true });
  assert.deepEqual(historyReads, []);
  releaseQueue(pending);
  await Promise.all([regular, first, second]);
  assert.deepEqual(historyReads, ["prompt-needs-proof"]);
  assert.equal(store.getJob("needs-proof").status, "completed");
  assert.equal(store.getJob("active").status, "queued");
});
