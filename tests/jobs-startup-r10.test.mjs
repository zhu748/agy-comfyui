import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocketServer } from "ws";
import { PluginStore } from "../src/store/store.ts";

const pid = "saved-job-on-original-device";
const id = "persisted";
const root = fileURLToPath(new URL("..", import.meta.url));
const json = (res, payload, status = 200) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
};

async function fixture(t, restored) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-native-startup-r10-"));
  process.env.AGY_COMFYUI_NO_POINTER = "1";
  const dir = path.join(home, "native");
  const store = new PluginStore(dir);
  let queueReads = 0;
  let historyReads = 0;
  let allowWs = !restored;
  const queueEntered = Promise.withResolvers();
  const releaseQueue = Promise.withResolvers();
  const deniedWs = Promise.withResolvers();
  const connected = Promise.withResolvers();
  const requests = [];
  const device = createServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.url === "/queue" && req.method === "GET") {
      if (++queueReads === 1 && restored) {
        queueEntered.resolve();
        await releaseQueue.promise;
        return json(res, { error: "starting" }, 503);
      }
      return json(res, { queue_running: [], queue_pending: [] });
    }
    if (req.url === "/history/" + pid && req.method === "GET") {
      // Let the pre-open scan's exact-history fallback fail too. Otherwise
      // the startup scan recovers the job and masks a broken first-open retry.
      if (++historyReads === 1 && restored) return json(res, { error: "starting" }, 503);
      return json(res, { [pid]: {
        status: { status_str: "success", completed: true },
        outputs: { final: { text: "completed before plugin startup" } },
      } });
    }
    json(res, {}, 404);
  });
  const wss = new WebSocketServer({ server: device, path: "/ws", verifyClient() {
    if (!allowWs) deniedWs.resolve();
    return allowWs;
  } });
  wss.on("connection", socket => {
    socket.on("message", bytes => {
      if (JSON.parse(bytes.toString("utf8")).type === "feature_flags") connected.resolve();
    });
    socket.send(JSON.stringify({ type: "status", data: { status: { exec_info: { queue_remaining: 0 } } } }));
  });
  await new Promise(resolve => device.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${device.address().port}`;
  store.updateSettings({ comfyUrl: endpoint, autoDetect: false });
  if (restored) store.saveJob({
    id, promptId: pid, clientId: "prior-runtime", comfyUrl: endpoint, studioScope: "fixture",
    status: "running", mode: "async", workflowName: "saved work", outputs: [],
    createdAt: new Date().toISOString(), progress: { percent: null, isDeterminate: false, label: "running" },
  });
  const client = new Client({ name: "native startup recovery fixture", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", path.join(root, "src", "mcp", "server.ts")],
    cwd: root,
    stderr: "pipe",
    env: { HOME: home, USERPROFILE: home, AGY_COMFY_HOME: path.join(home, "legacy"),
      AGY_COMFYUI_DATA_DIR: dir, AGY_COMFYUI_NO_POINTER: "1", AGY_COMFYUI_PREFLIGHT: "0" },
  });
  transport.stderr?.resume();
  t.after(async () => {
    releaseQueue.resolve();
    await client.close();
    for (const socket of wss.clients) socket.terminate();
    const stopped = new Promise(resolve => device.close(resolve));
    device.closeAllConnections();
    await stopped;
    await new Promise(resolve => wss.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });
  await client.connect(transport);
  return { store, requests, connected: connected.promise, queueEntered: queueEntered.promise,
    deniedWs: deniedWs.promise, allow() { allowWs = true; }, release() { releaseQueue.resolve(); } };
}

test("stdio first WebSocket open recovers stored native work even if the startup scan was still failing", { timeout: 8000 }, async t => {
  const f = await fixture(t, true);
  await Promise.all([f.queueEntered, f.deniedWs]);
  f.allow();
  await f.connected;
  // The actual socket has opened while the pre-open HTTP request is still stuck.
  assert.equal(f.requests.filter(q => q === "GET /queue").length, 1);
  f.release();
  const until = Date.now() + 1700;
  let job;
  do {
    f.store.syncIfModifiedExternally();
    job = f.store.getJob(id);
    if (job.status === "completed") break;
    await delay(15);
  } while (Date.now() < until);
  assert.equal(job.status, "completed",
    "the first open must trigger recovery without the test calling wait/find/reconcile");
  assert.equal(job.textOutputs[0].text, "completed before plugin startup");
  assert.deepEqual(f.requests, ["GET /queue", "GET /history/" + pid, "GET /queue", "GET /history/" + pid]);
});

test("initial socket recovery does not issue a queue read in an idle stdio runtime", { timeout: 8000 }, async t => {
  const f = await fixture(t, false);
  await f.connected;
  await delay(100);
  assert.deepEqual(f.requests, []);
});
