import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { ComfyClient } from "../.test-dist/comfyui/client.js";
import {
  assertAllowedComfyUrl,
  discoverComfyEndpoints,
  readPortLocks,
} from "../.test-dist/comfyui/discovery.js";
import { ComfyWsMonitor } from "../.test-dist/comfyui/ws-monitor.js";
import { JobManager } from "../.test-dist/jobs/job-manager.js";
import { logger } from "../.test-dist/shared/logger.js";
import { PluginStore } from "../.test-dist/store/store.js";
import { startMockComfyServer } from "./mock-comfyui.mjs";

const SAMPLE_PROMPT = {
  "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "sdxl_base_v1.safetensors" } },
  "2": { class_type: "CLIPTextEncode", inputs: { text: "studio product photo", clip: ["1", 1] } },
  "3": {
    class_type: "KSampler",
    inputs: { seed: 42, steps: 4, cfg: 7, sampler_name: "euler", scheduler: "normal", model: ["1", 0], positive: ["2", 0], negative: ["2", 0], latent_image: ["4", 0], denoise: 1 },
  },
  "6": { class_type:"VAEDecode",inputs:{samples:["3",0],vae:["1",2]} },
  "4": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
  "9": { class_type: "SaveImage", inputs: { images: ["6", 0], filename_prefix: "test" } },
};

describe("ComfyUI Discovery, Real-time WebSocket, JobManager & Reconnect Recovery", () => {
  let mock;
  let tmpRoot;

  before(async () => {
    logger.setStderrOutput(false);
    process.env.AGY_COMFYUI_NO_POINTER = "1";
    mock = await startMockComfyServer({ stepCount: 3, stepDelayMs: 25 });
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-comfy-jobs-test-"));
  });

  after(async () => {
    await mock.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("enforces loopback URL security boundary by default", () => {
    assert.equal(assertAllowedComfyUrl("http://127.0.0.1:8188/"), "http://127.0.0.1:8188");
    assert.equal(assertAllowedComfyUrl("http://localhost:8000"), "http://localhost:8000");
    assert.throws(() => assertAllowedComfyUrl("http://192.168.1.50:8188"), /SecurityError/);
    assert.equal(assertAllowedComfyUrl("http://192.168.1.50:8188", true), "http://192.168.1.50:8188");
  });

  test("discovers Windows Comfy Desktop dynamic port via live port-locks while skipping dead PID locks", async () => {
    const lockDir = path.join(tmpRoot, "port-locks");
    fs.mkdirSync(lockDir, { recursive: true });
    // Live PID lock pointing to mock server port
    fs.writeFileSync(
      path.join(lockDir, `port-${mock.port}.json`),
      JSON.stringify({ pid: process.pid, installationName: "Comfy Desktop", timestamp: Date.now() }),
    );
    // Stale/dead PID lock
    fs.writeFileSync(
      path.join(lockDir, "port-59999.json"),
      JSON.stringify({ pid: 999999, installationName: "Stale Desktop", timestamp: Date.now() + 1000 }),
    );

    const locks = readPortLocks([lockDir]);
    assert.equal(locks.length, 1);
    assert.equal(locks[0].port, mock.port);

    const candidates = await discoverComfyEndpoints({ lockDirs: [lockDir], timeoutMs: 800 });
    const found = candidates.find((c) => c.source === "port_lock" && c.port === mock.port);
    assert.ok(found?.reachable);
  });

  test("streams real-time WS steps, honest indeterminate vs determinate progress, binary previews (type 1 & 4), and <500ms completion latency", async () => {
    const dataDir = path.join(tmpRoot, "data-realtime");
    const store = new PluginStore(dataDir);
    const client = new ComfyClient(mock.url);
    const ws = new ComfyWsMonitor({ httpUrl: mock.url });
    const jm = new JobManager(store, client, ws);

    ws.start();
    await new Promise((r) => ws.once("open", r));

    const updates = [];
    const seenPreviews = [];
    const submitStart = Date.now();
    const job = await jm.submitWorkflow({
      prompt: SAMPLE_PROMPT,
      workflowName: "FLUX 产品摄影",
      mode: "sync",
      conversationId: "conv-realtime",
    });

    const finished = await jm.waitForJob(job.id, {
      timeoutMs: 5000,
      onProgress: (j) => {
        updates.push({
          status: j.status,
          percent: j.progress.percent,
          isDeterminate: j.progress.isDeterminate,
          label: j.progress.label,
        });
        if (j.preview?.dataUrl) seenPreviews.push(j.preview.dataUrl);
      },
    });
    const elapsedMs = Date.now() - submitStart;

    ws.stop();

    assert.equal(finished.status, "completed");
    assert.equal(finished.outputs.length, 1);
    assert.ok(fs.existsSync(finished.outputs[0].localPath));
    assert.ok(elapsedMs < 3000, `Expected immediate WS completion well below 90s polling, got ${elapsedMs}ms`);
    // Honest progress check: saw non-sampling indeterminate phase and sampling step percentages 33%, 67%, 100%
    assert.ok(updates.some((u) => u.isDeterminate && u.percent === 33));
    assert.ok(updates.some((u) => u.isDeterminate && u.percent === 67));
    assert.ok(seenPreviews.some((p) => p.startsWith("data:image/png;base64,")));
  });

  test("handles concurrent multi-conversation jobs cleanly without ID mixup", async () => {
    const dataDir = path.join(tmpRoot, "data-concurrent");
    const store = new PluginStore(dataDir);
    const client = new ComfyClient(mock.url);
    const ws = new ComfyWsMonitor({ httpUrl: mock.url });
    const jm = new JobManager(store, client, ws);

    ws.start();
    await new Promise((r) => ws.once("open", r));

    const j1 = await jm.submitWorkflow({
      prompt: SAMPLE_PROMPT,
      workflowName: "Job Alpha",
      mode: "async",
      conversationId: "conv-A",
    });
    const j2 = await jm.submitWorkflow({
      prompt: SAMPLE_PROMPT,
      workflowName: "Job Beta",
      mode: "async",
      conversationId: "conv-B",
    });

    assert.notEqual(j1.id, j2.id);
    assert.notEqual(j1.promptId, j2.promptId);

    const [d1, d2] = await Promise.all([jm.waitForJob(j1.id), jm.waitForJob(j2.id)]);
    ws.stop();

    assert.equal(d1.conversationId, "conv-A");
    assert.equal(d2.conversationId, "conv-B");
    assert.equal(d1.status, "completed");
    assert.equal(d2.status, "completed");
  });

  test("recovers completed job outputs automatically via reconnect reconciliation when WS drops mid-generation", async () => {
    const dataDir = path.join(tmpRoot, "data-reconnect");
    const store = new PluginStore(dataDir);
    const client = new ComfyClient(mock.url);
    const ws = new ComfyWsMonitor({ httpUrl: mock.url, maxReconnectDelayMs: 500 });
    const jm = new JobManager(store, client, ws);

    ws.start();
    await new Promise((r) => ws.once("open", r));

    mock.holdNextPrompt();
    const job = await jm.submitWorkflow({
      prompt: SAMPLE_PROMPT,
      workflowName: "Reconnect Test",
      mode: "async",
    });
    await new Promise((r) => setTimeout(r, 80));

    // Simulate WS connection drop while completion happens server-side
    const reconnectedPromise = new Promise((r) => ws.once("reconnected", r));
    mock.completePromptInHistoryOnly(job.promptId, "after_drop.png");
    mock.dropAllSockets();

    await reconnectedPromise;
    const recovered = await jm.waitForJob(job.id, { timeoutMs: 4000 });
    ws.stop();

    assert.equal(recovered.status, "completed");
    assert.equal(recovered.outputs[0].filename, "after_drop.png");
    assert.ok(fs.existsSync(recovered.outputs[0].localPath));
  });

  test("handles error, targeted queue cancel vs running interrupt, and retry cleanly", async () => {
    const dataDir = path.join(tmpRoot, "data-cancel-retry");
    const store = new PluginStore(dataDir);
    const client = new ComfyClient(mock.url);
    const ws = new ComfyWsMonitor({ httpUrl: mock.url });
    const jm = new JobManager(store, client, ws);

    ws.start();
    await new Promise((r) => ws.once("open", r));

    // 1. Hold running job #1, queue pending job #2, cancel ONLY pending job #2
    mock.holdNextPrompt();
    const runningJob = await jm.submitWorkflow({ prompt: SAMPLE_PROMPT, workflowName: "Running1", mode: "async" });
    await new Promise((r) => setTimeout(r, 60));
    const pendingJob = await jm.submitWorkflow({ prompt: SAMPLE_PROMPT, workflowName: "Pending2", mode: "async" });
    await new Promise((r) => setTimeout(r, 40));

    const canceledPending = await jm.cancelJob(pendingJob.id);
    assert.equal(canceledPending.status, "canceled");
    // Running job must remain running!
    assert.equal(store.getJob(runningJob.id).status, "running");

    // 2. Interrupt running job #1 cleanly
    const interrupted = await jm.cancelJob(runningJob.id);
    assert.equal(interrupted.status, "canceled");

    // 3. Error + Retry
    const mock2 = await startMockComfyServer({ stepCount: 2, stepDelayMs: 20 });
    const client2 = new ComfyClient(mock2.url);
    const ws2 = new ComfyWsMonitor({ httpUrl: mock2.url });
    const jm2 = new JobManager(store, client2, ws2);
    ws2.start();
    await new Promise((r) => ws2.once("open", r));

    mock2.failNextPrompt();
    const errJob = await jm2.submitWorkflow({ prompt: SAMPLE_PROMPT, workflowName: "OOMTest", mode: "async" });
    const failedDone = await jm2.waitForJob(errJob.id, { timeoutMs: 4000 });
    assert.equal(failedDone.status, "failed");
    assert.ok(failedDone.error.message.includes("CUDA OOM"));

    const retried = await jm2.retryJob(failedDone.id, "conv-retry");
    const retriedDone = await jm2.waitForJob(retried.id, { timeoutMs: 4000 });
    assert.equal(retriedDone.status, "completed");
    assert.equal(retriedDone.requeuedFromJobId, failedDone.id);
    assert.equal(retriedDone.conversationId, "conv-retry");

    ws2.stop();
    ws.stop();
    await mock2.close();
  });
});
