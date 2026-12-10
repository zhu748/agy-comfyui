import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { PluginStore } from "../.test-dist/store/store.js";
import { ComfyClient } from "../.test-dist/comfyui/client.js";
import { ComfyWsMonitor } from "../.test-dist/comfyui/ws-monitor.js";
import { JobManager } from "../.test-dist/jobs/job-manager.js";
import {
  issueNativeReceipt,
  readNativeCompletion,
  getNativeMedia,
  getNativeOutputs,
  getNativePreview,
  nativeOutputPath,
  forgetNativeAsset,
} from "../.test-dist/merged/receipts.js";
import { startMockComfyServer, TINY_PNG } from "./mock-comfyui.mjs";
process.env.AGY_COMFYUI_NO_POINTER = "1";
function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agy-native-receipts-")),
    old = process.env.AGY_COMFY_HOME;
  process.env.AGY_COMFY_HOME = path.join(base, "private");
  t.after(() => {
    if (old === undefined) delete process.env.AGY_COMFY_HOME;
    else process.env.AGY_COMFY_HOME = old;
    fs.rmSync(base, { recursive: true, force: true });
  });
  const store = new PluginStore(path.join(base, "github"));
  return { base, store };
}
const scoped = { contextId: "c:tracked-A", conversationId: "chat-A" },
  wrong = { contextId: "c:tracked-B", conversationId: "chat-A" };
async function sample(t) {
  const { base, store } = setup(t),
    mock = await startMockComfyServer({ stepCount: 3, stepDelayMs: 20 }),
    client = new ComfyClient(mock.url),
    ws = new ComfyWsMonitor({ httpUrl: mock.url }),
    jm = new JobManager(store, client, ws);
  t.after(async () => {
    ws.stop();
    await mock.close();
  });
  const j = await jm.submitWorkflow({
    prompt: {
      1: { class_type: "LoadImage", inputs: { image: "example.png" } },
      2: {
        class_type: "SaveImage",
        inputs: {
          images: ["1", 0],
          filename_prefix: "unique-sensitive-prompt",
        },
      },
    },
    studioScope: scoped.contextId,
    conversationId: "chat-A",
    workflowName: "sensitive-workflow-name",
    mode: "async",
  });
  const done = await jm.waitForJob(j.id, { timeoutMs: 2500 });
  assert.equal(done.studioScope, scoped.contextId);
  assert.equal(done.status, "completed");
  return { base, store, done };
}
test("ordinary native HTTP/WS job: origin-checked terminal receipt redeems one job across restart, optional real inline image, no prompts, local paths or write capability", async (t) => {
  const { base, store, done } = await sample(t);
  await assert.rejects(issueNativeReceipt(store, done.id, wrong), /权限/); // matching chat label is not a substitute for a native context
  const grant = await issueNativeReceipt(store, done.id, scoped);
  assert.match(grant.receipt, /^[0-9a-f]{48}$/);
  const reopened = new PluginStore(store.paths.dataDir);
  reopened.pruneOldJobs(0);
  assert.equal(
    (await readNativeCompletion(reopened, grant.receipt)).job.nativeStatus,
    "completed",
  );
  const value = await readNativeCompletion(reopened, grant.receipt, true);
  assert.deepEqual(Buffer.from(value._image.data, "base64"), TINY_PNG);
  const meta = JSON.stringify(value.job);
  for (const privateText of [
    base,
    done.outputs[0].filename,
    "chat-A",
    scoped.contextId,
    "sensitive",
    "promptGraph",
    "localPath",
  ])
    assert.ok(!meta.includes(privateText));
  assert.equal(await readNativeCompletion(reopened, "1".repeat(48)), null);
  await assert.rejects(
    getNativeOutputs(reopened, done.id, grant.receipt),
    /权限/,
  );
  assert.equal(
    (await readNativeCompletion(reopened, grant.receipt))._image,
    undefined,
  );
});
test("legacy native job without studioScope requires the exact trusted originating chat; no receipts for ownerless or pending jobs; expired receipt never redeems", async (t) => {
  const { store } = setup(t);
  const j = {
    id: "job_old",
    promptId: "legacy-prompt",
    workflowName: "old",
    mode: "async",
    clientId: "old",
    createdAt: new Date().toISOString(),
    outputs: [],
    progress: { label: "", percent: null, isDeterminate: false },
    status: "failed",
    conversationId: "old-chat",
  };
  store.saveJob(j);
  await assert.rejects(issueNativeReceipt(store, j.id, scoped), /权限/);
  const tok = await issueNativeReceipt(store, j.id, {
    conversationId: "old-chat",
  });
  assert.equal(
    (await readNativeCompletion(store, tok.receipt)).job.status,
    "failed",
  );
  store.saveJob({ ...j, id: "job_none", conversationId: undefined });
  await assert.rejects(issueNativeReceipt(store, "job_none", {}), /权限/);
  store.saveJob({
    ...j,
    id: "job_active",
    status: "running",
    studioScope: scoped.contextId,
  });
  await assert.rejects(issueNativeReceipt(store, "job_active", scoped), /终态/);
  const hash = (v) => createHash("sha256").update(v).digest("hex");
  const f = path.join(
    process.env.AGY_COMFY_HOME,
    "operator",
    "native-receipts-v1",
    hash(path.resolve(store.paths.dataDir)),
    "r-" + hash(tok.receipt) + ".json",
  );
  const record = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.ok(!JSON.stringify(record).includes(tok.receipt));
  record.expiresAt = Date.now() - 1;
  fs.writeFileSync(f, JSON.stringify(record));
  await assert.rejects(readNativeCompletion(store, tok.receipt), /过期/);
});
test("ordinary native output/preview supports consistent bounded chunks; forget requires exact originating context + confirmation, preserves actual archive bytes", async (t) => {
  const { store, done } = await sample(t);
  const g = await issueNativeReceipt(store, done.id, scoped);
  const outputs = await getNativeOutputs(store, done.id, scoped, {
    includeImage: true,
  });
  assert.equal(outputs.outputs.length, 1);
  assert.deepEqual(Buffer.from(outputs._image.data, "base64"), TINY_PNG);
  const id = outputs.outputs[0].id,
    chunks = [];
  let mediaRevision;
  for (let offset = 0; offset !== undefined; ) {
    const a = await getNativeMedia(store, done.id, scoped, {
      outputId: id,
      offset,
      limit: 17,
      mediaRevision,
    });
    mediaRevision ??= a.mediaRevision;
    assert.match(mediaRevision,/^[0-9a-f]{64}$/);
    assert.equal(a.mediaRevision,mediaRevision);
    chunks.push(Buffer.from(a.data, "base64"));
    offset = a.nextOffset;
  }
  assert.deepEqual(Buffer.concat(chunks), TINY_PNG);
  const first = getNativePreview(store, done.id, scoped, { limit: 13 });
  assert.equal(first.nextOffset, 13);
  const rest = getNativePreview(store, done.id, scoped, {
    frameId: first.frameId,
    offset: 13,
  });
  assert.deepEqual(
    Buffer.concat([
      Buffer.from(first.data, "base64"),
      Buffer.from(rest.data, "base64"),
    ]),
    TINY_PNG,
  );
  await assert.rejects(
    getNativeMedia(store, done.id, wrong, { outputId: id }),
    /权限/,
  );
  assert.throws(
    () => getNativePreview(store, done.id, wrong, { frameId: first.frameId }),
    /权限/,
  );
  assert.throws(
    () =>
      forgetNativeAsset(store, done.id, scoped, {
        outputId: id,
        confirm: false,
      }),
    /确认/,
  );
  const filename = (
    await nativeOutputPath(store, done.id, scoped, { outputId: id })
  ).path;
  assert.equal(
    forgetNativeAsset(store, done.id, scoped, { outputId: id, confirm: true })
      .deletedFile,
    false,
  );
  assert.deepEqual(fs.readFileSync(filename), TINY_PNG);
  assert.deepEqual(
    (await getNativeOutputs(store, done.id, scoped)).outputs,
    [],
  );
  assert.equal(
    (await readNativeCompletion(store, g.receipt, true))._image,
    undefined,
  );
});

test("archive continuation rejects a replacement of the same length", async t => {
  const {store,done} = await sample(t);
  const output = done.outputs[0];
  const first = await getNativeMedia(store,done.id,scoped,{outputId:output.id,limit:17});
  const replacement = output.localPath+'.replacement';
  fs.writeFileSync(replacement,Buffer.alloc(first.total,7));
  fs.renameSync(replacement,output.localPath);
  await assert.rejects(getNativeMedia(store,done.id,scoped,{
    outputId:output.id,offset:first.nextOffset,limit:17,mediaRevision:first.mediaRevision,
  }),/归档媒体版本已变化/);
  const reopened = await getNativeMedia(store,done.id,scoped,{outputId:output.id,limit:17});
  assert.equal(reopened.total,first.total);
  assert.notEqual(reopened.mediaRevision,first.mediaRevision);
});
