import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ComfyClient } from '../src/comfyui/client.ts';
import { ComfyWsMonitor } from '../src/comfyui/ws-monitor.ts';
import { JobManager } from '../src/jobs/job-manager.ts';
import { PluginStore } from '../src/store/store.ts';
import { mock, until } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';

function fixture(t, url, monitor) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-runtime-r22-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new PluginStore(dir), peer = new PluginStore(dir), client = new ComfyClient(url);
  const ws = monitor ?? Object.assign(new EventEmitter(), {
    getClientId: () => 'fixture-client', getStatus: () => ({ connected: true }), ready: async () => {},
  });
  const jobs = new JobManager(store, client, ws);
  t.after(() => monitor ? monitor.stop() : ws.emit('stopped'));
  return { store, peer, client, ws, jobs };
}

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function json(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

for (const operation of ['clearPendingQueueWithReceipt', 'interruptActiveWithReceipt']) {
  test(operation + ' rechecks lifecycle at actual POST after asynchronous mount negotiation', { timeout: 5000 }, async t => {
    const preparing = deferred(), release = deferred(), writes = [];
    const server = createServer(async (req, res) => {
      if (req.method === 'POST') {
        writes.push(req.url);
        res.end();
      } else if (req.url === '/queue') {
        json(res, { queue_pending: [[1, 'pending']], queue_running: [[2, 'running']] });
      } else if (req.url === '/system_stats') {
        preparing.resolve();
        await release.promise;
        json(res, { system: {}, devices: [] });
      } else {
        json(res, {}, 404);
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { release.resolve(); server.close(resolve); server.closeAllConnections(); }));
    const url = 'http://127.0.0.1:' + server.address().port;
    const { ws, jobs } = fixture(t, url);
    const result = jobs[operation]();
    await preparing.promise;
    ws.emit('stopped');
    release.resolve();
    const { receipt } = await result;
    assert.equal(receipt.endpoint, url);
    assert.equal(receipt.requestStatus, 'not_sent');
    assert.equal(receipt.verificationStatus, 'not_checked');
    assert.equal(receipt.reason, 'endpoint_changed');
    assert.deepEqual(writes, []);
  });
}

const objectInfo = {
  EmptyImage: { output: ['IMAGE'], input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } }, python_module: 'nodes' },
  SaveImage: { output_node: true, output: [], input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } }, python_module: 'nodes' },
};
const plan = {
  prompt: {
    a: { class_type: 'EmptyImage', inputs: { width: 32, height: 32, batch_size: 1, color: 1 } },
    b: { class_type: 'SaveImage', inputs: { images: ['a', 0], filename_prefix: 'fixture' } },
  },
  workflowName: 'fixture', mode: 'async', studioScope: 'fixture',
};

test('a stopped real WebSocket cannot leave a fresh reservation or send prompt after mount negotiation', { timeout: 5000 }, async t => {
  const backend = await mock({ objectInfo });
  const ws = new ComfyWsMonitor({ httpUrl: backend.base });
  const { jobs, store, client } = fixture(t, backend.base, ws);
  t.after(() => backend.stop());
  const preparing = deferred(), release = deferred();
  t.after(() => release.resolve());
  const stats = client.getSystemStats.bind(client);
  client.getSystemStats = async signal => {
    preparing.resolve();
    await release.promise;
    return stats(signal);
  };
  const result = assert.rejects(jobs.submitWorkflow(plan), /no prompt was sent/);
  await preparing.promise;
  assert.equal(ws.getStatus().connected, true);
  ws.stop();
  release.resolve();
  await result;
  assert.equal(backend.wirePrompts.length, 0);
  assert.deepEqual(store.listJobs(), []);
});

test('a late writer cannot erase the end hint and strand history after a lost final WS event', { timeout: 5000 }, async t => {
  const backend = await mock();
  t.after(() => backend.stop());
  const { store, peer, ws } = fixture(t, backend.base);
  const job = {
    id: 'job-r22-ends', comfyUrl: backend.base, promptId: 'prompt-r22-ends',
    clientId: ws.getClientId(), studioScope: 'fixture', status: 'running',
    mode: 'async', workflowName: 'history', outputs: [], createdAt: new Date().toISOString(),
    progress: { label: 'running', percent: null, isDeterminate: false },
  };
  store.reserveNewJob(job);
  peer.syncIfModifiedExternally();
  const stale = structuredClone(peer.getJob(job.id));
  ws.emit('execution_success', { promptId: job.promptId });
  assert.ok(store.getJob(job.id).historySignalAt);
  assert.equal(peer.saveJob({ ...stale, progress: { ...stale.progress, label: 'late progress' } }), true);
  assert.equal(peer.getJob(job.id).historySignalAt, store.getJob(job.id).historySignalAt);
  backend.history.set(job.promptId, {
    outputs: { result: { text: ['verified history'] } },
    status: { completed: true, status_str: 'success' },
  });
  await until(() => store.getJob(job.id).status === 'completed');
  assert.equal(store.getJob(job.id).textOutputs[0].text, 'verified history');
  assert.equal(backend.posts.length, 0);
});

test('a verified acceptance committed under a separate writer wins over a late contradictory prompt rejection', { timeout: 5000 }, async t => {
  const backend = await mock({ badPrompt: true, objectInfo });
  t.after(() => backend.stop());
  const { jobs, store, peer } = fixture(t, backend.base);
  const id = 'job_' + 'c'.repeat(32);
  const finish = store.finishJob.bind(store);
  let raced = false;
  store.finishJob = (...args) => {
    peer.syncIfModifiedExternally();
    const live = peer.getJob(id);
    assert.equal(live?.pendingPromptAck, true);
    assert.equal(peer.acknowledgePrompt(live, live.promptId)?.submissionStatus, 'accepted');
    raced = true;
    return finish(...args);
  };
  const result = await jobs.submitWorkflow({ ...plan, reservedJobId: id });
  assert.equal(raced, true);
  assert.equal(result.id, id);
  assert.equal(result.status, 'queued');
  assert.equal(result.submissionStatus, 'accepted');
  assert.equal(result.pendingPromptAck, undefined);
  assert.equal(backend.wirePrompts.length, 1);
  assert.deepEqual(store.listPendingWakeups(), []);
});
