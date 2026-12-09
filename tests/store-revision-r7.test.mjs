import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PluginStore } from "../src/store/store.ts";
import { ManagedBatches } from "../src/jobs/managed-batches.ts";

const millis = Date.UTC(2026, 6, 14, 12);
const iso = (ms = millis) => new Date(ms).toISOString();
const endpoint = "http://127.0.0.1:8188";
const graph = { output: { class_type: "ExampleOutput", inputs: { label: "first" } } };

function make(t) {
  process.env.AGY_COMFYUI_NO_POINTER = "1";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-r7-workflow-revision-"));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  if (t) t.after(cleanup);
  return { dir, cleanup, a: new PluginStore(dir), b: new PluginStore(dir) };
}

function workflow(id = "one", name = "Demo", updatedAt = iso()) {
  return {
    id, name, category: "image", tags: [], description: "",
    sourceFormat: "api", rawWorkflow: graph, apiPrompt: graph, params: [], loadArea: [],
    createdAt: updatedAt, updatedAt,
  };
}

test("same-ms writers increment persisted revisions, including metadata changes, and fail on stale edits", t => {
  const { a, b } = make(t);
  t.mock.method(Date, "now", () => millis);
  const first = a.upsertWorkflow(workflow());
  assert.equal(first.updatedAt, iso());
  assert.equal(b.getCurrentWorkflowUpdatedAt(first.id), first.updatedAt);
  const latest = b.upsertWorkflow({ ...first, name: "Renamed" }, { overwrite: true, expectedUpdatedAt: first.updatedAt });
  assert.equal(latest.updatedAt, iso(millis + 1));
  assert.equal(a.getCurrentWorkflowUpdatedAt(first.id), latest.updatedAt);
  assert.equal(a.getCurrentWorkflowUpdatedAt("Renamed"), undefined, "version lookup is exact, not an alias");
  assert.throws(() => a.upsertWorkflow({ ...first, name: "Stale writer" }, { overwrite: true, expectedUpdatedAt: first.updatedAt }), /更新或删除/);
  assert.equal(a.getWorkflow(first.id).name, "Renamed");
});

test("legacy snapshots initialize the revision floor during delete; rollback and ID reuse do not restore an old revision", t => {
  const { dir, a, b } = make(t);
  let now = millis;
  t.mock.method(Date, "now", () => now);
  const first = a.upsertWorkflow(workflow());
  // Re-open an otherwise identical historical v1 index without the new optional floor.
  const file = a.paths.storeFile;
  const old = JSON.parse(fs.readFileSync(file, "utf8"));
  delete old.workflowUpdatedAtFloor;
  fs.writeFileSync(file, JSON.stringify(old));
  assert.equal(b.getCurrentWorkflowUpdatedAt(first.id), first.updatedAt);
  assert.equal(b.deleteWorkflow(first.id), true);
  assert.equal(a.getCurrentWorkflowUpdatedAt(first.id), undefined);
  now -= 60000;
  const restarted = new PluginStore(dir);
  const replacement = restarted.upsertWorkflow(workflow(first.id, "Replacement", iso(now)));
  assert.equal(replacement.id, first.id);
  assert.equal(replacement.updatedAt, iso(millis + 1));
  assert.equal(a.getCurrentWorkflowUpdatedAt(first.id), replacement.updatedAt);
  assert.throws(() => a.upsertWorkflow(first, { overwrite: true, expectedUpdatedAt: first.updatedAt }), /更新或删除/);
  assert.equal(restarted.getWorkflow(first.id).name, "Replacement");
});

test("strict metadata checks do not accept cached revisions after an unreadable index", t => {
  const { a } = make(t);
  const first = a.upsertWorkflow(workflow());
  const bad = "{ unfinished write";
  fs.writeFileSync(a.paths.storeFile, bad);
  assert.throws(() => a.getCurrentWorkflowUpdatedAt(first.id), /Cannot read shared store/);
  assert.equal(fs.readFileSync(a.paths.storeFile, "utf8"), bad);
});

test("a failed raw-file delete leaves the visible workflow and version unchanged", t => {
  const { a, b } = make(t);
  const first = a.upsertWorkflow(workflow());
  const file = path.join(a.paths.workflowsDir, first.id + ".json");
  fs.renameSync(file, file + ".backup");
  fs.mkdirSync(file); // Simulate an unexpected file type / failed deletion.
  assert.throws(() => a.deleteWorkflow(first.id));
  assert.equal(a.getWorkflow(first.id).updatedAt, first.updatedAt);
  assert.equal(b.getCurrentWorkflowUpdatedAt(first.id), first.updatedAt);
});

test("batch beforeCommit runs under the existing lock only for a new plan and leaves no file on conflict", async t => {
  const { a, b, cleanup } = make();
  const first = a.upsertWorkflow(workflow());
  const jobs = new EventEmitter();
  const ws = new EventEmitter();
  ws.getStatus = () => ({ connected: false });
  const manager = new ManagedBatches(a, jobs, { getBaseUrl: () => endpoint }, ws);
  t.after(() => { manager.stop(); cleanup(); });
  const batchId = "batch_" + "7".repeat(32);
  const file = path.join(a.paths.dataDir, "managed-batches", batchId + ".json");
  const scope = "studio";
  const info = {
    id: batchId, scope, title: "R7", endpoint, paused: true,
    plans: [{ reservedJobId: "job_" + "8".repeat(32), studioScope: scope, endpoint,
      workflowId: first.id, workflowName: first.name, prompt: graph, mode: "async" }],
  };
  await assert.rejects(manager.create({
    ...info,
    beforeCommit() {
      assert.ok(fs.statSync(file + ".lock").isDirectory());
      b.upsertWorkflow({ ...first, name: "Newer revision" }, { overwrite: true });
      assert.notEqual(a.getCurrentWorkflowUpdatedAt(first.id), first.updatedAt);
      throw Error("refuse stale workflow");
    },
  }), /refuse stale workflow/);
  assert.equal(fs.existsSync(file), false);
  const expected = b.getCurrentWorkflowUpdatedAt(first.id);
  const created = await manager.create({ ...info, beforeCommit() {
    assert.equal(a.getCurrentWorkflowUpdatedAt(first.id), expected);
  } });
  const replay = await manager.create({ ...info, beforeCommit() {
    assert.fail("a previously staged plan must not revalidate or overwrite");
  } });
  assert.deepEqual(created, replay);
  assert.equal(created.diagnostics.state, "paused");
});
