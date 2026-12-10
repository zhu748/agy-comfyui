import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { ComfyClient } from '../src/comfyui/client.ts';
import { probeComfyEndpoint, readPortLocks } from '../src/comfyui/discovery.ts';
import { ComfyWsMonitor } from '../src/comfyui/ws-monitor.ts';
import { JobManager, extractMediaRefsFromOutputMap } from '../src/jobs/job-manager.ts';
import { ManagedBatches } from '../src/jobs/managed-batches.ts';
import { ComfySidecarDaemon } from '../src/sidecar/main.ts';
import { PluginStore } from '../src/store/store.ts';
import { descriptor, mock, snooze, until } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';
const storeDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-round21-runtime-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
async function serve(t, handle) {
  const server = createServer(handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { server, url: 'http://127.0.0.1:' + server.address().port };
}
const fakeWs = () => Object.assign(new EventEmitter(), {
  getStatus: () => ({ connected: false }),
  getClientId: () => 'worker-client',
});

test('a silent socket times out even when ping cadence is faster than the deadline', { timeout: 5000 }, async t => {
  const { server, url } = await serve(t, (_req, res) => res.end());
  const wss = new WebSocketServer({ server, autoPong: false });
  let pings = 0;
  wss.on('connection', peer => peer.on('ping', () => { pings++; }));
  const ws = new ComfyWsMonitor({ httpUrl: url, heartbeatIntervalMs: 12, pongTimeoutMs: 75 });
  t.after(() => {
    ws.stop();
    for (const peer of wss.clients) peer.terminate();
    wss.close();
  });
  await ws.ready(1000);
  await until(() => !ws.getStatus().connected, 400);
  assert.equal(pings, 1);
  assert.equal(ws.getStatus().reconnecting, true);
});

test('stopping a connecting monitor immediately ends pending readiness waits', { timeout: 5000 }, async t => {
  const { server, url } = await serve(t, (_req, res) => res.end());
  server.on('upgrade', (_req, socket) => {
    socket.on('error', () => {});
    t.after(() => socket.destroy());
  });
  const ws = new ComfyWsMonitor({ httpUrl: url });
  const controller = new AbortController();
  const result = assert.rejects(ws.ready(30_000, controller.signal), /WebSocket stopped/);
  ws.stop();
  const enforce = setTimeout(() => controller.abort(Error('stop did not reject the readiness wait')), 350);
  try { await result; } finally { clearTimeout(enforce); }
  assert.equal(ws.listenerCount('open'), 0);
  assert.equal(ws.listenerCount('stopped'), 0);
});

test('Desktop discovery ignores oversized locks and rejects malformed queue lookalikes', async t => {
  const dir = storeDir(t);
  writeFileSync(join(dir, 'port-8188.json'), JSON.stringify({ pid: process.pid, timestamp: 1 }));
  writeFileSync(join(dir, 'port-8190.json'), JSON.stringify({ pid: process.pid, timestamp: 9, installationName: 'x'.repeat(80_000) }));
  assert.deepEqual(readPortLocks([dir]).map(row => row.port), [8188]);
  let healthy = false;
  const { url } = await serve(t, (req, res) => {
    if (req.url.endsWith('/queue')) {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ queue_running: [], queue_pending: healthy ? [[1, 'prompt-1']] : [['wrong']] }));
    }
    res.statusCode = 404;
    res.end();
  });
  assert.equal((await probeComfyEndpoint(url)).reachable, false);
  healthy = true;
  assert.equal((await probeComfyEndpoint(url)).reachable, true);
});

function liveJob(comfyUrl) {
  return {
    id: 'job_runtime21', promptId: 'prompt-runtime21', clientId: 'worker-client',
    workflowName: 'fixture', studioScope: 'private-studio', mode: 'async',
    status: 'running', progress: { label: 'running', percent: null, isDeterminate: false },
    createdAt: new Date().toISOString(), comfyUrl, outputs: [],
  };
}
test('stale progress and competing live nodes retain all observed media evidence', t => {
  const dir = storeDir(t), store = new PluginStore(dir), peer = new PluginStore(dir);
  const job = liveJob('http://127.0.0.1:8188');
  store.reserveNewJob(job);
  peer.syncIfModifiedExternally();
  const stale = structuredClone(store.getJob(job.id));
  const rival = structuredClone(peer.getJob(job.id));
  assert.ok(store.recordActiveJobMedia(stale, 'one'));
  assert.ok(peer.recordActiveJobMedia(rival, 'two'));
  assert.equal(store.saveJob({ ...stale, progress: { ...stale.progress, label: 'late progress' } }), true);
  assert.deepEqual(store.getJob(job.id).observedMediaNodes, ['one', 'two']);
  assert.equal(peer.recordActiveJobMedia({ ...rival, promptId: 'something-else' }, 'wrong'), undefined);
  assert.equal(store.recordActiveJobMedia(stale, 'one'), undefined);
});

test('a disconnect clears only the untracked external execution snapshot', t => {
  const store = new PluginStore(storeDir(t)), ws = fakeWs();
  const endpoint = 'http://127.0.0.1:8188', job = liveJob(endpoint);
  const jobs = new JobManager(store, new ComfyClient(endpoint), ws);
  store.reserveNewJob(job);
  ws.emit('execution_start', { promptId: 'some-other-live-prompt' });
  assert.equal(jobs.getExternalExecution().promptId, 'some-other-live-prompt');
  ws.emit('close', { code: 1006, reason: '' });
  assert.equal(jobs.getExternalExecution(), null);
  assert.equal(store.getJob(job.id).status, 'running');
});

test('malformed media rows cannot block real sibling artifacts in terminal history', () => {
  const refs = extractMediaRefsFromOutputMap({ node: {
    images: [
      { filename: 'bad.png', subfolder: { toString: null, valueOf: null }, type: 'output' },
      { filename: 'untyped.png', subfolder: '', type: false },
      { filename: 'good.png', subfolder: 'a\\b', type: 'output', format: 'x'.repeat(500) },
    ],
    custom: [{ filename: 'clip.mp4', subfolder: '', format: 'video/h264-mp4' }],
  } });
  assert.deepEqual(refs.map(({ filename, subfolder, kind, format }) => ({ filename, subfolder, kind, format })), [
    { filename: 'good.png', subfolder: 'a/b', kind: 'image', format: undefined },
    { filename: 'clip.mp4', subfolder: '', kind: 'video', format: 'video/h264-mp4' },
  ]);
});

test('locked finalization rejects media evidence that arrived from a peer after the archive-side check', { timeout: 5000 }, async t => {
  const backend = await mock(), dir = storeDir(t);
  t.after(() => backend.stop());
  const store = new PluginStore(dir), peer = new PluginStore(dir);
  const ws = fakeWs(), jobs = new JobManager(store, new ComfyClient(backend.base), ws);
  t.after(() => ws.emit('stopped'));
  const job = liveJob(backend.base), terminal = { status: { completed: true, status_str: 'success' } };
  store.reserveNewJob(job);
  backend.history.set(job.promptId, { ...terminal, outputs: { one: { images: [descriptor('first.png')] } } });
  const finish = store.finishJob.bind(store);
  let raced = false;
  store.finishJob = (...args) => {
    if (!raced) {
      raced = true;
      assert.ok(peer.recordActiveJobMedia(job, 'two'));
    }
    return finish(...args);
  };
  await jobs.reconcileSingleJob(job.id);
  assert.equal(raced, true);
  assert.equal(store.getJob(job.id).status, 'running');
  assert.deepEqual(store.getJob(job.id).observedMediaNodes, ['two']);
  assert.deepEqual(store.listAssets(), []);
  assert.equal(existsSync(join(store.paths.outputsDir, job.id, 'first.png')), false);
  backend.history.set(job.promptId, { ...terminal, outputs: {
    one: { images: [descriptor('first.png')] }, two: { images: [descriptor('second.png')] },
  } });
  await until(() => store.getJob(job.id).status === 'completed');
  assert.deepEqual(store.getJob(job.id).outputs.map(o => o.filename), ['first.png', 'second.png']);
});

test('history diagnostics retain bounded typed evidence, without coercing documents', async t => {
  const backend = await mock(), store = new PluginStore(storeDir(t));
  t.after(() => backend.stop());
  const job = liveJob(backend.base), jobs = new JobManager(store, new ComfyClient(backend.base), fakeWs());
  store.reserveNewJob(job);
  backend.history.set(job.promptId, {
    status: { status_str: 'error', messages: [['execution_error', {
      exception_message: 'm'.repeat(8000), exception_type: 'E'.repeat(900),
      node_id: 0, node_type: { details: 'not a name' }, traceback: Array(80).fill('t'.repeat(900)),
    }]] },
    outputs: {},
  });
  await jobs.reconcileSingleJob(job.id);
  const failed = store.getJob(job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error.message.length, 1600);
  assert.equal(failed.error.exceptionType.length, 160);
  assert.equal(failed.error.nodeId, '0');
  assert.equal(failed.error.nodeType, undefined);
  assert.equal(failed.error.traceback.length, 24);
  assert.ok(failed.error.traceback.every(line => line.length === 400));
});

test('a freshly restarted sidecar resumes durable managed batches without a second submit', { timeout: 10000 }, async t => {
  const catalog = {
    EmptyImage: { output: ['IMAGE'], input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } }, python_module: 'nodes' },
    SaveImage: { output_node: true, output: [], input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } }, python_module: 'nodes' },
  };
  const prompt = {
    a: { class_type: 'EmptyImage', inputs: { width: 64, height: 64, batch_size: 1, color: 1 } },
    b: { class_type: 'SaveImage', inputs: { images: ['a', 0], filename_prefix: 'restart-test' } },
  };
  const dir = storeDir(t), backend = await mock({ objectInfo: catalog }), store = new PluginStore(dir);
  store.updateSettings({ autoDetect: false, comfyUrl: backend.base });
  const sidecar = new ComfySidecarDaemon({ dataDir: dir, reconcileIntervalMs: 200 });
  t.after(async () => { sidecar.stop(); await backend.stop(); });
  await sidecar.start();
  await until(() => sidecar.ws.getStatus().connected);
  sidecar.stop();
  const client = new ComfyClient(backend.base), batches = new ManagedBatches(store, new EventEmitter(), client, fakeWs());
  const id = 'job_' + '4'.repeat(32);
  try {
    await batches.create({
      id: 'batch_' + 'a'.repeat(32), scope: 'private-studio', title: 'on restart', endpoint: backend.base,
      plans: [{ prompt, studioScope: 'private-studio', mode: 'async', workflowName: 'fixture',
        endpoint: backend.base, reservedJobId: id, noticePlan: null }],
    });
  } finally { batches.stop(); }
  assert.equal(backend.posts.length, 0);
  await sidecar.start();
  await until(() => sidecar.store.getJob(id)?.submissionStatus === 'accepted');
  assert.equal(backend.posts.length, 1);
  await snooze(120);
  assert.equal(backend.posts.length, 1);
});
