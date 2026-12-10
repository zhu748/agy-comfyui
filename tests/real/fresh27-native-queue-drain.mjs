// Optional real CPU: node tests/real/fresh27-native-queue-drain.mjs http://127.0.0.1:PORT [bundle]
// Requires an empty isolated stock device; only the socket event projection and read timing are simulated.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';

const backend = new URL(process.argv[2]);
assert.ok(backend.port);
assert.equal(backend.href, 'http://127.0.0.1:' + backend.port + '/');
const bundle = path.resolve(process.argv[3] ?? fileURLToPath(new URL('../..', import.meta.url)));
const data = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh27-native-drain-cpu-'));
async function read(route) {
  const response = await fetch(new URL(route, backend), { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.ok(response.ok, route + ' returned ' + response.status);
  return response.json();
}
const counts = [], dropped = [], requests = [];
const afterDrain = Promise.withResolvers();
const upstreamSockets = new Set();
let connections = 0, historyReads = 0;
const proxy = createServer((req, res) => {
  const target = new URL(req.url, backend);
  if (target.origin !== backend.origin) return res.writeHead(400).end();
  requests.push([req.method, target.pathname]);
  if (req.method === 'GET' && target.pathname.startsWith('/history/') && ++historyReads === 1) {
    // Hold actual stock history visibility for one probe, without changing its storage.
    return res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  }
  const upstream = request(target, { method: req.method, headers: req.headers }, reply => {
    const forward = () => { if (!res.destroyed) { res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); } };
    if (req.method === 'POST' && target.pathname === '/prompt' && reply.statusCode === 200)
      void afterDrain.promise.then(forward);
    else forward();
  });
  upstream.on('error', () => res.destroy());
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
});
const wss = new WebSocketServer({ server: proxy, path: '/ws' });
wss.on('connection', (client, req) => {
  connections++;
  const target = new URL('/ws', backend);
  target.protocol = 'ws:';
  target.search = new URL(req.url, backend).search;
  const socket = new WebSocket(target);
  upstreamSockets.add(socket);
  socket.on('message', (bytes, binary) => {
    if (binary || client.readyState !== WebSocket.OPEN) return;
    const m = JSON.parse(bytes.toString());
    if (!['status', 'feature_flags'].includes(m.type)) { dropped.push(m.type); return; }
    client.send(bytes.toString());
    const count = m.data?.status?.exec_info?.queue_remaining;
    if (m.type === 'status' && Number.isSafeInteger(count)) {
      const previous = counts.at(-1);
      counts.push(count);
      if (previous > 0 && count === 0) setTimeout(() => afterDrain.resolve(), 100);
    }
  });
  client.on('message', (bytes, binary) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(bytes, { binary });
  });
  socket.on('error', () => client.terminate());
  socket.on('close', () => { upstreamSockets.delete(socket); client.terminate(); });
  client.on('close', () => socket.terminate());
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
let daemon;
try {
  const stats = await read('/system_stats');
  assert.ok(stats.devices.some(device => device.type === 'cpu'));
  assert.deepEqual(await read('/queue'), { queue_running: [], queue_pending: [] });
  assert.deepEqual(await read('/history'), {});
  process.env.AGY_COMFYUI_NO_POINTER = '1';
  const { ComfySidecarDaemon } = await import(pathToFileURL(path.join(bundle, 'dist/sidecar.mjs')));
  daemon = new ComfySidecarDaemon({ dataDir: data, reconcileIntervalMs: 60_000 });
  daemon.store.updateSettings({ comfyUrl: 'http://127.0.0.1:' + proxy.address().port, autoDetect: false, notifyMode: 'none' });
  const initial = once(daemon.ws, 'status');
  await daemon.start();
  await initial;
  const offer = await daemon.jobManager.submitWorkflow({
    prompt: {
      1: {class_type: 'EmptyImage', inputs: {width: 57, height: 43, batch_size: 1, color: 0x327db9}},
      2: {class_type: 'SaveImage', inputs: {images: ['1', 0], filename_prefix: 'fresh27-native-quiet'}},
    },
    workflowName: 'Native queue drain', studioScope: 'fresh27-native-quiet', mode: 'async', noticePlan: null,
  });
  // Do not invoke wait/get/reconcile tools; observe only local persisted state.
  for (let i = 0; daemon.store.getJob(offer.id).status !== 'completed' && i < 150; i++) await wait(20);
  const job = daemon.store.getJob(offer.id);
  assert.equal(job.status, 'completed', 'One verified drain should recover an asynchronously submitted native job.');
  assert.equal(job.outputs.length, 1);
  const png = await readFile(job.outputs[0].localPath);
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [57, 43]);
  assert.ok(counts.some((value, i) => value === 0 && counts[i - 1] > 0));
  assert.ok(dropped.includes('execution_success') && dropped.includes('executing'));
  assert.equal(connections, 1);
  const history = await read('/history');
  assert.deepEqual(Object.keys(history), [job.promptId]);
  const [, , , meta] = history[job.promptId].prompt;
  assert.equal(meta.client_id, daemon.ws.getClientId());
  assert.equal(meta.agy_job_id, job.id);
  assert.deepEqual(requests.filter(([method]) => method === 'POST'), [['POST', '/prompt']]);
  assert.deepEqual(requests.filter(([method, route]) => method === 'GET' && route.startsWith('/history')),
    [['GET', '/history/' + job.promptId], ['GET', '/history/' + job.promptId]]);
  assert.equal(requests.filter(([method, route]) => method === 'GET' && route === '/queue').length, 0);
  console.log('PASS ComfyUI ' + stats.system.comfyui_version + ' CPU: 1 POST, 1 continuous socket, 2 exact history reads, 0 queue GETs; passive 57×43 PNG archive.');
} finally {
  afterDrain.resolve();
  await daemon?.stop();
  for (const socket of upstreamSockets) socket.terminate();
  for (const client of wss.clients) client.terminate();
  await Promise.all([new Promise(resolve => wss.close(resolve)), new Promise(resolve => {
    proxy.close(resolve);
    proxy.closeAllConnections();
  })]);
  await rm(data, { recursive: true, force: true });
}
