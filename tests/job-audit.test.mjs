import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ComfyClient } from "../.test-dist/comfyui/client.js";
import { JobManager } from "../.test-dist/jobs/job-manager.js";
import { PluginStore } from "../.test-dist/store/store.js";

const endpoint = "http://127.0.0.1:8188";
const emptyQueue = { queue_running: [], queue_pending: [] };
const success = {
  status: { status_str: "success", completed: true },
  outputs: { "123": { text: ["render finished"] } },
};

function fixture(t, clientOverrides = {}, ids = ["first"]) {
  process.env.AGY_COMFYUI_NO_POINTER = "1";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-classic-audit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new PluginStore(dir);
  for (const id of ids) {
    store.saveJob({
      id, comfyUrl: endpoint, promptId: `prompt-${id}`, clientId: "client",
      createdAt: new Date().toISOString(), status: "queued", mode: "async",
      workflowName: "Audit fixture", outputs: [],
      progress: { percent: null, isDeterminate: false, label: "queued" },
    });
  }
  const ws = new EventEmitter();
  const client = { getBaseUrl: () => endpoint, getQueue: async () => emptyQueue, ...clientOverrides };
  return { store, ws, jobs: new JobManager(store, client, ws) };
}

test("active waits recover silently finished jobs without duplicate probes or progress-callback failures", async (t) => {
  let probes = 0;
  const { jobs } = fixture(t, {
    async getHistory(id) {
      probes += 1;
      return probes === 1 ? {} : { [id]: success };
    },
  });
  // Nothing checks history on its own when no one is waiting.
  await delay(175);
  assert.equal(probes, 0);

  let updates = 0;
  const a = jobs.waitForJob("first", {
    timeoutMs: 4000,
    onProgress() { throw Error("host progress reporter disconnected"); },
  });
  const b = jobs.waitForJob("first", {
    timeoutMs: 4000,
    onProgress() { updates += 1; },
  });
  const [first, second] = await Promise.all([a, b]);
  assert.equal(first.status, "completed");
  assert.equal(second.status, "completed");
  assert.equal(second.textOutputs[0].text, "render finished");
  assert.equal(probes, 2);
  assert.equal(updates, 1);
});

test("aborting the last active wait stops exact-history checks without touching the job", async (t) => {
  let probes = 0;
  const { jobs, store } = fixture(t, { async getHistory() { probes += 1; return {}; } });
  const controller = new AbortController();
  const waiting = jobs.waitForJob("first", { timeoutMs: 4000, signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, /Wait aborted/);
  await delay(200);
  assert.equal(probes, 0);
  assert.equal(store.getJob("first").status, "queued");
});

test("the caller timeout and abort bound the first unresolved-job reconciliation", async (t) => {
  let sendHistory, started;
  const { jobs, store } = fixture(t, {
    async getHistory() {
      return new Promise(resolve => { sendHistory = resolve; started(); });
    },
  });
  store.saveJob({ ...store.getJob("first"), status: "unresolved" });

  const firstProbe = new Promise(resolve => { started = resolve; });
  const timed = assert.rejects(jobs.waitForJob("first", { timeoutMs: 35 }), /Timed out waiting 35ms/);
  await firstProbe;
  await timed;
  sendHistory({});

  const nextProbe = new Promise(resolve => { started = resolve; });
  const signal = new AbortController();
  const aborted = assert.rejects(jobs.waitForJob("first", { timeoutMs: 4000, signal: signal.signal }), /Wait aborted/);
  await nextProbe;
  signal.abort();
  await aborted;
  sendHistory({});
  assert.equal(store.getJob("first").status, "unresolved");
});

test("waiting on an unresolved job still performs one exact recovery check", async (t) => {
  const probes = [];
  const { jobs, store } = fixture(t, {
    async getHistory(id) { probes.push(id); return { [id]: success }; },
  });
  store.saveJob({ ...store.getJob("first"), status: "unresolved" });
  assert.equal((await jobs.waitForJob("first", { timeoutMs: 1500 })).status, "completed");
  assert.deepEqual(probes, ["prompt-first"]);
});

test("queue positions are ordered by ComfyUI priority key rather than heap array index", async (t) => {
  const { jobs, store } = fixture(t, {
    async getQueue() {
      return {
        queue_running: [],
        queue_pending: [[-4, "prompt-front"], [3, "prompt-third"], [1, "prompt-first"]],
      };
    },
  }, ["front", "first", "third"]);
  await jobs.reconcileActiveJobs();
  assert.equal(store.getJob("front").progress.queuePosition, 1);
  assert.equal(store.getJob("first").progress.queuePosition, 2);
  assert.equal(store.getJob("third").progress.queuePosition, 3);
});

test("a pending cancel does not override completion observed after the queue snapshot", async (t) => {
  let checkedQueue = false;
  const { jobs } = fixture(t, {
    async cancelPrompt() { return { action: "deleted_pending" }; },
    async getQueue() { checkedQueue = true; return emptyQueue; },
    async getHistory(id) { return checkedQueue ? { [id]: success } : {}; },
  });
  const result = await jobs.cancelJob("first");
  assert.equal(result.status, "completed");
  assert.equal(result.textOutputs[0].text, "render finished");
});

test("a pending cancel does not claim success when history cannot be verified", async (t) => {
  const { jobs } = fixture(t, {
    async cancelPrompt() { return { action: "deleted_pending" }; },
    async getHistory() { throw Error("temporarily offline"); },
  });
  assert.equal((await jobs.cancelJob("first")).status, "queued");
});

test("switching ComfyUI endpoints during a queue lookup prevents a cancel write", async () => {
  const client = new ComfyClient(endpoint);
  let respond;
  const writes = [];
  client.getQueue = () => new Promise((r) => { respond = r; });
  client.requestRaw = async (...args) => { writes.push(args); return new Response("{}"); };
  const cancel = client.cancelPrompt("prompt");
  client.setEndpoint("http://127.0.0.1:8190");
  client.setEndpoint(endpoint);
  respond({ queue_running: [], queue_pending: [[1, "prompt"]] });
  await assert.rejects(cancel, /endpoint changed before cancel/);
  assert.equal(writes.length, 0);
});

test("confirmed global controls are not sent to a newly selected device", async (t) => {
  let target = endpoint;
  let writes = 0;
  const { jobs } = fixture(t, {
    getBaseUrl: () => target,
    async getQueue() {
      target = "http://127.0.0.1:8190";
      return { queue_running: [[1, "prompt-first"]], queue_pending: [] };
    },
    async clearPendingQueue() { writes += 1; },
    async interruptActive() { writes += 1; },
  });
  await assert.rejects(jobs.clearPendingQueue(), /no clear request was sent/);
  target = endpoint;
  await assert.rejects(jobs.interruptActive(), /no interrupt request was sent/);
  assert.equal(writes, 0);
});

test("a canceled immediate run never saves or submits a job after catalog preflight", async (t) => {
  let catalog;
  const { jobs, store, ws } = fixture(t, {
    catalogForSubmit: () => new Promise((r) => { catalog = r; }),
    queuePrompt() { assert.fail("never send an abandoned job"); },
  }, []);
  ws.ready = () => { assert.fail("never start WebSocket for an abandoned run"); };
  const controller = new AbortController();
  const run = jobs.submitWorkflow({
    prompt: {}, workflowName: "abandoned", mode: "sync", signal: controller.signal,
  });
  controller.abort();
  catalog({});
  await assert.rejects(run, { name: "AbortError" });
  assert.deepEqual(store.listJobs(), []);
});
