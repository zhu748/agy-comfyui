import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ComfyClient, ComfyQueueMutationError } from "../src/comfyui/client.ts";
import { JobManager } from "../src/jobs/job-manager.ts";
import { PluginStore } from "../src/store/store.ts";

const promptId = "prompt-review-target";
const queued = { queue_running: [], queue_pending: [[1, promptId]] };
const empty = { queue_running: [], queue_pending: [] };
const running = { queue_running: [[1, promptId]], queue_pending: [] };

function json(res, payload, code = 200) {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

async function receiptFixture(t, handler, jobOverrides = {}) {
  process.env.AGY_COMFYUI_NO_POINTER = "1";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-queue-receipt-r6-"));
  const store = new PluginStore(dir);
  const writes = [];
  const server = createServer(async (req, res) => {
    try {
      let body;
      if (req.method === "POST") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        writes.push({ path: req.url, body });
      }
      if (await handler(req, res, writes, store)) return;
      if (req.url === "/system_stats") return json(res, { system: {}, devices: [] });
      return json(res, {}, 404);
    } catch (error) {
      res.destroy(error);
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    const stopped = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await stopped;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const client = new ComfyClient(endpoint);
  const manager = new JobManager(store, client, new EventEmitter());
  const job = {
    id: "job-local", comfyUrl: endpoint, promptId, clientId: "client", studioScope: "work",
    status: "queued", mode: "async", createdAt: new Date().toISOString(),
    workflowName: "receipt", outputs: [], progress: { label: "queued", percent: null, isDeterminate: false },
    ...jobOverrides,
  };
  store.saveJob(job);
  return { endpoint, store, client, manager, writes, job };
}

test("read-only route negotiation can fail before sending a clear, preserving the original error in the legacy API", async t => {
  let queueReads = 0;
  const f = await receiptFixture(t, (req, res) => {
    if (req.url === "/queue" && req.method === "GET") {
      if (++queueReads % 2 === 1) json(res, queued);
      else json(res, { device: "do not project this response body" }, 503);
      return true;
    }
    if (req.url === "/system_stats") { json(res, { detail: "internal server response" }, 503); return true; }
  });
  const { receipt } = await f.manager.clearPendingQueueWithReceipt();
  assert.equal(receipt.requestStatus, "not_sent");
  assert.equal(receipt.verificationStatus, "not_checked");
  assert.equal(receipt.diagnostic.phase, "preflight");
  assert.equal(f.writes.length, 0);
  assert.ok(!JSON.stringify(receipt).includes("internal server response"));
  await assert.rejects(f.manager.clearPendingQueue(), error =>
    error instanceof ComfyQueueMutationError && error.requestStatus === "not_sent" && error.cause?.status === 503);
  assert.equal(f.writes.length, 0);
});

test("losing the HTTP response after a device applied clear does not resend or mark local tasks canceled", async t => {
  let deviceQueue = queued;
  const f = await receiptFixture(t, (req, res) => {
    if (req.url === "/queue" && req.method === "GET") { json(res, deviceQueue); return true; }
    if (req.url === "/queue" && req.method === "POST") {
      deviceQueue = empty;
      req.socket.destroy();
      return true;
    }
  });
  const result = await f.manager.clearPendingQueueWithReceipt();
  assert.equal(result.receipt.requestStatus, "unconfirmed");
  assert.equal(result.receipt.verificationStatus, "not_checked");
  assert.equal(result.clearedQueuedJobs, 0);
  assert.equal(f.store.getJob(f.job.id).status, "queued");
  assert.deepEqual(f.writes, [{ path: "/queue", body: { clear: true } }]);
});

test("acknowledged clear with failed history check remains acknowledged and returns a bounded diagnostic", async t => {
  const f = await receiptFixture(t, (req, res, writes) => {
    if (req.url === "/queue" && req.method === "GET") { json(res, writes.length ? empty : queued); return true; }
    if (req.url === "/queue" && req.method === "POST") { res.writeHead(200); res.end(); return true; }
    if (req.url.startsWith("/history/")) { json(res, { private: "backend details" }, 503); return true; }
  });
  const result = await f.manager.clearPendingQueueWithReceipt();
  assert.equal(result.receipt.requestStatus, "acknowledged");
  assert.equal(result.receipt.verificationStatus, "failed");
  assert.equal(result.receipt.diagnostic.httpStatus, 503);
  assert.ok(!JSON.stringify(result).includes("backend details"));
  assert.equal(result.clearedQueuedJobs, 0);
  assert.equal(f.store.getJob(f.job.id).status, "queued");
  assert.equal(f.writes.length, 1);
});

test("empty queue is a verified no-op and newly queued unrelated items are not re-cleared", async t => {
  const newId = "prompt-arrived-later";
  const f = await receiptFixture(t, (req, res, writes) => {
    if (req.url === "/queue" && req.method === "GET") {
      json(res, writes.length ? { ...empty, queue_pending: [[2, newId]] } : queued);
      return true;
    }
    if (req.url === "/queue" && req.method === "POST") { res.writeHead(200); res.end(); return true; }
    if (req.url.startsWith("/history/")) { json(res, {}); return true; }
  });
  const result = await f.manager.clearPendingQueueWithReceipt();
  assert.equal(result.receipt.reason, "queue_readback_confirmed");
  assert.equal(result.clearedQueuedJobs, 1);
  assert.equal(f.store.getJob(f.job.id).status, "canceled");
  assert.equal(f.writes.length, 1);
  assert.equal((await f.client.getQueue()).queue_pending[0][1], newId);

  const untouched = await receiptFixture(t, (req, res) => {
    if (req.url === "/queue") { json(res, empty); return true; }
  });
  assert.equal((await untouched.manager.clearPendingQueueWithReceipt()).receipt.reason, "queue_already_empty");
  assert.deepEqual(untouched.writes, []);
});

test("pending delete acknowledgment with unavailable readback does not assert an execution outcome", async t => {
  const f = await receiptFixture(t, (req, res, writes) => {
    if (req.url === "/queue" && req.method === "GET") { json(res, writes.length ? empty : queued); return true; }
    if (req.url === "/queue" && req.method === "POST") { res.writeHead(200); res.end(); return true; }
    if (req.url.startsWith("/history/")) { json(res, {}, 503); return true; }
  });
  const { job, receipt } = await f.manager.cancelJobWithReceipt(f.job.id);
  assert.equal(receipt.requestStatus, "acknowledged");
  assert.equal(receipt.verificationStatus, "failed");
  assert.equal(job.status, "queued");
  assert.deepEqual(f.writes, [{ path: "/queue", body: { delete: [promptId] } }]);
});

test("a concurrent running update cannot be replaced by cancellation based on a slightly older absence snapshot", async t => {
  const f = await receiptFixture(t, (req, res, writes, store) => {
    if (req.url === "/queue" && req.method === "GET") { json(res, writes.length ? empty : queued); return true; }
    if (req.url === "/queue" && req.method === "POST") { res.writeHead(200); res.end(); return true; }
    if (req.url.startsWith("/history/")) {
      const writer = new PluginStore(store.paths.dataDir);
      writer.saveJob({ ...writer.getJob("job-local"), status: "running" });
      json(res, {});
      return true;
    }
  });
  const { job, receipt } = await f.manager.cancelJobWithReceipt(f.job.id);
  assert.equal(receipt.requestStatus, "acknowledged");
  assert.equal(receipt.verificationStatus, "inconclusive");
  assert.equal(job.status, "running");
  assert.equal(f.writes.length, 1);
});

test("running cancellation does not mistake a 200 without a scoped acknowledgment for success or call global interrupt", async t => {
  const f = await receiptFixture(t, (req, res) => {
    if (req.url === "/queue") { json(res, running); return true; }
    if (req.url.endsWith("/cancel")) { json(res, {}); return true; }
  }, { status: "running" });
  const { job, receipt } = await f.manager.cancelJobWithReceipt(f.job.id);
  assert.equal(receipt.requestStatus, "unconfirmed");
  assert.equal(receipt.verificationStatus, "not_checked");
  assert.equal(receipt.diagnostic.httpStatus, 200);
  assert.equal(job.status, "running");
  assert.deepEqual(f.writes, [{ path: `/api/jobs/${promptId}/cancel`, body: {} }]);
});

test("a device lacking scoped running cancellation explicitly rejects the request with no global fallback", async t => {
  const f = await receiptFixture(t, (req, res) => {
    if (req.url === "/queue") { json(res, running); return true; }
    if (req.url.endsWith("/cancel")) { json(res, {}, 404); return true; }
  }, { status: "running" });
  const { job, receipt } = await f.manager.cancelJobWithReceipt(f.job.id);
  assert.equal(receipt.requestStatus, "rejected");
  assert.equal(receipt.diagnostic.httpStatus, 404);
  assert.equal(job.status, "running");
  assert.deepEqual(f.writes, [{ path: `/api/jobs/${promptId}/cancel`, body: {} }]);
});

test("a successful scoped acknowledgment cannot prove the runner stopped if history is unavailable", async t => {
  const f = await receiptFixture(t, (req, res) => {
    if (req.url === "/queue") { json(res, running); return true; }
    if (req.url.endsWith("/cancel")) { json(res, { cancelled: true }); return true; }
    if (req.url.startsWith("/history/")) { json(res, {}, 503); return true; }
  }, { status: "running" });
  const { job, receipt } = await f.manager.cancelJobWithReceipt(f.job.id);
  assert.equal(receipt.requestStatus, "acknowledged");
  assert.equal(receipt.verificationStatus, "failed");
  assert.equal(receipt.diagnostic.httpStatus, 503);
  assert.equal(job.status, "running");
  assert.equal(f.writes.length, 1);
});

test("a scoped rejection acknowledgment records that the runner is still present", async t => {
  const f = await receiptFixture(t, (req, res) => {
    if (req.url === "/queue") { json(res, running); return true; }
    if (req.url.endsWith("/cancel")) { json(res, { cancelled: false }); return true; }
    if (req.url.startsWith("/history/")) { json(res, {}); return true; }
  }, { status: "running" });
  const { job, receipt } = await f.manager.cancelJobWithReceipt(f.job.id);
  assert.equal(receipt.requestStatus, "acknowledged");
  assert.equal(receipt.verificationStatus, "still_active");
  assert.equal(receipt.reason, "target_declined");
  assert.equal(job.status, "running");
  assert.equal(f.writes.length, 1);
});

for (const targeted of [true, false]) {
  test(`pending cancellation that races execution uses only the per-ID route (${targeted ? "supported" : "legacy"})`, async t => {
    let queue = queued;
    let canceled = false;
    const f = await receiptFixture(t, (req,res) => {
      if (req.url === "/queue" && req.method === "GET") { json(res,queue); return true; }
      if (req.url === "/queue" && req.method === "POST") { queue = running; res.writeHead(200).end(); return true; }
      if (req.url.endsWith("/cancel")) {
        if (targeted) { canceled = true; queue = empty; json(res,{cancelled:true}); }
        else json(res,{},404);
        return true;
      }
      if (req.url.startsWith("/history/")) {
        json(res,canceled?{[promptId]:{status:{status_str:"error",messages:[["execution_interrupted",{}]]}}}:{});
        return true;
      }
    });
    const {job,receipt} = await f.manager.cancelJobWithReceipt(f.job.id);
    assert.equal(receipt.requestStatus,"acknowledged");
    assert.equal(receipt.verificationStatus,targeted?"confirmed":"still_active");
    assert.equal(job.status,targeted?"canceled":"queued");
    assert.deepEqual(f.writes,[{path:"/queue",body:{delete:[promptId]}},{path:`/api/jobs/${promptId}/cancel`,body:{}}]);
  });
}

test("global interrupt readback distinguishes a completed original job from an observed interruption", async t => {
  let wrote = false;
  const f = await receiptFixture(t,(req,res) => {
    if (req.url === "/queue") {
      json(res,wrote?{queue_running:[[2,"next-prompt"]],queue_pending:[]}:running); return true;
    }
    if (req.url === "/interrupt") { wrote = true; res.writeHead(200).end(); return true; }
    if (req.url.startsWith("/history/")) { json(res,{[promptId]:{status:{status_str:"success",completed:true},outputs:{}}}); return true; }
  },{status:"running"});
  const result = await f.manager.interruptActiveWithReceipt();
  assert.equal(result.receipt.verificationStatus,"confirmed");
  assert.equal(result.receipt.promptId,promptId);
  assert.equal(result.targetStatus,"completed");
  assert.equal(result.interruptedJobId,undefined);
  assert.deepEqual(f.writes,[{path:"/interrupt",body:{prompt_id:promptId}}]);
});

test("global interrupt does not accept a proxy HTML page as a control acknowledgment", async t => {
  const f = await receiptFixture(t,(req,res) => {
    if (req.url === "/queue") { json(res,running); return true; }
    if (req.url === "/interrupt") { res.writeHead(200,{"content-type":"text/html"}).end("<html>login</html>"); return true; }
  },{status:"running"});
  const result = await f.manager.interruptActiveWithReceipt();
  assert.equal(result.receipt.requestStatus,"unconfirmed");
  assert.equal(result.receipt.verificationStatus,"not_checked");
  assert.equal(result.targetStatus,undefined);
  assert.equal(f.writes.length,1);
});

test("a preallocated but unacknowledged prompt identity is not targeted for cancellation", async t => {
  const f = await receiptFixture(t, () => false, { pendingPromptAck: true, status: "unresolved" });
  const { receipt } = await f.manager.cancelJobWithReceipt(f.job.id);
  assert.equal(receipt.requestStatus, "not_sent");
  assert.equal(receipt.reason, "submission_unresolved");
  assert.deepEqual(f.writes, []);
});
