import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ComfyClient } from "../src/comfyui/client.ts";
import { ComfyWsMonitor } from "../src/comfyui/ws-monitor.ts";
import { JobManager } from "../src/jobs/job-manager.ts";
import { ManagedBatches } from "../src/jobs/managed-batches.ts";
import { persistBatchTerminal } from "../src/jobs/batch-terminal.ts";
import { PluginStore } from "../src/store/store.ts";
import { mock, snooze, until } from "./scoped/engine/mock.mjs";

const scope = "test-studio";
const batchId = "batch_" + "a".repeat(32);
const first = "job_" + "a".repeat(32);
const second = "job_" + "b".repeat(32);
const graph = {
  a: { class_type: "EmptyImage", inputs: { width: 64, height: 64, batch_size: 1, color: 1 } },
  b: { class_type: "SaveImage", inputs: { images: ["a", 0], filename_prefix: "review" } },
};
const catalog = {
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
};

function tmp() {
  process.env.AGY_COMFYUI_NO_POINTER = "1";
  return fs.mkdtempSync(path.join(os.tmpdir(), "agy-managed-evidence-"));
}

function plans(endpoint) {
  return [first, second].map(id => ({
    reservedJobId: id, studioScope: scope, prompt: graph, workflowName: "batch",
    mode: "async", endpoint, noticePlan: null,
  }));
}

function localJob(endpoint, status, studioScope = scope) {
  return {
    id: first, comfyUrl: endpoint, promptId: "device-first", clientId: "device",
    studioScope, status, mode: "async", workflowName: "batch",
    outputs: [], createdAt: new Date().toISOString(),
    progress: { percent: null, isDeterminate: false, label: status },
  };
}

test("a paused batch resumes after a text-only completed item is pruned and the manager restarts", async t => {
  const home = tmp();
  const device = await mock({ objectInfo: catalog });
  const stopClients = [];
  t.after(async () => {
    for (const stop of stopClients) stop();
    await device.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });
  async function launch() {
    const store = new PluginStore(home);
    const client = new ComfyClient(device.base);
    const ws = new ComfyWsMonitor({ httpUrl: device.base });
    const jobs = new JobManager(store, client, ws);
    const manager = new ManagedBatches(store, jobs, client, ws);
    await ws.ready();
    manager.start();
    const stop = () => { manager.stop(); ws.stop(); };
    stopClients.push(stop);
    return { store, manager, stop };
  }
  const original = await launch();
  await original.manager.create({ id: batchId, scope, title: "test", endpoint: device.base, plans: plans(device.base) });
  await until(() => device.posts.length === 1);
  await original.manager.pause(scope, batchId, true);
  assert.equal(original.store.getJob(first).managedBatchId, batchId);
  device.finish(device.posts[0].id, { outputs: { b: { text: ["no media to retain"] } } });
  await until(() => original.store.getJob(first)?.status === "completed");
  original.store.pruneOldJobs(0);
  assert.equal(original.store.getJob(first), undefined);
  const file = path.join(home, "managed-batch-terminal", batchId, first + ".json");
  const proof = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(proof, { version: 1, batchId, jobId: first, scope, endpoint: device.base, status: "completed" });
  original.stop();

  const restarted = await launch();
  const paused = restarted.manager.details(scope, batchId);
  assert.equal(paused.entries[0].status, "completed");
  assert.deepEqual(paused.diagnostics, { state: "paused", reason: "batch_paused", nextAction: "resume_batch", nextJobId: second });
  await restarted.manager.pause(scope, batchId, false);
  await until(() => device.posts.length === 2);
  assert.deepEqual(device.posts.map(p => p.extra_data.agy_job_id), [first, second]);
  device.finish(device.posts[1].id, { outputs: {} });
  await until(() => restarted.manager.details(scope, batchId).diagnostics.state === "done");
});

test("an unknown legacy claim is never reposted and diagnostic reads do not touch disk or HTTP", async t => {
  const home = tmp();
  const endpoint = "http://127.0.0.1:8188";
  const store = new PluginStore(home);
  const client = new ComfyClient(endpoint);
  let io = 0, submissions = 0;
  client.requestRaw = async () => { io++; assert.fail("diagnostics must not use HTTP"); };
  const ws = new EventEmitter();
  ws.getStatus = () => ({ connected: true });
  const jobs = new EventEmitter();
  jobs.submitWorkflow = async () => { submissions++; assert.fail("unconfirmed claim must block"); };
  const manager = new ManagedBatches(store, jobs, client, ws);
  t.after(() => { manager.stop(); fs.rmSync(home, { recursive: true, force: true }); });
  const dir = path.join(home, "managed-batches");
  fs.mkdirSync(dir);
  const file = path.join(dir, batchId + ".json");
  const row = {
    id: batchId, scope, title: "test", endpoint, createdAt: new Date().toISOString(), paused: false, canceled: false,
    entries: plans(endpoint).map((plan, index) => ({ jobId: plan.reservedJobId, plan, ...(index ? {} : { claimedAt: 1 }) })),
  };
  fs.writeFileSync(file, JSON.stringify(row));
  // A compact record scoped elsewhere must not be treated as our proof.
  assert.equal(persistBatchTerminal(home, { ...localJob(endpoint, "completed", "other-studio"), managedBatchId: batchId }), true);
  const stamp = (f) => fs.statSync(f, { bigint: true }).mtimeNs;
  const origBatchStamp = stamp(file);
  const origStoreStamp = stamp(store.paths.storeFile);
  const view = manager.details(scope, batchId);
  assert.deepEqual(view.diagnostics, {
    state: "unconfirmed", reason: "claim_without_job", nextAction: "verify_submission", blockingJobId: first, nextJobId: second,
  });
  assert.deepEqual(manager.list(scope)[0].diagnostics, view.diagnostics);
  assert.deepEqual(manager.list("other-studio"), []);
  assert.throws(() => manager.details("other-studio", batchId));
  assert.equal(stamp(file), origBatchStamp);
  assert.equal(stamp(store.paths.storeFile), origStoreStamp);
  assert.equal(io, 0);
  manager.start();
  await snooze(140);
  assert.equal(io, 0);
  assert.equal(submissions, 0);
  assert.equal(stamp(file), origBatchStamp);
});

test("read-only batch diagnostics distinguish unavailable device, queue progress, uncertain submission and final states", t => {
  const home = tmp();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const endpoint = "http://127.0.0.1:8188";
  const store = new PluginStore(home);
  const client = new ComfyClient(endpoint);
  let connected = false;
  const ws = new EventEmitter();
  ws.getStatus = () => ({ connected });
  const manager = new ManagedBatches(store, new EventEmitter(), client, ws);
  const dir = path.join(home, "managed-batches");
  fs.mkdirSync(dir);
  const file = path.join(dir, batchId + ".json");
  const row = {
    id: batchId, scope, title: "test", endpoint, createdAt: new Date().toISOString(), paused: false, canceled: false,
    entries: plans(endpoint).map(plan => ({ jobId: plan.reservedJobId, plan })),
  };
  const write = () => fs.writeFileSync(file, JSON.stringify(row));
  const diagnostic = () => manager.details(scope, batchId).diagnostics;
  write();
  assert.equal(diagnostic().state, "missing_ws");
  client.setEndpoint("http://127.0.0.1:8189");
  assert.equal(diagnostic().state, "wrong_endpoint");
  client.setEndpoint(endpoint);
  connected = true;
  assert.deepEqual(diagnostic(), { state: "dispatchable", reason: "ready_to_dispatch", nextAction: "wait_for_dispatch", nextJobId: first });
  row.entries[0].claimedAt = 1;
  write();
  store.saveJob(localJob(endpoint, "running"));
  assert.equal(diagnostic().state, "active_job");
  // Pausing future dispatch cannot resume or stop the only remaining, already-running job.
  row.paused = true;
  row.entries[1].skipped = true;
  write();
  assert.deepEqual(diagnostic(), { state: "active_job", reason: "job_in_flight", nextAction: "wait_for_job", blockingJobId: first });
  row.paused = false;
  row.entries[1].skipped = false;
  write();
  store.saveJob(localJob(endpoint, "unresolved"));
  assert.deepEqual(diagnostic(), {
    state: "unconfirmed", reason: "submission_unresolved", nextAction: "verify_submission", blockingJobId: first, nextJobId: second,
  });
  store.finishJob(localJob(endpoint, "completed"));
  row.entries[1].skipped = true;
  write();
  assert.equal(diagnostic().state, "done");
  row.canceled = true;
  write();
  assert.equal(diagnostic().state, "canceled");
});

test("failed terminal evidence persistence keeps only compact identity until the next successful prune", t => {
  const home = tmp();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const endpoint = "http://127.0.0.1:8188";
  const store = new PluginStore(home);
  const folder = path.join(home, "managed-batch-terminal");
  fs.writeFileSync(folder, "temporary local blocker");
  const explanation = "large diagnostics that should not survive pruning".repeat(200);
  store.saveJob({
    ...localJob(endpoint, "failed"), managedBatchId: batchId,
    promptGraph: graph, error: { message: explanation },
    progress: { percent: null, isDeterminate: false, label: explanation },
  });
  store.pruneOldJobs(0);
  const retained = store.getJob(first);
  assert.equal(retained.status, "failed");
  assert.equal(retained.archiveIndexOnly, true);
  assert.equal(retained.promptGraph, undefined);
  assert.equal(retained.error, undefined);
  assert.equal(retained.progress.label, "failed");
  fs.renameSync(folder, folder + "-blocker");
  store.pruneOldJobs(0);
  assert.equal(store.getJob(first), undefined);
  const proof = JSON.parse(fs.readFileSync(path.join(folder, batchId, first + ".json"), "utf8"));
  assert.equal(proof.status, "failed");
});
