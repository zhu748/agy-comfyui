import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComfyClient } from '../src/comfyui/client.ts';
import { JobManager, JobWaitTimeoutError } from '../src/jobs/job-manager.ts';
import { ManagedBatches } from '../src/jobs/managed-batches.ts';
import { PluginStore } from '../src/store/store.ts';

process.env.AGY_COMFYUI_NO_POINTER = '1';
function fixture(t, endpoint = 'http://127.0.0.1:8188') {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r28-runtime-'));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const store = new PluginStore(data), peer = new PluginStore(data);
  const job = {
    id: 'job-r28-runtime', promptId: 'prompt-r28-runtime', clientId: 'client-r28',
    comfyUrl: endpoint, studioScope: 'studio-r28', workflowName: 'fixture',
    mode: 'async', status: 'queued', createdAt: new Date().toISOString(), outputs: [],
    progress: { label: 'queued', isDeterminate: false, percent: null },
  };
  store.reserveNewJob(job);
  const complete = () => {
    peer.syncIfModifiedExternally();
    const live = peer.getJob(job.id);
    const result = peer.finishJob({ ...live, status: 'completed', completedAt: new Date().toISOString() });
    assert.equal(result.status, 'completed');
  };
  return { store, job, complete };
}

for (const when of ['observer_handoff', 'missed_event', 'still_active']) {
  test(`wait reads durable results without a filesystem event (${when})`, async t => {
    const { store, job, complete } = fixture(t);
    let watchClosed = false, historyReads = 0;
    const jobs = new JobManager(store, {
      getBaseUrl: () => job.comfyUrl,
      async getHistory() { historyReads++; return {}; },
    }, new EventEmitter());
    const watch = fs.watch;
    fs.watch = () => {
      if (when === 'observer_handoff') complete();
      const muted = new EventEmitter();
      muted.close = () => { watchClosed = true; };
      return muted;
    };
    let result;
    try {
      result = jobs.waitForJob(job.id, { timeoutMs: 25 });
    } finally {
      fs.watch = watch;
    }
    if (when === 'observer_handoff') {
      assert.equal(watchClosed, true, 'the immediate cache read settles before network polling');
    } else if (when === 'missed_event') {
      assert.equal(watchClosed, false);
      complete();
    }
    if (when === 'still_active') await assert.rejects(result, JobWaitTimeoutError);
    else assert.equal((await result).status, 'completed');
    assert.equal(watchClosed, true);
    assert.equal(historyReads, 0);
  });
}

for (const status of [200, 204]) {
  test(`an empty HTTP ${status} history cannot confirm a pending cancellation`, async t => {
    const json = (res, payload) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
    let requests = 0, validHistory = false, deleted = false;
    const server = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/system_stats') return json(res, { system: {}, devices: [] });
      if (req.method === 'GET' && req.url === '/queue')
        return json(res, {queue_running: [], queue_pending: deleted ? [] : [[1, 'prompt-r28-runtime']]});
      if (req.method === 'POST' && req.url === '/queue') {
        req.resume();
        requests++;
        deleted = true;
        return res.writeHead(200).end();
      }
      if (req.method === 'GET' && req.url === '/history/prompt-r28-runtime')
        return validHistory ? json(res, {}) : res.writeHead(status).end();
      res.writeHead(404).end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const endpoint = 'http://127.0.0.1:' + server.address().port;
    const { store, job } = fixture(t, endpoint);
    const client = new ComfyClient(endpoint);
    const jobs = new JobManager(store, client, new EventEmitter());
    const { receipt } = await jobs.cancelJobWithReceipt(job.id);
    assert.equal(requests, 1, 'never re-send a queue mutation');
    assert.equal(receipt.requestStatus, 'acknowledged');
    assert.equal(receipt.verificationStatus, 'failed');
    assert.equal(store.getJob(job.id).status, 'queued');
    validHistory = true;
    assert.deepEqual(await client.getHistory(job.promptId), {}, 'a JSON dictionary can encode absence');
  });
}

test('managed batch observes a peer resume even when the batch directory cannot be watched', { timeout: 12000 }, async t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r28-batch-watch-'));
  const endpoint = 'http://127.0.0.1:8188', scope = 'studio-r28';
  const batchId = 'batch_' + 'a'.repeat(32), jobId = 'job_' + 'b'.repeat(32);
  const store = new PluginStore(data), peerStore = new PluginStore(data);
  const client = new ComfyClient(endpoint);
  let submits = 0, sawPaused, accepted;
  const staged = new Promise(resolve => { sawPaused = resolve; });
  const dispatched = new Promise(resolve => { accepted = resolve; });
  const jobs = Object.assign(new EventEmitter(), {
    async submitWorkflow(plan) {
      plan.beforeDispatch();
      assert.equal(plan.reservedJobId, jobId);
      assert.equal(plan.endpoint, endpoint);
      assert.equal(++submits, 1);
      const job = {
        id: jobId, promptId: 'accepted-r28-batch', clientId: 'client-r28',
        comfyUrl: endpoint, studioScope: scope, workflowName: 'batch fixture',
        mode: 'async', status: 'queued', createdAt: new Date().toISOString(), outputs: [],
        progress: { label: 'queued', isDeterminate: false, percent: null },
      };
      store.reserveNewJob(job);
      accepted();
      return job;
    },
  });
  const ws = connected => Object.assign(new EventEmitter(), { getStatus: () => ({ connected }) });
  const batch = new ManagedBatches(store, jobs, client, ws(true));
  const peer = new ManagedBatches(peerStore, new EventEmitter(), client, ws(false));
  t.after(() => { batch.stop(); peer.stop(); fs.rmSync(data, { recursive: true, force: true }); });
  // Resolves from the ordinary idle scan, not create()/details() readback.
  const read = batch.readProjection.bind(batch);
  batch.readProjection = id => {
    const state = read(id);
    if (state?.paused) sawPaused();
    return state;
  };
  const watch = fs.watch;
  fs.watch = (target, ...args) => {
    if (target === path.join(data, 'managed-batches'))
      throw Object.assign(new Error('filesystem does not support watch'), { code: 'ENOTSUP' });
    return watch(target, ...args);
  };
  let creating;
  try {
    creating = batch.create({
      id: batchId, scope, title: 'peer resume', endpoint, paused: true,
      plans: [{ reservedJobId: jobId, studioScope: scope, endpoint, prompt: {} }],
    });
  } finally {
    fs.watch = watch;
  }
  await creating;
  // Keep the process alive while waiting on the intentionally unref'd fallback scan.
  const keepAlive = setTimeout(() => {}, 10000);
  try {
    await staged;
    assert.equal(submits, 0, 'a paused batch never dispatches');
    const resumed = await peer.pause(scope, batchId, false);
    assert.equal(resumed.paused, false);
    await dispatched;
    assert.equal(store.getJob(jobId).promptId, 'accepted-r28-batch');
  } finally { clearTimeout(keepAlive); }
});
