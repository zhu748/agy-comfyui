import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Broker } from "../src/scoped/service/broker.ts";
import { StudioContexts } from "../src/merged/context.ts";
import { PluginStore } from "../src/store/store.ts";
import { mock, until } from "./scoped/engine/mock.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const graph = JSON.parse(fs.readFileSync(path.join(root, "examples/01-local-smoke.api.json")));
const catalog = {
  EmptyImage: { input: { required: { width: ["INT"], height: ["INT"], batch_size: ["INT"], color: ["INT"] } },
    output: ["IMAGE"], output_node: false, python_module: "nodes" },
  SaveImage: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } },
    output: [], output_node: true, python_module: "nodes" },
};
const queueRow = (promptId, meta) => [1, promptId, {}, meta];
const okHistory = { status: { status_str: "success", completed: true }, outputs: { "2": { text: "verified" } } };
process.env.AGY_COMFYUI_NO_POINTER = "1";

async function native(t, opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-r17-native-job-"));
  const dataDir = path.join(home, "native"), legacyDir = path.join(home, "legacy");
  const metadata = { "antigravity.google/root_conversation_id": "r17-queue-control" };
  const device = await mock(opts);
  const store = new PluginStore(dataDir);
  store.updateSettings({ comfyUrl: device.base, autoDetect: false });
  const { contextId } = await new StudioContexts(legacyDir, { nativeHost: true }).resolve({ _meta: metadata });
  const client = new Client({ name: "r17 native device fixture", version: "1" });
  t.after(async () => {
    await client.close();
    await device.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [process.env.AGY_ROUND17_MCP_BUNDLE ?? path.join(root, "dist", "mcp-server.mjs")],
    cwd: root, stderr: "ignore",
    env: { HOME: home, USERPROFILE: home, AGY_COMFY_HOME: legacyDir,
      AGY_COMFYUI_NATIVE_HOST: "1", AGY_COMFYUI_DATA_DIR: dataDir, AGY_COMFYUI_NO_POINTER: "1",
      AGY_COMFYUI_PREFLIGHT: "1" },
  }));
  const call = async (name, args, expectError = false) => {
    const result = await client.callTool({ name: "comfyui_" + name, arguments: args, _meta: metadata });
    assert.equal(!!result.isError, expectError, result.content[0]?.text);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  const seed = row => store.saveJob({
    id: "job-r17-target", promptId: "prompt-r17-target", clientId: "fixture-client",
    comfyUrl: device.base, studioScope: contextId, status: "queued", mode: "async",
    outputs: [], createdAt: new Date().toISOString(), workflowName: "fixture",
    progress: { percent: null, isDeterminate: false, label: "queued" }, ...row,
  });
  return { device, store, call, seed };
}

test("native stdio refuses a conflicting or duplicate live cancellation target, then cancels the verified original once", { timeout: 10000 }, async t => {
  let scenario = "foreign";
  const id = "job-r17-target", pid = "prompt-r17-target";
  const ours = queueRow(pid, { client_id: "fixture-client", agy_job_id: id });
  const foreign = queueRow(pid, { client_id: "other-client", agy_job_id: "other-job" });
  const opts = { onQueueSnapshot(q) {
    if (scenario === "foreign") q.queue_running.push(foreign);
    if (scenario === "duplicate") { q.queue_running.push(foreign); q.queue_pending.push(ours); }
    if (scenario === "verified" && !f.device.cancelRoutes.length) q.queue_pending.push(ours);
  } };
  const f = await native(t, opts);
  f.seed();
  await f.call("connect", { url: f.device.base, autoDetect: false });
  const conflicting = await f.call("cancel_job", {jobId:id}, true);
  assert.equal(conflicting.job.status, "queued", "startup reconciliation must not adopt another client's runner");
  assert.equal(conflicting.receipt.requestStatus, "not_sent");
  assert.equal(conflicting.receipt.reason, "target_identity_conflict");
  scenario = "duplicate";
  const duplicate = await f.call("cancel_job", {jobId:id}, true);
  assert.equal(duplicate.receipt.requestStatus, "not_sent");
  assert.equal(duplicate.receipt.reason, "target_identity_conflict");
  assert.equal(f.device.cancelRoutes.length, 0);
  scenario = "verified";
  const canceled = await f.call("cancel_job", {jobId:id});
  assert.equal(canceled.job.status, "canceled");
  assert.equal(canceled.receipt.verificationStatus, "confirmed");
  assert.deepEqual(f.device.cancelRoutes, [{ route: "/queue", body: {delete:[pid]} }]);
  assert.equal(f.device.posts.length, 0);
  assert.ok(!f.device.requests.includes("POST /interrupt"));
});

test("native stdio requires both original submission markers before exposing a recovered result", { timeout: 10000 }, async t => {
  const id = "job-r17-target", pid = "prompt-r17-target";
  const { call, device, seed, store } = await native(t);
  seed({ status: "unresolved", pendingPromptAck: true, pendingAckSearchStoppedAt: new Date().toISOString() });
  device.history.set(pid, okHistory);
  await call("connect", { url: device.base, autoDetect: false });
  const ambiguous = await call("get_job", {jobId:id, reconcile:true});
  assert.equal(ambiguous.job.status, "unresolved");
  store.syncIfModifiedExternally();
  assert.equal(store.getJob(id).textOutputs, undefined);
  device.history.set(pid, {...okHistory, prompt:queueRow(pid,{client_id:"fixture-client", agy_job_id:id})});
  const exact = await call("get_job", {jobId:id, reconcile:true});
  assert.equal(exact.job.status, "completed");
  store.syncIfModifiedExternally();
  assert.equal(store.getJob(id).submissionStatus, "accepted");
  assert.equal(store.getJob(id).textOutputs[0].text, "verified");
  assert.equal(device.posts.length, 0);
});

test("native stdio survives malformed WS progress without assigning a terminal hint or unrelated node data", { timeout: 10000 }, async t => {
  const id = "job-r17-target", pid = "prompt-r17-target";
  const { call, seed, store, device } = await native(t, {
    onQueueSnapshot(q) { q.queue_pending.push(queueRow(pid, {client_id:"fixture-client", agy_job_id:id})); },
  });
  seed({promptGraph:graph});
  await call("connect", { url: device.base, autoDetect: false });
  const sock = await until(() => device.sockets.values().next().value);
  const send = (type, data) => sock.send(JSON.stringify({type, data}));
  device.history.set(pid, okHistory);
  send("execution_start", { prompt_id: pid });
  send("execution_cached", { prompt_id: pid, nodes: [{toString: "invalid"}, "1"] });
  send("executing", { prompt_id: pid });
  send("execution_error", { prompt_id: {}, exception_message: "not associated" });
  send("progress_state", { prompt_id: pid, nodes: {
    "1": { value: 2, max: 4, state: "running" },
    "2": { value: 4, max: 4, state: "finished", prompt_id: "someone-else" },
  } });
  send("progress", { node: 1, value: 2, max: 4 }); // legacy omission with one known running prompt
  await until(() => {
    store.syncIfModifiedExternally();
    return store.getJob(id)?.progress?.percent === 50;
  });
  const latest = await call("get_job", {jobId:id});
  assert.equal(latest.job.status, "running");
  assert.equal(latest.job.progress.totalNodes, 2, "MCP uses the submitted graph, not one visible progress row");
  assert.equal(latest.job.progress.executedNodeCount, 1, "a progress frame does not erase earlier cache evidence");
  assert.equal(store.getJob(id).progress.cachedNodeCount, 1);
  assert.deepEqual(Object.keys(store.getJob(id).progress.nodeStates), ["1"]);
  assert.equal(store.getJob(id).historySignalAt, undefined);
  assert.equal(store.getJob(id).textOutputs, undefined);
});

for (const ambiguous of ["malformed queue", "conflicting history"]) {
  test(`scoped broker cannot confirm a cancellation from ${ambiguous}`, { timeout: 10000 }, async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-r17-scoped-job-"));
    const opts = { objectInfo: catalog, onQueueSnapshot(q) {
      if (ambiguous === "malformed queue" && device.cancelRoutes.length && blocked)
        q.queue_pending.push([1, null]);
    } };
    let blocked = true;
    const device = await mock(opts);
    const owner = new Broker(home), proxy = new Broker(home);
    t.after(async () => {
      await Promise.allSettled([owner.close(), proxy.close()]);
      await device.stop();
      fs.rmSync(home, { recursive: true, force: true });
    });
    const { sessionKey } = await owner.call("open_session", {});
    const call = (method, args) => proxy.call(method, { sessionKey, ...args });
    await call("connect", {url:device.base});
    const { workflow } = await call("import_workflow", {name:"Local evidence fixture", graph});
    const { job } = await call("run_workflow", {workflowId:workflow.id,idempotencyKey:"only-once"});
    if (ambiguous === "conflicting history") device.history.set(job.promptId, {
      ...okHistory, prompt: queueRow(job.promptId, {client_id:"other",agy_comfyui_job_id:"other"}),
    });
    const canceled = await call("cancel_job", {jobId:job.id});
    assert.equal(canceled.job.cancelRequested, true);
    assert.equal(canceled.job.status, ambiguous === "malformed queue" ? "queued" : "unknown");
    blocked = false;
    device.history.delete(job.promptId);
    await call("connect", {url:device.base});
    await until(async () => (await call("get_job", {jobId:job.id})).job.status === "cancelled");
    assert.equal(device.cancelRoutes.length, 1);
    assert.equal(device.posts.length, 1);
  });
}
