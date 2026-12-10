import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StudioContexts } from "../src/merged/context.ts";
import { PluginStore } from "../src/store/store.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const scope = "external-queue-reconcile-fixture";
const promptId = (id) => `prompt-${id}`;
process.env.AGY_COMFYUI_NO_POINTER = "1";

test("stdio bulk recovery uses one queue snapshot; explicit readback still checks the live queue", { timeout: 12000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bulk-reconcile-"));
  const dataDir = path.join(home, "native");
  const legacyDir = path.join(home, "legacy");
  const metadata = { "antigravity.google/root_conversation_id": scope };
  const requests = [];
  let queue = { queue_running: [], queue_pending: [[9, promptId("pending")]] };
  let completedAfterStale = false;
  const result = { status: { status_str: "success", completed: true }, outputs: { final: { text: "recovered output" } } };
  const device = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    const response = req.method !== "GET" ? undefined
      : req.url === "/system_stats" ? { system: { comfyui_version: "fixture" }, devices: [] }
      : req.url === "/queue" ? queue
      : req.url === `/history/${promptId("completing")}` ? { [promptId("completing")]: result }
      : req.url === `/history/${promptId("missing-a")}` && completedAfterStale ? { [promptId("missing-a")]: result }
      : req.url?.startsWith("/history/") ? {}
      : undefined;
    res.statusCode = response === undefined ? 404 : 200;
    res.end(JSON.stringify(response ?? {}));
  });
  // Keep this fixture HTTP-only. A live WS open independently reconciles jobs.
  device.on("upgrade", (_req, socket) => socket.destroy());
  const client = new Client({ name: "bulk queue reconciliation fixture", version: "1" });
  t.after(async () => {
    await client.close();
    const closing = new Promise((resolve) => device.close(resolve));
    device.closeAllConnections();
    await closing;
    fs.rmSync(home, { recursive: true, force: true });
  });
  await new Promise((resolve) => device.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${device.address().port}`;
  const store = new PluginStore(dataDir);
  store.updateSettings({ comfyUrl: endpoint, autoDetect: false });
  const { contextId } = await new StudioContexts(legacyDir, { nativeHost: true }).resolve({ _meta: metadata });
  for (const id of ["missing-a", "missing-b", "completing", "pending"]) {
    store.saveJob({
      id, origin: "external", comfyUrl: endpoint, promptId: promptId(id), clientId: "fixture",
      studioScope: contextId, status: "queued", mode: "async", workflowName: "Fixture", outputs: [],
      createdAt: new Date().toISOString(), progress: { percent: null, isDeterminate: false, label: "queued" },
    });
  }

  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.join(root, "dist", "mcp-server.mjs")],
    cwd: root, stderr: "pipe",
    env: { HOME: home, USERPROFILE: home, AGY_COMFY_HOME: legacyDir, AGY_COMFYUI_NATIVE_HOST: "1",
      AGY_COMFYUI_DATA_DIR: dataDir, AGY_COMFYUI_NO_POINTER: "1", AGY_COMFYUI_PREFLIGHT: "1" },
  });
  transport.stderr?.resume();
  await client.connect(transport);
  const call = async (name, args) => {
    const response = await client.callTool({ name: `comfyui_${name}`, arguments: args, _meta: metadata });
    assert.ok(!response.isError, response.content[0]?.text);
    return response.structuredContent ?? JSON.parse(response.content[0].text);
  };

  assert.equal((await call("connect", { url: endpoint, autoDetect: false })).connected, true);
  assert.deepEqual(requests.splice(0).sort(), [
    "GET /system_stats", "GET /queue",
    ...["missing-a", "missing-b", "completing"].map((id) => `GET /history/${promptId(id)}`),
  ].sort());
  store.syncIfModifiedExternally();
  assert.equal(store.getJob("completing").status, "completed");
  assert.equal(store.getJob("completing").textOutputs[0].text, "recovered output");
  assert.equal(store.getJob("pending").progress.queuePosition, 1);
  assert.equal(store.getJob("missing-a").status, "queued", "absence is not evidence of cancellation or failure");

  queue = { ...queue, queue_running: [[10, promptId("missing-a")]] };
  const { job } = await call("get_job", { jobId: "missing-a", reconcile: true });
  assert.equal(job.status, "running");
  assert.deepEqual(requests, [`GET /history/${promptId("missing-a")}`, "GET /queue"]);  requests.length = 0;

  // One device prompt never moves back to pending after it starts.
  queue = { queue_running: [], queue_pending: [[10, promptId("missing-a")], [11, promptId("pending")]] };
  const stale = await call("get_job", { jobId: "missing-a", reconcile: true });
  assert.equal(stale.job.status, "running");
  assert.equal(stale.job.startedAt, job.startedAt);
  assert.deepEqual(stale.job.progress, job.progress, "a stale heap row cannot replace running progress with rank");
  assert.deepEqual(stale.readback, { status: "inconclusive", reason: "stale_pending_after_start", endpoint });
  assert.deepEqual(requests.splice(0), [`GET /history/${promptId("missing-a")}`, "GET /queue"]);

  // The bulk sweep starts with the queue; it must not let that stale
  // row suppress exact terminal history or repeat the submission.
  completedAfterStale = true;
  assert.equal((await call("connect", { url: endpoint, autoDetect: false })).connected, true);
  assert.deepEqual(requests.splice(0).sort(), [
    "GET /system_stats", "GET /queue", `GET /history/${promptId("missing-a")}`, `GET /history/${promptId("missing-b")}`,
  ].sort());
  store.syncIfModifiedExternally();
  assert.equal(store.getJob("missing-a").status, "completed");
  assert.equal(store.getJob("missing-a").textOutputs[0].text, "recovered output");
});
