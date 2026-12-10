// Scope: ordinary native engine on an actual loopback HTTP+WS mock; not Windows/real GPU.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, until, snooze } from "./scoped/engine/mock.mjs";
import { ComfyClient } from "../.test-dist/comfyui/client.js";
import { ComfyWsMonitor } from "../.test-dist/comfyui/ws-monitor.js";
import {
  JobManager,
  extractMediaRefsFromOutputMap,
} from "../.test-dist/jobs/job-manager.js";
import { PluginStore } from "../.test-dist/store/store.js";
import { getNativeMedia } from "../.test-dist/merged/receipts.js";
process.env.AGY_COMFYUI_NO_POINTER = "1";
const catalog = {
  EmptyImage: {
    input: {
      required: {
        width: ["INT"],
        height: ["INT"],
        batch_size: ["INT"],
        color: ["INT"],
      },
    },
    output: ["IMAGE"],
    python_module: "nodes",
  },
  SaveImage: {
    input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } },
    output: [],
    python_module: "nodes",
    output_node: true,
  },
};
const graph = {
  a: {
    class_type: "EmptyImage",
    inputs: { width: 64, height: 64, color: 1, batch_size: 1 },
  },
  b: {
    class_type: "SaveImage",
    inputs: { images: ["a", 0], filename_prefix: "native" },
  },
};
async function setup(t, opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-021-native-"));
  const m = await mock({ objectInfo: catalog, ...opts }),
    store = new PluginStore(home),
    client = new ComfyClient(m.base),
    ws = new ComfyWsMonitor({ httpUrl: m.base }),
    jm = new JobManager(store, client, ws);
  store.updateSettings({ comfyUrl: m.base });
  t.after(async () => {
    ws.stop();
    await m.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });
  return {
    m,
    jm,
    store,
    client,
    ws,
    run: () =>
      jm.submitWorkflow({
        prompt: graph,
        workflowName: "small local graph",
        mode: "async",
        studioScope: "my-context",
      }),
  };
}
test("two legacy server-assigned IDs finish before HTTP acknowledgments disappear: evidence recovers each owning context and output, no duplicate/no global history scan", async (t) => {
  const { m, store, jm } = await setup(t, {
    legacyIds: true,
    onSubmit: async (s, id, d, req) => {
      s.event(id, "execution_start");
      s.event(id, "progress", { node: "a", max: 8, value: 3 });
      const filename = d.prompt.b.inputs.filename_prefix + ".png";
      s.finish(id, {
        outputs: {
          b: { files: [{ filename, subfolder: "", type: "output" }] },
        },
      });
      await snooze(40);
      req.socket.destroy();
    },
  });
  const submit = (name) =>
    jm.submitWorkflow({
      prompt: {
        ...graph,
        b: { ...graph.b, inputs: { ...graph.b.inputs, filename_prefix: name } },
      },
      workflowName: name,
      mode: "async",
      studioScope: name,
    });
  const [one, two] = await Promise.all([submit("one"), submit("two")]);
  await until(
    () => [one, two].every((j) => store.getJob(j.id).status === "completed"),
    5500,
  );
  for (const [j, name] of [
    [one, "one"],
    [two, "two"],
  ]) {
    const done = store.getJob(j.id),
      post = m.posts.find((p) => p.extra_data.agy_job_id === j.id);
    assert.equal(done.studioScope, name);
    assert.equal(done.promptId, post.id);
    assert.equal(done.outputs[0].filename, name + ".png");
    assert.ok(!done.pendingPromptAck);
  }
  assert.notEqual(store.getJob(one.id).promptId, store.getJob(two.id).promptId);
  assert.equal(m.posts.length, 2);
  assert.ok(!m.requests.includes("GET /history"));
});
test("uncertain submission never adopts a queue/history candidate with a different original client marker", async (t) => {
  const { m, run, store, jm } = await setup(t, {
    legacyIds: true,
    onSubmit: async (s, id, d, req) => {
      s.event(id, "execution_start");
      s.finish(id);
      s.history.get(id).prompt[3].client_id = "another-plugin";
      await snooze(30);
      req.socket.destroy();
    },
  });
  const j = await run();
  await jm.reconcileSingleJob(j.id);
  const result = store.getJob(j.id);
  assert.notEqual(result.promptId, m.posts[0].id);
  assert.equal(result.status, "unresolved");
  assert.equal(store.listAssets().length, 0);
  assert.equal(m.posts.length, 1);
});
test("running individual cancel refuses unavailable targeting on old devices, never calls global interrupt", async (t) => {
  const { m, run, jm, store } = await setup(t, { noTargetCancel: true });
  const j = await run();
  m.event(j.promptId, "execution_start");
  await until(() => store.getJob(j.id).status === "running");
  await assert.rejects(jm.cancelJob(j.id), /未调用全局中断/);
  assert.ok(m.requests.includes("POST /api/jobs/" + j.promptId + "/cancel"));
  assert.ok(!m.requests.includes("POST /interrupt"));
  assert.equal(store.getJob(j.id).status, "running");
});
test("mixed extension output collections keep recognized video/audio/image, normalized duplicates retain all node IDs; unavailable local copy falls back to verified, same-device byte ranges", async (t) => {
  const bytes = Buffer.alloc(120000, 7);
  const { m, run, jm, store, client } = await setup(t, {
    onView: (req, res, url) => {
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      if (!range || url.searchParams.get("filename") !== "clip.mkv") return false;
      const start = Number(range[1]), end = Math.min(Number(range[2]), bytes.length - 1);
      res.writeHead(206, {
        etag: '"fixture-clip-v1"',
        "content-range": `bytes ${start}-${end}/${bytes.length}`,
        "content-length": end - start + 1,
      });
      res.end(bytes.subarray(start, end + 1));
      return true;
    },
  });
  const out = (filename, subfolder = "") => ({
    filename,
    subfolder,
    type: "output",
  });
  const outputs = {
    x: {
      customMedia: [
        out("clip.mkv", "batch/output"),
        out("track.m4a"),
        out("more.opus"),
        out("poster.avif"),
        out("notes.txt"),
      ],
    },
    y: { video_files: [out("clip.mkv", "batch\\output")] },
  };
  const all = extractMediaRefsFromOutputMap(outputs);
  assert.deepEqual(
    all.map((o) => o.kind),
    ["video", "audio", "audio", "image"],
  );
  assert.deepEqual(all[0].nodeIds, ["x", "y"]);
  m.media.set("clip.mkv", bytes);
  client.streamMedia = async () => {
    throw Error("local archive temporarily unavailable");
  };
  const j = await run();
  m.finish(j.promptId, { outputs });
  const done = await jm.waitForJob(j.id, { timeoutMs: 2200 });
  assert.equal(done.outputs.length, 4);
  assert.ok(done.outputs.every((output) => !output.localPath));
  const id = done.outputs[0].id;
  await assert.rejects(
    getNativeMedia(store, j.id, "different-context", {
      outputId: id,
      offset: 0,
      limit: 112,
    }),
    /权限/,
  );
  const head = await getNativeMedia(store, j.id, "my-context", {
    outputId: id, limit: 100,
  });
  assert.match(head.mediaRevision, /^[a-f0-9]{64}$/);
  const b = await getNativeMedia(store, j.id, "my-context", {
    outputId: id,
    offset: head.nextOffset,
    limit: 10000,
    mediaRevision: head.mediaRevision,
  });
  assert.equal(b.total, bytes.length);
  assert.equal(b.offset, 100);
  assert.equal(b.nextOffset, 10100);
  assert.equal(b.mime, "video/x-matroska");
  assert.deepEqual(Buffer.from(b.data, "base64"), bytes.subarray(100, 10100));
  m.history.get(j.promptId).outputs = {};
  await assert.rejects(
    getNativeMedia(store, j.id, "my-context", { outputId: id, limit: 10 }),
    /未确认/,
  );
  store.updateSettings({ comfyUrl: "http://127.0.0.1:1" });
  await assert.rejects(
    getNativeMedia(store, j.id, "my-context", { outputId: id, limit: 10 }),
    /原本机设备/,
  );
});

test("device WS positively confirms our preassigned ID despite dropped HTTP acknowledgement", async (t) => {
  const { m, run, store } = await setup(t, {
    onSubmit: async (s, id, d, req) => {
      s.event(id, "execution_start");
      s.event(id, "progress", { node: "a", max: 8, value: 5 });
      await snooze(45);
      req.socket.destroy();
    },
  });
  const first = await run();
  assert.equal(first.status, "running");
  assert.equal(first.promptId, m.posts[0].id);
  assert.equal(first.pendingPromptAck, undefined);
  assert.equal(first.progress.step, 5);
  m.finish(first.promptId);
  await until(() => store.getJob(first.id).status === "completed");
  assert.equal(m.posts.length, 1);
});

test("restart recovers exact completed ID without socket history, migrates only legacy lost acknowledgements, expires orphaned pre-POST reservation as unresolved without submitting", async (t) => {
  const { m, jm, store, run } = await setup(t);
  const accepted = await run();
  // Simulate a process restart state using the on-disk schema (0.2.0 had no pendingPromptAck).
  const old = JSON.parse(fs.readFileSync(store.paths.storeFile, "utf8"));
  const stale = () => new Date(Date.now() - 600000).toISOString();
  const make = (id, promptId, label, extra = {}) => ({
    ...old.jobs[accepted.id],
    id,
    promptId,
    status: "queued",
    createdAt: stale(),
    progress: { ...accepted.progress, label },
    ...extra,
  });
  old.jobs.lost = make(
    "lost",
    "client-minted-known",
    "提交回执不确定，请按本任务 ID 恢复，勿重复提交",
  );
  old.jobs.orphan = make("orphan", "not-posted", "排队中", {
    pendingPromptAck: true,
  });
  old.jobs.ordinary = make("ordinary", "old-posted", "排队中");
  fs.writeFileSync(store.paths.storeFile, JSON.stringify(old), "utf8");
  store.load();
  assert.equal(store.getJob("lost").status, "unresolved");
  assert.equal(store.getJob("ordinary").pendingPromptAck, undefined);
  m.history.set("client-minted-known", {
    prompt: [
      0,
      "client-minted-known",
      {},
      { client_id: accepted.clientId, agy_job_id: "lost" },
    ],
    status: { completed: true, status_str: "success" },
    outputs: {},
  });
  await jm.reconcileActiveJobs();
  await until(
    () =>
      store.getJob("lost").status === "completed" &&
      store.getJob("orphan").pendingAckSearchStoppedAt,
  );
  const orphan = store.getJob("orphan");
  assert.equal(orphan.status, "unresolved");
  assert.match(orphan.progress.label, /已停止/);
  assert.equal(store.getJob("lost").pendingPromptAck, undefined);
  const reads = m.requests.filter(
    (x) => x === "GET /history/not-posted",
  ).length;
  await jm.reconcileActiveJobs();
  await snooze(50);
  assert.equal(
    m.requests.filter((x) => x === "GET /history/not-posted").length,
    reads,
  );
  assert.equal(m.posts.length, 1);
});
