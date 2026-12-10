/** Optional stock CPU probe using the built sidecar and a loopback relay:
 * node tests/real/fresh22-batch-preflight.mjs http://127.0.0.1:PORT /path/to/bundle
 * The relay delays only the first stats preflight; all execution, history and media are real.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
if (!endpoint || !bundle) throw Error('Usage: node tests/real/fresh22-batch-preflight.mjs http://127.0.0.1:PORT /path/to/bundle');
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
let probeEntered, releaseProbe;
const entered = new Promise(resolve => { probeEntered = resolve; });
const gate = new Promise(resolve => { releaseProbe = resolve; });
let gateUsed = false;
const temp = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh22-real-sidecar-'));
process.env.AGY_COMFYUI_NO_POINTER = '1';
process.env.AGY_COMFY_HOME = path.join(temp, 'legacy');

let posts = 0;
const relay = createServer(async (req, res) => {
  if (!req.url?.startsWith('/') || req.url.startsWith('//')) return res.writeHead(400).end();
  const target = new URL(req.url, backend);
  if (target.origin !== backend.origin) return res.writeHead(400).end();
  if (req.method === 'POST' && req.url === '/prompt') posts++;
  if (req.method === 'GET' && target.pathname === '/system_stats' && !gateUsed) {
    gateUsed = true;
    probeEntered();
    await gate;
    if (res.destroyed) return;
  }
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
  upstream.on('message', (message, binary) => send(client, message, binary));
});

let fixture, child;
function runWatcher(file, dataDir) {
  const processHandle = spawn(process.execPath, [file], {
    env: { ...process.env, AGY_COMFYUI_DATA_DIR: dataDir }, stdio: ['ignore', 'ignore', 'inherit'],
  });
  return { processHandle, exited: once(processHandle, 'exit') };
}
async function stopWatcher(handle) {
  assert.equal(handle.processHandle.kill('SIGTERM'), true);
  const result = await Promise.race([
    handle.exited,
    delay(5000, undefined, { ref: false }).then(() => { throw Error('Sidecar did not exit after SIGTERM.'); }),
  ]);
  assert.deepEqual(result, [0, null]);
}
try {
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const base = 'http://127.0.0.1:' + relay.address().port;
  process.env.COMFYUI_URL = base;
  const file = path.resolve(bundle, 'dist', 'sidecar.mjs');
  const { ComfySidecarDaemon } = await import(pathToFileURL(file));
  const dataDir = path.join(temp, 'native');
  fixture = new ComfySidecarDaemon({ dataDir });
  fixture.store.updateSettings({ autoDetect: false, notifyMode: 'none', comfyUrl: base });
  const token = randomUUID().replaceAll('-', ''), scope = 'fresh22-real-sidecar-' + token;
  const ids = [0x123456, 0xabcdef].map(color => ({
    color, id: 'job_' + randomUUID().replaceAll('-', ''),
  }));
  const createPlan = ({ color, id }) => ({
    prompt: {
      1: { class_type: 'EmptyImage', inputs: { width: 64, height: 64, batch_size: 1, color } },
      2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'fresh22-sidecar/' + token + '-' + color } },
    },
    studioScope: scope, mode: 'async', workflowName: 'Fresh 22 CPU test',
    endpoint: base, reservedJobId: id, noticePlan: null,
  });
  // Stage using the same store API; this process never opens a socket or dispatches.
  const batch = await fixture.batches.create({
    id: 'batch_' + token, scope, title: 'Fresh 22 CPU preflight and recovery',
    endpoint: base, plans: ids.map(createPlan),
  });
  child = runWatcher(file, dataDir);
  await Promise.race([entered, delay(5000, undefined, { ref: false }).then(() => { throw Error('preflight gate not reached'); })]);
  assert.equal(fixture.batches.details(scope, batch.id).entries[0].status, 'unconfirmed');
  // Leave the relay blocked until the real command exits. A graceful exit
  // must cancel the read-only preflight and release the claim itself.
  await stopWatcher(child);
  child = undefined;
  const stopped = fixture.batches.details(scope, batch.id);
  assert.deepEqual(stopped.entries.map(entry => entry.status), ['staged', 'staged']);
  assert.equal(stopped.paused, false);
  assert.equal(posts, 0);
  assert.deepEqual(fixture.store.listJobs(), []);
  releaseProbe();
  child = runWatcher(file, dataDir);
  await until(() => fixture.batches.details(scope, batch.id).diagnostics.state === 'done', 'managed batch completion after restart');
  assert.equal(posts, 2, 'each of the two distinct plans ran exactly once');
  const jobs = ids.map(({ id }) => fixture.store.getJob(id));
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
  await stopWatcher(child);
  child = undefined;
  console.log('PASS real ComfyUI ' + stats.system.comfyui_version + ' CPU: stopped sidecar during HTTP preflight, released staged claim with zero POSTs, restarted from same data dir, two unique POSTs and byte-matching 64×64 archives, notifications disabled.');
} finally {
  releaseProbe();
  await fixture?.stop();
  if (child) { child.processHandle.kill('SIGKILL'); await child.exited.catch(() => {}); }
  for (const socket of sockets) socket.terminate();
  for (const socket of wss.clients) socket.terminate();
  await new Promise(resolve => wss.close(resolve));
  await new Promise(resolve => { relay.close(resolve); relay.closeAllConnections(); });
  await rm(temp, { recursive: true, force: true });
}
