import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { ComfyClient } from '../src/comfyui/client.ts';
import { JobManager } from '../src/jobs/job-manager.ts';
import { JobEngine } from '../src/scoped/engine/index.ts';
import { ComfySidecarDaemon } from '../src/sidecar/main.ts';
import { PluginStore } from '../src/store/store.ts';
import { PNG } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';
const json = (res, data) => res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify(data));
async function fixture(t, handler, { stockWelcome = false } = {}) {
  const http = createServer(handler);
  const ws = new WebSocketServer({server: http, path: '/ws'});
  if (stockWelcome) ws.on('connection', (socket, req) => {
    const sid = new URL(req.url, 'http://127.0.0.1').searchParams.get('clientId');
    assert.ok(sid, 'the scoped client requests its own session');
    socket.send(JSON.stringify({type:'status', data:{sid, status:{exec_info:{queue_remaining:0}}}}));
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of ws.clients) socket.terminate();
    await new Promise(resolve => ws.close(resolve));
    const closed = new Promise(resolve => http.close(resolve));
    http.closeAllConnections();
    await closed;
  });
  return 'http://127.0.0.1:' + http.address().port;
}
function dataDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-round19-runtime-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return dir;
}
function job(base, id, status, extra = {}) {
  return {
    id, comfyUrl: base, promptId: 'prompt-' + id, clientId: 'fixture-client',
    status, studioScope: 'fixture-scope', mode: 'async', workflowName: id, outputs: [],
    createdAt: new Date().toISOString(),
    progress: {percent: null, isDeterminate: false, label: status}, ...extra,
  };
}
async function until(cond, timeout = 2000) {
  const end = Date.now() + timeout;
  do {
    if (cond()) return;
    await sleep(15);
  } while (Date.now() < end);
  assert.fail('fixture did not reach the expected state');
}

test('native media readers reject error documents and unrequested partial bytes before archive writes', async t => {
  let route = 'json', acceptEncoding;
  const base = await fixture(t, (req, res) => {
    assert.equal(req.method, 'GET');
    assert.match(req.url, /^\/view\?/);
    acceptEncoding = req.headers['accept-encoding'];
    if (route === 'json') res.writeHead(200, {'content-type':'application/problem+json'}).end('{"error":"not an image"}');
    else if (route === 'partial') res.writeHead(206, {'content-range':'bytes 0-3/' + PNG.length}).end(PNG.subarray(0, 4));
    else if (route === 'wrong-full') res.writeHead(200, {'content-range':'bytes 0-3/' + PNG.length}).end(PNG.subarray(0, 4));
    else if (route === 'encoded') res.writeHead(206, {'content-range':'bytes 0-3/' + PNG.length,
      'content-encoding':'gzip'}).end(gzipSync(PNG.subarray(0, 4)));
    else if (route === 'empty') res.writeHead(200).end();
    else res.writeHead(200, {'content-type':'application/octet-stream'}).end(PNG);
  });
  const client = new ComfyClient(base);
  const ref = {filename:'proof.png', type:'output', subfolder:''};
  const stream = () => client.streamMedia(ref, {write: async () => assert.fail('invalid response reached archive sink')});
  const range = () => client.viewOutputRange(ref, 0, 4);
  await assert.rejects(client.viewMedia(ref), /JSON document/);
  await assert.rejects(stream(), /JSON document/);
  await assert.rejects(range(), /文档/);
  route = 'partial';
  await assert.rejects(client.viewMedia(ref), /complete media/);
  await assert.rejects(stream(), /complete media/);
  assert.deepEqual(Buffer.from((await range()).data, 'base64'), PNG.subarray(0, 4));
  route = 'wrong-full';
  await assert.rejects(range(), /不支持指定分片/);
  await assert.rejects(stream(), /complete media/);
  route = 'encoded';
  await assert.rejects(range(), /非原始媒体字节/);
  assert.match(acceptEncoding, /^identity(?:,\s*identity)*$/);
  route = 'empty';
  await assert.rejects(client.viewMedia(ref), /empty media/);
  await assert.rejects(stream(), /archive response|empty/);
  route = 'good';
  assert.deepEqual((await client.viewMedia(ref)).buffer, PNG);
  assert.deepEqual(Buffer.from((await range()).data, 'base64'), PNG.subarray(0, 4));
  const saved = [];
  const result = await client.streamMedia(ref, {write: async bytes => saved.push(Buffer.from(bytes))});
  assert.equal(result.sizeBytes, PNG.length);
  assert.deepEqual(Buffer.concat(saved), PNG);
});

test('native recovery isolates old history, caps and rotates the historical sweep, and never writes', {timeout:8000}, async t => {
  let running = ['active'], blockOld = true, inFlight = 0, max = 0;
  const held = [], histories = [], writes = [];
  const base = await fixture(t, (req, res) => {
    if (req.method !== 'GET') { writes.push(req.method); return res.writeHead(500).end(); }
    if (req.url === '/queue') return json(res, {queue_running: running.map(id => [1,'prompt-' + id]), queue_pending: []});
    if (!req.url.startsWith('/history/')) return res.writeHead(404).end();
    const pid = req.url.split('/').at(-1);
    histories.push(pid);
    if (pid.startsWith('prompt-old-')) {
      inFlight++;
      max = Math.max(max, inFlight);
      res.on('finish', () => inFlight--);
      if (blockOld) { held.push(res); return; }
    }
    return json(res, {});
  });
  const store = new PluginStore(dataDir(t));
  const monitor = new EventEmitter();
  const jobs = new JobManager(store, new ComfyClient(base), monitor);
  for (let i = 0; i < 20; i++) store.saveJob(job(base, 'old-' + i, 'unresolved'));
  store.saveJob(job(base, 'active', 'queued'));
  const sweep = jobs.reconcileActiveJobs({includeUnresolved:true});
  try {
    await until(() => held.length === 2 && store.getJob('active').status === 'running');
    store.saveJob(job(base, 'active-later', 'queued'));
    running.push('active-later');
    await jobs.reconcileActiveJobs();
    assert.equal(store.getJob('active-later').status, 'running');
    assert.equal(held.length, 2);
  } finally {
    blockOld = false;
    for (const res of held) json(res, {});
  }
  await sweep;
  assert.equal(histories.length, 16);
  assert.equal(max, 2);
  await jobs.reconcileActiveJobs({includeUnresolved:true});
  assert.equal(new Set(histories).size, 20);
  assert.deepEqual(writes, []);
});

test('Sidecar recovers a peer’s late reservation from exact persisted evidence without submitting again', {timeout:8000}, async t => {
  const requests = [];
  const base = await fixture(t, (req, res) => {
    requests.push([req.method, req.url]);
    if (req.method !== 'GET') return res.writeHead(500).end();
    if (req.url === '/queue') return json(res, {queue_running: [], queue_pending: []});
    if (req.url === '/history/prompt-late') return json(res, {
      'prompt-late': {
        prompt: [12, 'prompt-late', {}, {client_id:'fixture-client', agy_job_id:'late'}],
        status: {status_str:'success', completed:true},
        outputs: {'1': {text:['evidence from real loopback HTTP']}},
      },
    });
    return res.writeHead(404).end();
  });
  const dir = dataDir(t), peer = new PluginStore(dir);
  peer.updateSettings({comfyUrl:base, autoDetect:false, notifyMode:'none'});
  const daemon = new ComfySidecarDaemon({dataDir:dir, reconcileIntervalMs:100});
  t.after(() => daemon.stop());
  await daemon.start();
  await until(() => daemon.ws.getStatus().connected);
  await sleep(125);
  assert.deepEqual(requests, [], 'idle sidecar does not read device queue or history');
  peer.saveJob(job(base, 'expired', 'unresolved', {
    pendingPromptAck:true, pendingAckSearchStoppedAt:new Date().toISOString(),
  }));
  peer.saveJob(job(base, 'late', 'unresolved', {pendingPromptAck:true}));
  await until(() => {
    peer.syncIfModifiedExternally();
    return peer.getJob('late')?.status === 'completed';
  });
  assert.equal(peer.getJob('late').textOutputs[0].text, 'evidence from real loopback HTTP');
  assert.ok(!peer.getJob('late').pendingPromptAck);
  assert.deepEqual(requests, [['GET','/queue'], ['GET','/history/prompt-late']]);
});

test('failed refresh does not expose any part of a malformed peer snapshot', t => {
  const store = new PluginStore(dataDir(t));
  const before = store.getSettings();
  store.saveJob(job(before.comfyUrl, 'good', 'queued'));
  const original = readFileSync(store.paths.storeFile, 'utf8');
  const damaged = JSON.parse(original);
  damaged.settings = {...damaged.settings, notifyMode:'sidecar_new_conversation'};
  damaged.jobs = {broken:null};
  writeFileSync(store.paths.storeFile, JSON.stringify(damaged));
  assert.equal(store.syncIfModifiedExternally(), false);
  assert.deepEqual(store.getSettings(), before);
  assert.equal(store.getJob('good').status, 'queued');
  assert.throws(() => store.updateSettings({autoDetect: false}), /Invalid saved job/);
  assert.equal(readFileSync(store.paths.storeFile, 'utf8'), JSON.stringify(damaged));
  writeFileSync(store.paths.storeFile, original);
  assert.equal(store.syncIfModifiedExternally(), true);
});

test('compatibility engine verifies HTTP on a proposed device before giving up its existing WS', async t => {
  const dir = dataDir(t);
  const base = await fixture(t, (req, res) => {
    if (req.url === '/system_stats') return json(res, {system:{os:'fixture'}, devices:[]});
    if (req.url === '/queue') return json(res, {queue_running:[], queue_pending:[]});
    res.writeHead(404).end();
  }, { stockWelcome: true });
  const seen = [];
  const wrong = await fixture(t, (req, res) => {
    seen.push([req.method,req.url]);
    return json(res, {system:{message:'a proxy page, not ComfyUI'}});
  });
  const engine = await JobEngine.open({dataDir:dir, baseUrl:base});
  t.after(() => engine.close());
  assert.equal((await engine.connect()).connected, true);
  await assert.rejects(engine.connect(wrong), /did not return ComfyUI system stats/);
  assert.equal(engine.connection().baseUrl, base);
  assert.equal(engine.connection().connected, true);
  await assert.rejects(engine.detect([Number(new URL(wrong).port)]), /No local ComfyUI/);
  assert.deepEqual(seen, [['GET','/system_stats'], ['GET','/system_stats']]);
});

test('an unrelated native history read cannot prove a pending deletion', async t => {
  let pending = true, history = {unrelated:{status:{status_str:'success'}}};
  const writes = [];
  const base = await fixture(t, async (req, res) => {
    if (req.method === 'GET' && req.url === '/system_stats') return json(res, {system:{},devices:[]});
    if (req.method === 'GET' && req.url === '/queue') return json(res, {
      queue_running:[], queue_pending:pending ? [[1,'prompt-target']] : [],
    });
    if (req.method === 'POST' && req.url === '/queue') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      writes.push(JSON.parse(Buffer.concat(chunks)));
      pending = false;
      return res.writeHead(200).end();
    }
    if (req.method === 'GET' && req.url === '/history/prompt-target') return json(res, history);
    return res.writeHead(404).end();
  });
  const store = new PluginStore(dataDir(t));
  store.saveJob(job(base, 'target', 'queued'));
  const jobs = new JobManager(store, new ComfyClient(base), new EventEmitter());
  const unverified = await jobs.cancelJobWithReceipt('target');
  assert.equal(unverified.job.status, 'queued');
  assert.equal(unverified.receipt.requestStatus, 'acknowledged');
  assert.equal(unverified.receipt.verificationStatus, 'failed');
  assert.equal(unverified.receipt.diagnostic.phase, 'verify');
  assert.deepEqual(writes, [{delete:['prompt-target']}]);
  pending = true;
  history = {};
  const verified = await jobs.cancelJobWithReceipt('target');
  assert.equal(verified.job.status, 'canceled');
  assert.equal(verified.receipt.reason, 'pending_removal_observed');
  assert.deepEqual(writes, [{delete:['prompt-target']}, {delete:['prompt-target']}]);
});
