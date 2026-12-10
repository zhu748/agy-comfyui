import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ComfyClient } from "../src/comfyui/client.ts";
import { ComfyWsMonitor } from "../src/comfyui/ws-monitor.ts";
import { JobManager, extractMediaRefsFromOutputMap } from "../src/jobs/job-manager.ts";
import { listTextOutputNodes } from "../src/shared/text-output.ts";
import { PluginStore } from "../src/store/store.ts";
import { mock, until } from "./scoped/engine/mock.mjs";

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

async function fixture(t, deviceOptions = {}) {
  process.env.AGY_COMFYUI_NO_POINTER = "1";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-text-r9-"));
  const device = await mock({ objectInfo: catalog, ...deviceOptions });
  const store = new PluginStore(dir);
  const client = new ComfyClient(device.base);
  const ws = new ComfyWsMonitor({ httpUrl: device.base });
  const jobs = new JobManager(store, client, ws);
  t.after(async () => { ws.stop(); await device.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await ws.ready();
  const run = () => jobs.submitWorkflow({ prompt: graph, workflowName: "text fixture", mode: "async", studioScope: "text-studio", noticePlan: null });
  const read = (job) => store.getJob(job.id);
  function binary(job, node, text, explicitPromptId) {
    const id = Buffer.from(node, "utf8");
    const header = Buffer.alloc(8);
    header.writeUInt32BE(3);
    header.writeUInt32BE(id.length, 4);
    const socket = device.sockets.get(device.posts.find(p => p.id === job.promptId).client_id);
    const body = [header.subarray(4), id, Buffer.from(text, "utf8")];
    if (explicitPromptId !== undefined) {
      const prompt = Buffer.from(explicitPromptId, "utf8");
      const length = Buffer.alloc(4);
      length.writeUInt32BE(prompt.length);
      body.unshift(length, prompt);
    }
    socket.send(Buffer.concat([header.subarray(0, 4), ...body]));
  }
  async function emit(job, type, data) {
    const received = once(ws, type);
    device.event(job.promptId, type, data);
    await received;
  }
  return { client, device, dir, jobs, ws, store, run, read, binary, emit };
}

test("real binary WS and terminal HTTP history retain bounded text without downgrading identical or older evidence", async t => {
  const f = await fixture(t);
  const job = await f.run();
  await f.emit(job, "execution_start");
  const prefix = "日".repeat(8191);
  f.binary(job, "binary", prefix + "😀" + "末".repeat(200));
  await until(() => f.read(job).textOutputs?.some(r => r.nodeId === "binary"));
  const first = f.read(job).textOutputs[0];
  assert.equal(first.text, prefix);
  assert.equal(first.completeness, "truncated");
  assert.equal(first.sourceUnits, undefined, "did not decode/count the undisclosed byte suffix");
  assert.equal(f.read(job).status, "running", "text receipt is not a terminal event");

  await f.emit(job, "executed", { node: "lines", output: { text: ["first", "", "last"] } });
  const lines = f.read(job).textOutputs.find(r => r.nodeId === "lines");
  const revision = f.read(job).revision;
  await f.emit(job, "executed", { node: "lines", output: { text: ["first", "", "last"] } });
  assert.equal(f.read(job).revision, revision, "exact live replay doesn't rewrite the local job");
  await f.emit(job, "executed", { node: "conflict", output: { text: "newer live observation" } });
  f.device.finish(job.promptId, {
    outputs: {
      binary: { text: prefix },
      lines: { text: ["first"] },
      conflict: { text: "different earlier observation" },
      big: { text: ["z".repeat(8192), "tail".repeat(64_000)] },
      image: { images: [{ filename: "with-text.png", subfolder: "", type: "output" }] },
    },
  });
  const end = await f.jobs.waitForJob(job.id, { timeoutMs: 4000 });
  assert.equal(end.status, "completed");
  const views = new Map(end.textOutputs.map(r => [r.nodeId, r]));
  assert.equal(views.get("binary").completeness, "truncated");
  assert.equal(views.get("binary").sourceUnits, undefined);
  assert.deepEqual(views.get("lines"), lines);
  assert.equal(views.get("lines").text, "first\n\nlast");
  assert.equal(views.get("conflict").text, "newer live observation");
  assert.equal(views.get("conflict").conflictingSnapshot, true);
  assert.equal(views.get("big").text.length, 8192);
  assert.equal(views.get("big").completeness, "truncated");
  assert.deepEqual(new PluginStore(f.dir).getJob(job.id).textOutputs, end.textOutputs);
  assert.ok(f.device.requests.includes("GET /history/" + job.promptId));
  assert.equal(f.device.posts.length, 1);

  f.store.pruneOldJobs(0);
  const archived = new PluginStore(f.dir).getJob(job.id);
  assert.equal(archived.archiveIndexOnly, true);
  assert.equal(archived.textOutputs, undefined);
  assert.deepEqual(new Set(archived.textRetention.evictedNodeIds), new Set(["binary", "lines", "conflict", "big"]));
});

test("WS text retention records at most twenty nodes and bounded evidence for previously discarded IDs", async t => {
  const f = await fixture(t);
  const job = await f.run();
  await f.emit(job, "execution_start");
  for (let n = 0; n < 42; n++)
    f.device.event(job.promptId, "executed", { node: "n" + n, output: { text: ["generated " + n] } });
  await until(() => f.read(job).textOutputs?.some(r => r.nodeId === "n41"));
  const live = f.read(job);
  assert.equal(live.textOutputs.length, 20);
  assert.equal(live.textRetention.evictedNodeIds.length, 20);
  assert.equal(live.textRetention.olderEvictions, true);
  assert.ok(!live.textRetention.evictedNodeIds.includes("n0"));
  assert.ok(live.textRetention.evictedNodeIds.includes("n21"));
  const outputs = Object.fromEntries(Array.from({ length: 42 }, (_, n) => ["n" + n, { text: ["generated " + n] }]));
  f.device.finish(job.promptId, { outputs });
  const end = await f.jobs.waitForJob(job.id, { timeoutMs: 4000 });
  assert.deepEqual(end.textOutputs.map(r => r.nodeId), live.textOutputs.map(r => r.nodeId),
    "replaying older history doesn't evict current live observations");
  assert.equal(end.textRetention.olderEvictions, true);
});

test("a stale progress writer does not erase newly captured text and legacy records remain of unknown completeness", async t => {
  const f = await fixture(t);
  const job = await f.run();
  const writer = new PluginStore(f.dir);
  const old = writer.getJob(job.id);
  writer.saveJob({ ...old, textRetention: undefined, textOutputs: [{ nodeId: "old.1", text: "old capture", updatedAt: old.createdAt }] });
  const stale = writer.getJob(job.id);
  await f.emit(job, "executed", { node: "fresh", output: { text: "new observation" } });
  writer.saveJob({ ...stale, progress: { ...stale.progress, label: "concurrent tick" } });
  const reopened = new PluginStore(f.dir).getJob(job.id);
  assert.equal(reopened.textRetention.legacyUnknown, true);
  const nodes = listTextOutputNodes(job.id, reopened.textOutputs);
  assert.equal(nodes.find(r => r.nodeId === "old.1").completeness, "unknown_legacy");
  assert.equal(nodes.find(r => r.nodeId === "fresh").completeness, "complete");
});

test("unattributed binary text with two active prompts never reaches either job", async t => {
  const f = await fixture(t);
  const a = await f.run();
  const b = await f.run();
  await f.emit(a, "execution_start");
  await f.emit(b, "execution_start");
  f.binary(b, "private-output", "unassigned");
  await f.emit(b, "executed", { node: "explicit", output: { text: "known prompt" } });
  assert.equal(f.read(a).textOutputs, undefined);
  assert.deepEqual(f.read(b).textOutputs.map(x => x.nodeId), ["explicit"]);
});

test("negotiated progress text uses its explicit prompt ID during overlapping executions", async t => {
  const f = await fixture(t);
  const a = await f.run();
  const b = await f.run();
  await until(() => f.device.flags[0]?.data.supports_progress_text_metadata);
  await f.emit(a, "execution_start");
  f.binary(b, "before-handshake", "queued prefixed frame", b.promptId);
  await f.emit(a, "feature_flags", { supports_progress_text_metadata: true });
  assert.equal(f.read(a).textOutputs, undefined);
  await f.emit(b, "execution_start");
  f.binary(b, "wrong-prompt", "belongs elsewhere", "outside-the-studio");
  f.binary(b, "missing-prompt", "cannot be associated", "");
  f.binary(b, "selected-node", "专属于第二项", b.promptId);
  await until(() => f.read(b).textOutputs?.length);
  assert.equal(f.read(a).textOutputs, undefined);
  assert.deepEqual(f.read(b).textOutputs.map(({ nodeId, text }) => ({ nodeId, text })), [
    { nodeId: "selected-node", text: "专属于第二项" },
  ]);
});

test("a bounded pre-ACK text observation follows its legacy server ID only after association", async t => {
  let observed;
  const f = await fixture(t, {
    legacyIds: true,
    async onSubmit(device, id) {
      device.event(id, "execution_start");
      device.event(id, "executed", { node: "early.1", output: { text: ["retained before the HTTP acknowledgment"] } });
      await observed;
    },
  });
  observed = once(f.ws, "executed");
  const job = await f.run();
  assert.equal(job.promptId, f.device.posts[0].id);
  assert.notEqual(job.promptId, f.device.posts[0].prompt_id);
  assert.equal(job.status, "running");
  assert.equal(job.textOutputs[0].nodeId, "early.1");
  assert.equal(job.textOutputs[0].text, "retained before the HTTP acknowledgment");
  assert.equal(f.device.posts.length, 1);
});

test("exact error history captures partial text but preserves failed status and the newer live capture", async t => {
  const f = await fixture(t);
  const job = await f.run();
  await f.emit(job, "executed", { node: "same", output: { text: "live answer with details" } });
  f.device.finish(job.promptId, { notify: false, status: "error", outputs: {
    same: { text: "live answer" }, partial: { text: "partial output before the failure" },
  } });
  await f.jobs.reconcileSingleJob(job.id);
  const failed = f.read(job);
  assert.equal(failed.status, "failed");
  assert.equal(failed.textOutputs.find(x => x.nodeId === "same").text, "live answer with details");
  assert.equal(failed.textOutputs.find(x => x.nodeId === "partial").source, "history");
});

test("media discovery never scans a text array as a candidate file collection", () => {
  const text = ["plain output"];
  Object.defineProperty(text, 1, { get() { assert.fail("text is not a media collection"); } });
  assert.deepEqual(extractMediaRefsFromOutputMap({ 1: { text } }), []);
});
