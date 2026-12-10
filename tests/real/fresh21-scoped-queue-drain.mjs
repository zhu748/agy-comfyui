/** Optional real CPU: node tests/real/fresh21-scoped-queue-drain.mjs http://127.0.0.1:PORT [bundle]
 * Set AGY_SCOPED_DRAIN_FIRST_HISTORY_EMPTY=1 to simulate delayed history visibility at the proxy.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import WebSocket, { WebSocketServer } from 'ws';

const backend = new URL(process.argv[2]);
assert.ok(backend.port);
assert.equal(backend.href, 'http://127.0.0.1:' + backend.port + '/');
const root = path.resolve(process.argv[3] ?? fileURLToPath(new URL('../..', import.meta.url)));
const data = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh21-drain-cpu-'));
async function getJSON(route) {
  const response = await fetch(new URL(route, backend), { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.ok(response.ok, route + ' returned ' + response.status);
  return response.json();
}
const drain = Promise.withResolvers();
const requests = [], counts = [], dropped = [];
const delayHistory = process.env.AGY_SCOPED_DRAIN_FIRST_HISTORY_EMPTY === '1';
let connections = 0, historyReads = 0;
const upstreamSockets = new Set();
const proxy = createServer((req, res) => {
  const u = new URL(req.url, backend);
  requests.push([req.method, u.pathname]);
  if (u.origin !== backend.origin) return res.writeHead(400).end();
  if (req.method === 'GET' && u.pathname.startsWith('/history/')) {
    if (++historyReads === 1 && delayHistory)
      return res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  }
  const upstream = request(u, { method: req.method, headers: req.headers }, reply => {
    const forward = () => { if (!res.destroyed) { res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); } };
    if (req.method === 'POST' && u.pathname === '/prompt' && reply.statusCode === 200)
      void drain.promise.then(forward);
    else forward();
  });
  upstream.on('error', () => res.destroy());
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
});
const wss = new WebSocketServer({ server: proxy, path: '/ws' });
wss.on('connection', (client, req) => {
  connections++;
  const u = new URL('/ws', backend);
  u.protocol = 'ws:';
  u.search = new URL(req.url, backend).search;
  const ws = new WebSocket(u);
  upstreamSockets.add(ws);
  ws.on('message', (bytes, binary) => {
    if (binary || client.readyState !== WebSocket.OPEN) return;
    const m = JSON.parse(bytes.toString());
    if (!['status', 'feature_flags'].includes(m.type)) { dropped.push(m.type); return; }
    client.send(bytes.toString());
    const q = m.data?.status?.exec_info?.queue_remaining;
    if (m.type === 'status' && Number.isSafeInteger(q)) {
      const previous = counts.at(-1);
      counts.push(q);
      // Give the ACK-race fixture time to handle the forwarded WS frames
      // before allowing the otherwise normally successful upstream reply.
      if (previous > 0 && q === 0) setTimeout(drain.resolve, 100);
    }
  });
  ws.on('error', () => client.terminate());
  ws.on('close', () => { upstreamSockets.delete(ws); client.terminate(); });
  client.on('close', () => ws.terminate());
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const c = new Client({ name: 'fresh21-scoped-queue-drain-cpu', version: '1' });
try {
  const stats = await getJSON('/system_stats');
  assert.ok(stats.devices.some(d => d.type === 'cpu'), 'Use an isolated CPU backend.');
  assert.deepEqual(await getJSON('/queue'), { queue_running: [], queue_pending: [] });
  const before = new Set(Object.keys(await getJSON('/history')));
  const { mcpServers } = JSON.parse(await readFile(path.join(root, 'mcp_config.json'), 'utf8'));
  const args = mcpServers.comfyui.args.map(s => s.replaceAll('${PLUGIN_ROOT}', root));
  await c.connect(new StdioClientTransport({ command: process.execPath, args, env: {
    ...process.env, AGY_COMFYUI_NATIVE_HOST: '', AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_PREFLIGHT: '1',
    AGY_COMFYUI_DATA_DIR: path.join(data, 'native'), AGY_COMFY_HOME: path.join(data, 'legacy'),
  } }));
  async function ok(name, args) {
    const result = await c.callTool({ name: 'comfyui_' + name, arguments: args });
    assert.ok(!result.isError, name + ': ' + result.content[0]?.text);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  }
  const { sessionKey } = await ok('open_session', {});
  const scoped = (name, args = {}) => ok(name, { sessionKey, ...args });
  const { connection } = await scoped('connect', { url: 'http://127.0.0.1:' + proxy.address().port });
  const catalog = await scoped('list_nodes', { query: 'SaveImage' });
  assert.ok(catalog.nodes.includes('SaveImage'));
  const definition = await scoped('list_nodes', { className: 'SaveImage' });
  assert.ok(definition.nodes.SaveImage.input.required.filename_prefix);
  const graph = {
    1: { class_type: 'EmptyImage', inputs: { width: 57, height: 43, batch_size: 1, color: 0x327db9 } },
    2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'fresh21-scoped/drained' } },
  };
  const { workflow } = await scoped('import_workflow', { name: 'Scoped queue drain CPU', graph });
  const { job: initial } = await scoped('run_workflow', { workflowId: workflow.id, idempotencyKey: 'drained-cpu' });
  // Use passive get_job, so the exact history reads below belong to the
  // event-driven fallback, not to a separate outputs or reconnect request.
  let job;
  const deadline = Date.now() + 4000;
  do {
    ({ job } = await scoped('get_job', { jobId: initial.id }));
    if (job.status === 'succeeded') break;
    await new Promise(resolve => setTimeout(resolve, 40));
  } while (Date.now() < deadline);
  assert.equal(job.status, 'succeeded');
  assert.ok(counts.some((v, i) => v === 0 && counts[i - 1] > 0));
  assert.ok(dropped.includes('execution_success') && dropped.includes('executing'));
  assert.equal(connections, 1);
  const history = await getJSON('/history');
  assert.deepEqual(Object.keys(history).filter(id => !before.has(id)), [job.promptId]);
  const [, , , meta] = history[job.promptId].prompt;
  assert.equal(meta.client_id, connection.clientId);
  assert.equal(meta.agy_comfyui_job_id, job.id);
  assert.deepEqual(requests.filter(([method]) => method === 'POST'), [['POST', '/prompt']]);
  assert.deepEqual(requests.filter(([method, route]) => method === 'GET' && route.startsWith('/history')),
    Array.from({ length: delayHistory ? 2 : 1 }, () => ['GET', '/history/' + job.promptId]));
  const { outputs } = await scoped('get_outputs', { jobId: job.id });
  assert.equal(outputs.length, 1);
  const media = await scoped('get_media', { jobId: job.id, outputId: outputs[0].id, limit: 65536 });
  const png = Buffer.from(media.data, 'base64');
  assert.equal(png.readUInt32BE(16), 57);
  assert.equal(png.readUInt32BE(20), 43);
  assert.deepEqual(await getJSON('/queue'), { queue_running: [], queue_pending: [] });
  console.log(JSON.stringify({ cpuComfyVersion: stats.system.comfyui_version, counts, dropped, singleSocket: true,
    delayedHttpAck: true, delayHistory, historyReads, postRequests: 1, result: job.status, png: '57x43' }));
} finally {
  drain.resolve();
  await c.close();
  for (const ws of upstreamSockets) ws.terminate();
  for (const ws of wss.clients) ws.terminate();
  await new Promise(resolve => wss.close(resolve));
  await new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections(); });
  await rm(data, { recursive: true, force: true });
}
