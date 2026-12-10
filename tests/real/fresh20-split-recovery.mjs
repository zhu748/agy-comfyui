/**
 * Optional real CPU test: node tests/real/fresh20-split-recovery.mjs http://127.0.0.1:PORT /path/to/bundle
 * The fixture proxy suppresses live events and can fail queue reads independently.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';

const [raw, bundle] = process.argv.slice(2);
if (!raw || !bundle) throw Error('Pass an isolated stock 127.0.0.1 CPU ComfyUI endpoint and bundle root.');
const backend = new URL(raw);
assert.equal(backend.protocol, 'http:');
assert.equal(backend.hostname, '127.0.0.1');
assert.equal(backend.pathname + backend.search + backend.hash, '/');
assert.equal(backend.username + backend.password, '');
async function get(route) {
  const response = await fetch(new URL(route, backend), { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.ok(response.ok, route + ' HTTP ' + response.status);
  return response;
}
async function until(fn, ms = 8000) {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw Error('Timed out waiting for exact CPU execution evidence.');
}
const stats = await (await get('/system_stats')).json();
assert.ok(stats.devices.some(device => device.type === 'cpu'));
assert.deepEqual(await (await get('/queue')).json(), { queue_running: [], queue_pending: [] });
const preExisting = Object.keys(await (await get('/history')).json());
const temp = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh20-split-real-'));
const traffic = [];
let readback = false;
const proxy = createServer((incoming, reply) => {
  const url = new URL(incoming.url, backend);
  traffic.push([incoming.method, url.pathname]);
  if (incoming.method === 'GET') {
    if (readback && ['/queue', '/api/queue'].includes(url.pathname)) {
      reply.writeHead(503, { 'content-type': 'application/json' });
      reply.end('{"error":"queue proxy unavailable"}');
      return;
    }
    if (!readback && /^\/(?:api\/)?history\//.test(url.pathname)) {
      reply.writeHead(200, { 'content-type': 'application/json' });
      reply.end('{}');
      return;
    }
  }
  // Resolve HTTP paths against the explicitly isolated loopback server only.
  const endpoint = new URL(url.pathname + url.search, backend);
  assert.equal(endpoint.origin, backend.origin);
  const upstream = request(endpoint, { method: incoming.method, headers: incoming.headers }, response => {
    reply.writeHead(response.statusCode, response.headers);
    response.pipe(reply);
  });
  upstream.on('error', () => reply.destroy());
  reply.on('close', () => upstream.destroy());
  incoming.pipe(upstream);
});
const wss = new WebSocketServer({ server: proxy, path: '/ws' });
const sockets = new Set();
wss.on('connection', (client, req) => {
  const endpoint = new URL('/ws', backend);
  endpoint.protocol = 'ws:';
  endpoint.search = new URL(req.url, backend).search;
  const upstream = new WebSocket(endpoint);
  sockets.add(upstream);
  upstream.on('message', (data, binary) => {
    if (binary || client.readyState !== WebSocket.OPEN) return;
    const type = JSON.parse(data.toString()).type;
    if (['status', 'feature_flags'].includes(type)) client.send(data.toString());
  });
  upstream.on('error', () => client.terminate());
  upstream.on('close', () => sockets.delete(upstream));
  client.on('close', () => upstream.terminate());
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
process.env.AGY_COMFYUI_NO_POINTER = '1';
const endpoint = 'http://127.0.0.1:' + proxy.address().port;
let daemon;
try {
  const { ComfySidecarDaemon } = await import(pathToFileURL(path.resolve(bundle, 'dist', 'sidecar.mjs')));
  daemon = new ComfySidecarDaemon({ dataDir: temp });
  daemon.store.updateSettings({ comfyUrl: endpoint, autoDetect: false, notifyMode: 'none' });
  await daemon.start();
  const job = await daemon.jobManager.submitWorkflow({
    prompt: {
      1: { class_type: 'EmptyImage', inputs: { width: 56, height: 44, batch_size: 1, color: 0x43a76b } },
      2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'fresh20-runtime/recovered' } },
    },
    mode: 'async', workflowName: 'Actual recovery split', noticePlan: null,
  });
  assert.equal(job.submissionStatus, 'accepted');
  const hist = await until(async () => (await (await get('/history/' + job.promptId)).json())[job.promptId]);
  assert.equal(hist.prompt[3].agy_job_id, job.id);
  assert.equal(hist.status.completed, true);
  assert.equal(daemon.store.getJob(job.id).status, 'queued', 'no terminal WS or exact history reached the submitting process');
  daemon.stop();
  readback = true;
  const fromRestart = traffic.length;
  daemon = new ComfySidecarDaemon({ dataDir: temp });
  await daemon.start();
  await daemon.ws.ready();
  const final = await until(() => {
    const row = daemon.store.getJob(job.id);
    return row?.status === 'completed' && row;
  }, 4000);
  const [{ filename, subfolder, type, localPath }] = final.outputs;
  const bytes = Buffer.from(await (await get('/view?' + new URLSearchParams({ filename, subfolder, type }))).arrayBuffer());
  assert.deepEqual(await readFile(localPath), bytes);
  assert.equal(bytes.readUInt32BE(16), 56);
  assert.equal(bytes.readUInt32BE(20), 44);
  assert.deepEqual(Object.keys(await (await get('/history')).json()).filter(id => !preExisting.includes(id)), [job.promptId]);
  assert.deepEqual(await (await get('/queue')).json(), { queue_running: [], queue_pending: [] });
  const restartTraffic = traffic.slice(fromRestart);
  assert.ok(restartTraffic.some(([method, route]) => method === 'GET' && route.endsWith('/queue')));
  assert.ok(restartTraffic.some(([method, route]) => method === 'GET' && route.endsWith('/history/' + job.promptId)));
  assert.deepEqual(traffic.filter(([method]) => method === 'POST'), [['POST', '/prompt']]);
  console.log('PASS stock ComfyUI', stats.system.comfyui_version, 'CPU: held terminal WebSocket, refused both queue routes, restarted distributed sidecar, recovered exact 56×44 PNG byte-for-byte, one POST, no notifications.');
} finally {
  daemon?.stop();
  for (const s of sockets) s.terminate();
  for (const s of wss.clients) s.terminate();
  await new Promise(resolve => wss.close(resolve));
  await new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections(); });
  await rm(temp, { recursive: true, force: true });
}
