/**
 * Optional real Linux/CPU probe against an isolated, idle stock ComfyUI.
 * NODE tests/real/fresh18-sidecar-stale-batch.mjs http://127.0.0.1:PORT /path/to/bundle
 * The loopback relay drops only the first job's success/end WS hints.
 * Real object info, submission, queue, history and media all come from ComfyUI.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';

const [_node, _script, endpoint, bundle] = process.argv;
if (!endpoint || !bundle) throw Error('Usage: node tests/real/fresh18-sidecar-stale-batch.mjs http://127.0.0.1:PORT /path/to/bundle');
const backend = new URL(endpoint);
assert.equal(backend.protocol, 'http:');
assert.equal(backend.hostname, '127.0.0.1');
assert.equal(backend.pathname + backend.search + backend.hash, '/');
assert.equal(backend.username + backend.password, '');

async function read(route) {
  const response = await fetch(new URL(route, backend), { redirect: 'error', signal: AbortSignal.timeout(3000) });
  assert.ok(response.ok, route + ' HTTP ' + response.status);
  return response;
}
async function until(check, label) {
  const end = performance.now() + 20000;
  while (performance.now() < end) {
    const result = await check();
    if (result) return result;
    await delay(20);
  }
  throw Error('Timed out: ' + label);
}

const stats = await (await read('/system_stats')).json();
assert.ok(stats.devices.some(d => d.type === 'cpu'), 'This optional test requires a real CPU server.');
assert.deepEqual(await (await read('/queue')).json(), { queue_running: [], queue_pending: [] }, 'Use an isolated idle test server.');
const before = Object.keys(await (await read('/history')).json()).sort();
const temp = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh18-real-sidecar-'));
process.env.AGY_COMFYUI_NO_POINTER = '1';
process.env.AGY_COMFY_HOME = path.join(temp, 'legacy');

let posts = 0, wsConnections = 0, first, suppressed = [];
const histories = [];
const relay = createServer((req, res) => {
  if (!req.url?.startsWith('/') || req.url.startsWith('//')) return res.writeHead(400).end();
  const target = new URL(req.url, backend);
  if (target.origin !== backend.origin) return res.writeHead(400).end();
  if (req.method === 'POST' && req.url === '/prompt') posts++;
  if (req.method === 'GET' && req.url.startsWith('/history/')) histories.push(req.url);
  const upstream = request(target, {
    method: req.method, headers: { ...req.headers, host: backend.host },
  }, body => {
    res.writeHead(body.statusCode, body.headers);
    body.pipe(res);
  });
  res.on('close', () => upstream.destroy());
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.pipe(upstream);
});
const sockets = new Set();
const wss = new WebSocketServer({ server: relay });
wss.on('connection', (client, req) => {
  const wsOrigin = 'ws://' + backend.host;
  const target = new URL(req.url, wsOrigin);
  if (target.origin !== wsOrigin || target.pathname !== '/ws') return client.close();
  wsConnections++;
  const upstream = new WebSocket(target, { followRedirects: false });
  sockets.add(upstream);
  let pending = [];
  const send = (sock, message, isBinary) => {
    if (sock.readyState === WebSocket.OPEN) sock.send(message, { binary: isBinary });
  };
  upstream.on('open', () => { for (const args of pending) send(upstream, ...args); pending = []; });
  upstream.on('error', () => client.close());
  upstream.on('close', () => { sockets.delete(upstream); client.close(); });
  client.on('close', () => upstream.close());
  client.on('error', () => upstream.terminate());
  client.on('message', (message, binary) => {
    if (upstream.readyState === WebSocket.CONNECTING && pending.length < 4) pending.push([message, binary]);
    else send(upstream, message, binary);
  });
  upstream.on('message', (message, binary) => {
    if (!binary) {
      const event = JSON.parse(message.toString());
      if (event.type === 'execution_start' && posts === 1) first ??= event.data.prompt_id;
      if (first && event.data?.prompt_id === first &&
        (event.type === 'execution_success' || event.type === 'executing' && event.data.node === null)) {
        suppressed.push(event.type);
        return;
      }
    }
    send(client, message, binary);
  });
});

let daemon;
try {
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const base = 'http://127.0.0.1:' + relay.address().port;
  process.env.COMFYUI_URL = base;
  const { ComfySidecarDaemon } = await import(pathToFileURL(path.resolve(bundle, 'dist', 'sidecar.mjs')));
  daemon = new ComfySidecarDaemon({ dataDir: path.join(temp, 'native'), reconcileIntervalMs: 100, staleRecoveryMs: 1000 });
  daemon.store.updateSettings({ autoDetect: false, notifyMode: 'none' });
  await daemon.start();
  await until(() => daemon.ws.getStatus().connected, 'sidecar WS');
  await until(() => daemon.ws.getStatus().serverFeatures?.supports_preview_metadata === true, 'ComfyUI feature negotiation');

  const token = randomUUID().replaceAll('-', ''), scope = 'fresh18-real-sidecar-' + token;
  const ids = [0x123456, 0xabcdef].map(color => ({
    color, id: 'job_' + randomUUID().replaceAll('-', ''),
  }));
  const createPlan = ({ color, id }) => ({
    prompt: {
      1: { class_type: 'EmptyImage', inputs: { width: 64, height: 64, batch_size: 1, color } },
      2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'fresh18-sidecar/' + token + '-' + color } },
    },
    studioScope: scope, mode: 'async', workflowName: 'Fresh 18 CPU test',
    endpoint: base, reservedJobId: id, noticePlan: null,
  });
  const batch = await daemon.batches.create({
    id: 'batch_' + token, scope, title: 'Fresh 18 CPU duration and recovery',
    endpoint: base, plans: ids.map(createPlan),
  });
  await until(() => daemon.batches.details(scope, batch.id).diagnostics.state === 'done', 'managed batch completion');
  assert.equal(posts, 2, 'each of the two distinct plans ran exactly once');
  assert.equal(wsConnections, 1, 'loss did not cause a socket reconnect');
  assert.deepEqual(suppressed.sort(), ['executing', 'execution_success']);
  assert.ok(histories.includes('/history/' + first), 'first job was independently read from exact history');
  const jobs = ids.map(({ id }) => daemon.store.getJob(id));
  assert.equal(jobs[0].promptId, first);
  const all = await (await read('/history')).json();
  assert.deepEqual(Object.keys(all).sort(), [...before, ...jobs.map(j => j.promptId)].sort());
  for (const [i, job] of jobs.entries()) {
    assert.equal(job.status, 'completed');
    assert.equal(all[job.promptId].prompt[3].agy_job_id, ids[i].id);
    assert.equal(all[job.promptId].prompt[2]['1'].inputs.color, ids[i].color);
    assert.equal(job.outputs.length, 1);
    const [{ filename, subfolder, type, localPath }] = job.outputs;
    assert.equal(type, 'output');
    assert.ok(filename.startsWith(token + '-' + ids[i].color));
    const bytes = Buffer.from(await (await read('/view?' + new URLSearchParams({ filename, subfolder, type }))).arrayBuffer());
    assert.deepEqual(await readFile(localPath), bytes);
    assert.equal(bytes.readUInt32BE(16), 64);
    assert.equal(bytes.readUInt32BE(20), 64);
  }
  console.log('PASS real ComfyUI CPU: first job lacked both WS end hints but recovered on exact history; two unique posts and byte-matching 64×64 archives, same WS connection, notifications disabled.');
} finally {
  daemon?.stop();
  for (const socket of sockets) socket.terminate();
  for (const socket of wss.clients) socket.terminate();
  await new Promise(resolve => wss.close(resolve));
  await new Promise(resolve => { relay.close(resolve); relay.closeAllConnections(); });
  await rm(temp, { recursive: true, force: true });
}
