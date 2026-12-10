import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { ComfyClient } from '../src/comfyui/client.ts';
import { ComfyWsMonitor } from '../src/comfyui/ws-monitor.ts';
import { JobManager } from '../src/jobs/job-manager.ts';
import { ManagedBatches } from '../src/jobs/managed-batches.ts';
import { PluginStore } from '../src/store/store.ts';
import { mock } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';
const scope = 'round20-studio';
const id = 'job_' + 'a'.repeat(32);
const batchId = 'batch_' + 'a'.repeat(32);
const prompt = {
  a: { class_type: 'EmptyImage', inputs: { width: 64, height: 64, batch_size: 1, color: 1 } },
  b: { class_type: 'SaveImage', inputs: { images: ['a', 0], filename_prefix: 'review' } },
};
const catalog = {
  EmptyImage: {
    output: ['IMAGE'],
    input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
    python_module: 'nodes',
  },
  SaveImage: {
    output_node: true, output: [],
    input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    python_module: 'nodes',
  },
};
function dataDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-round20-runtime-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('native submit cannot replace a peer reservation during final durable admission', { timeout: 10000 }, async t => {
  const backend = await mock({ objectInfo: catalog });
  const location = dataDir(t);
  const create = () => {
    const store = new PluginStore(location);
    const ws = new ComfyWsMonitor({ httpUrl: backend.base });
    const client = new ComfyClient(backend.base);
    return { ws, store, client, jobs: new JobManager(store, client, ws) };
  };
  const first = create(), peer = create();
  t.after(async () => { first.ws.stop(); peer.ws.stop(); await backend.stop(); });
  const opts = { prompt, studioScope: scope, mode: 'async', noticePlan: null, workflowName: 'fixture', reservedJobId: id };
  let releaseProbe, reachedProbe;
  const probing = new Promise(resolve => { reachedProbe = resolve; });
  const holdProbe = new Promise(resolve => { releaseProbe = resolve; });
  const readStats = peer.client.getSystemStats.bind(peer.client);
  peer.client.getSystemStats = async (...args) => {
    reachedProbe();
    await holdProbe;
    return readStats(...args);
  };
  let reachedCommit = false;
  const prevented = assert.rejects(peer.jobs.submitWorkflow({ ...opts, beforeDispatch: () => { reachedCommit = true; } }),
    /Reserved submission already exists/);
  await probing;
  // This caller already passed its original presence check but is still
  // negotiating the route while the other runtime durably admits the job.
  const winner = await first.jobs.submitWorkflow(opts).finally(releaseProbe);
  assert.equal(winner.id, id);
  assert.equal(backend.posts.length, 1);
  await prevented;
  assert.equal(reachedCommit, true);
  assert.equal(backend.posts.length, 1);
  const actual = new PluginStore(location).getJob(id);
  assert.equal(actual.promptId, winner.promptId);
  assert.equal(actual.clientId, winner.clientId);
  assert.equal(actual.revision, winner.revision);
});

test('a compact managed plan large enough to exceed its old pretty JSON cap remains readable and mutable', async t => {
  const root = dataDir(t);
  const device = 'http://127.0.0.1:8188';
  const store = new PluginStore(root);
  const ws = Object.assign(new EventEmitter(), { getStatus: () => ({ connected: false }) });
  const batches = new ManagedBatches(store, new EventEmitter(), new ComfyClient(device), ws);
  try {
    const plan = { prompt, studioScope: scope, mode: 'async', endpoint: device, workflowName: 'large', reservedJobId: id,
      // Batches retain the prepared data of every plan. Object indentation may
      // dominate a long list of staged override values.
      paramsUsed: { staged: Array(37000).fill({ name: 'x'.repeat(180), values: [1, 2, 3, 4, 5] }) } };
    const request = { id: batchId, scope, title: 'large', endpoint: device, paused: true, plans: [plan] };
    await batches.create(request);
    const file = join(root, 'managed-batches', batchId + '.json');
    const disk = JSON.parse(readFileSync(file));
    assert.ok(Buffer.byteLength(JSON.stringify(disk, null, 2)) > 8 * 1024 * 1024);
    assert.ok(statSync(file).size < 8 * 1024 * 1024);
    assert.equal(batches.details(scope, batchId).entries[0].status, 'staged');
    assert.equal((await batches.skipEntry(scope, batchId, id)).entries[0].status, 'skipped');

    const oversized = 'batch_' + 'b'.repeat(32);
    let commitCalled = false;
    await assert.rejects(batches.create({ ...request, id: oversized,
      beforeCommit: () => { commitCalled = true; },
      plans: [{ ...plan, paramsUsed: { text: 'x'.repeat(8 * 1024 * 1024) } }] }), /8 MiB/);
    assert.equal(commitCalled, false);
    assert.equal(existsSync(join(root, 'managed-batches', oversized + '.json')), false);
  } finally { batches.stop(); }
});

test('attaching an external prompt refuses ambiguous live queue rows before saving', async t => {
  const pid = 'external-round20';
  let duplicate = true;
  let historyReads = 0;
  const backend = await mock({
    onQueueSnapshot(queue) {
      queue.queue_pending.push([2, pid, {}, { client_id: 'original-client' }]);
      if (duplicate) queue.queue_running.push([1, pid, {}, { client_id: 'other-client' }]);
    },
    onHistory() { historyReads++; },
  });
  t.after(() => backend.stop());
  const store = new PluginStore(dataDir(t));
  const jobs = new JobManager(store, new ComfyClient(backend.base), new EventEmitter());
  await assert.rejects(jobs.attachExternalJob(pid, scope), /重复的 prompt_id/);
  assert.deepEqual(store.listJobs(), []);
  assert.equal(historyReads, 0);
  duplicate = false;
  const adopted = await jobs.attachExternalJob(pid, scope);
  assert.equal(adopted.status, 'queued');
  assert.equal(adopted.progress.queuePosition, 1);
  assert.equal(adopted.clientId, 'original-client');
  assert.equal(backend.posts.length, 0);
});

test('WS selects a working /api/ws alias after an SPA shell without treating auth or redirects as absence', { timeout: 10000 }, async t => {
  const seen = [];
  let rootStatus = 200;
  const http = createServer();
  const wss = new WebSocketServer({ noServer: true });
  http.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    seen.push(url.pathname);
    if (url.pathname === '/reverse/api/ws') {
      wss.handleUpgrade(req, socket, head, connection => wss.emit('connection', connection, req));
    } else {
      const html = '<html>SPA shell</html>';
      socket.end('HTTP/1.1 ' + rootStatus + ' Response\r\nContent-Type: text/html; charset=utf-8\r\n' +
        'Location: /reverse/api/ws\r\nContent-Length: ' + html.length + '\r\nConnection: close\r\n\r\n' + html);
    }
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + http.address().port + '/reverse';
  const monitors = [];
  t.after(async () => {
    for (const monitor of monitors) monitor.stop();
    for (const client of wss.clients) client.terminate();
    await new Promise(resolve => wss.close(resolve));
    await new Promise(resolve => http.close(resolve));
  });
  const monitor = new ComfyWsMonitor({ httpUrl: base });
  monitors.push(monitor);
  await monitor.ready(1000);
  assert.equal(new URL(monitor.getStatus().url).pathname, '/reverse/api/ws');
  assert.deepEqual(seen.splice(0), ['/reverse/ws', '/reverse/api/ws']);

  for (rootStatus of [401, 403, 302]) {
    const denied = new ComfyWsMonitor({ httpUrl: base });
    monitors.push(denied);
    await assert.rejects(denied.ready(180), /not ready/);
    denied.stop();
    assert.deepEqual(seen.splice(0), ['/reverse/ws']);
  }
});
