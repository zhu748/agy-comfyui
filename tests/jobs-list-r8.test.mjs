import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { atomicWriteJson } from "../src/config/paths.ts";
import { ManagedBatches } from "../src/jobs/managed-batches.ts";
import { PluginStore } from "../src/store/store.ts";

const scopeA = "studio-a";
const scopeB = "studio-b";
const endpoint = "http://127.0.0.1:8188";
const idFor = (prefix, n) => prefix + n.toString(16).padStart(32, "0");
function fixture(t) {
  process.env.AGY_COMFYUI_NO_POINTER = "1";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-batch-list-r8-"));
  const store = new PluginStore(dir);
  const jobs = new EventEmitter();
  jobs.submitWorkflow = () => assert.fail("batch listing must not submit");
  const ws = new EventEmitter();
  ws.getStatus = () => ({ connected: true });
  const manager = new ManagedBatches(store, jobs, { getBaseUrl: () => endpoint }, ws);
  const folder = path.join(dir, "managed-batches");
  fs.mkdirSync(folder);
  t.after(() => {
    manager.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, manager, folder };
}

function record(i, scope = scopeA, payloadSize = 0) {
  const id = idFor("batch_", i);
  const jobId = idFor("job_", i);
  return {
    id, scope, endpoint, title: `Batch ${i}`, createdAt: new Date(Date.UTC(2026, 5, 1, 0, 0, i)).toISOString(),
    paused: false, canceled: false,
    entries: [{
      jobId, plan: {
        reservedJobId: jobId, studioScope: scope, endpoint, mode: "async", workflowName: "test graph",
        paramsUsed: { seed: 17 }, prompt: { 1: { class_type: "ExampleOutput", inputs: { prompt: "a".repeat(payloadSize) } } },
      },
    }],
  };
}

function observeBatchReads(t, folder) {
  const read = fs.readFileSync;
  let calls = 0;
  let bytes = 0;
  t.mock.method(fs, "readFileSync", (...args) => {
    const result = read(...args);
    const target = args[0];
    if (typeof target === "string" && path.dirname(target) === folder && /^batch_[0-9a-f]{32}\.json$/.test(path.basename(target))) {
      calls++;
      bytes += Buffer.byteLength(result);
    }
    return result;
  });
  return { read, totals: () => ({ calls, bytes }), reset() { calls = bytes = 0; } };
}

test("steady Studio polling does not reread unchanged batch graphs across scopes", t => {
  const { manager, folder } = fixture(t);
  // Enough plans to exercise the 16-item recent projection, scope filtering,
  // and a reproducible read-byte reduction rather than an elapsed-time benchmark.
  let fileBytes = 0;
  for (let i = 1; i <= 48; ++i) {
    const row = record(i, i % 2 ? scopeA : scopeB, 192 * 1024);
    const filename = path.join(folder, row.id + ".json");
    atomicWriteJson(filename, row);
    fileBytes += fs.statSync(filename).size;
  }
  const observed = observeBatchReads(t, folder);
  const first = manager.list(scopeA);
  assert.equal(first.length, 16);
  assert.deepEqual(first.map(b => b.id), Array.from({ length: 16 }, (_, i) => idFor("batch_", 47 - 2 * i)));
  assert.ok(first.every(b => b.entries[0].params.seed === 17));
  assert.deepEqual(observed.totals(), { calls: 48, bytes: fileBytes });
  assert.ok(!JSON.stringify(first).includes("ExampleOutput"));
  observed.reset();

  const repeat = manager.list(scopeA);
  assert.deepEqual(repeat, first);
  repeat[0].entries[0].params.seed = 999; // A consumer cannot mutate future snapshots.
  assert.equal(manager.details(scopeA, first[0].id).entries[0].params.seed, 17);
  assert.equal(manager.list(scopeB).length, 16);
  assert.deepEqual(observed.totals(), { calls: 0, bytes: 0 });
  t.diagnostic(`48 full plan reads / ${fileBytes} bytes cold; 0 full plan reads / 0 bytes across warm list/detail/list.`);
});

test("same-size atomic file replacement invalidates scope, while live job status stays out of the cache", t => {
  const { manager, folder, store, dir } = fixture(t);
  const original = record(1, scopeA, 32 * 1024);
  original.entries[0].claimedAt = 1;
  const file = path.join(folder, original.id + ".json");
  atomicWriteJson(file, original);
  const fingerprint = fs.statSync(file);
  const observed = observeBatchReads(t, folder);
  assert.equal(manager.details(scopeA, original.id).diagnostics.reason, "claim_without_job");
  assert.deepEqual(observed.totals(), { calls: 1, bytes: fingerprint.size });
  observed.reset();

  const replacement = record(1, scopeB, 32 * 1024);
  replacement.entries[0].claimedAt = 1;
  atomicWriteJson(file, replacement);
  fs.utimesSync(file, fingerprint.atime, fingerprint.mtime);
  assert.equal(fs.statSync(file).size, fingerprint.size);
  assert.equal(Math.round(fs.statSync(file).mtimeMs), fingerprint.mtime.getTime());
  assert.throws(() => manager.details(scopeA, original.id), /找不到/);
  assert.equal(manager.details(scopeB, original.id).diagnostics.reason, "claim_without_job");
  assert.deepEqual(observed.totals(), { calls: 1, bytes: fingerprint.size });
  observed.reset();

  const writer = new PluginStore(dir);
  const jobId = replacement.entries[0].jobId;
  const job = {
    id: jobId, managedBatchId: replacement.id, studioScope: scopeB, comfyUrl: endpoint,
    promptId: "actual-device-prompt", clientId: "client", status: "running", mode: "async",
    workflowName: "live", outputs: [], createdAt: new Date().toISOString(),
    progress: { percent: null, isDeterminate: false, label: "running" },
  };
  writer.saveJob(job);
  const active = manager.list(scopeB)[0];
  assert.equal(active.entries[0].status, "running");
  assert.equal(active.diagnostics.state, "active_job");
  assert.equal(active.diagnostics.blockingJobId, jobId);
  writer.finishJob({ ...job, status: "completed" });
  assert.equal(manager.details(scopeB, original.id).diagnostics.state, "done");
  assert.deepEqual(observed.totals(), { calls: 0, bytes: 0 });
  // No stale auth or view survives replacement with malformed data.
  fs.writeFileSync(file, "{");
  assert.deepEqual(manager.list(scopeA), []);
  assert.deepEqual(manager.list(scopeB), []);
});
