import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { ComfyClient } from '../src/comfyui/client.ts';
import { ComfyWsMonitor } from '../src/comfyui/ws-monitor.ts';

test('explicit /api mount uses exactly one namespace for HTTP and WebSocket, without retrying writes', { timeout: 10000 }, async t => {
  const seen = [];
  const http = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    seen.push([req.method, url.pathname]);
    const respond = (v, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(v));
    };
    if (req.method === 'GET' && url.pathname === '/device/api/system_stats')
      return respond({ system: { os: 'mock' }, devices: [] });
    if (req.method === 'GET' && url.pathname === '/device/api/v2/userdata') {
      assert.equal(url.searchParams.get('path'), 'workflows');
      return respond([{ type: 'file', path: 'smoke.json' }]);
    }
    if (req.method === 'POST' && url.pathname === '/device/api/jobs/abc/cancel') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), {});
      return respond({ cancelled: true });
    }
    return respond({}, 404);
  });
  const ws = new WebSocketServer({ server: http, path: '/device/api/ws' });
  ws.on('connection', (_socket, req) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    assert.equal(url.searchParams.get('clientId'), 'round16-fixture');
    seen.push(['WS', url.pathname]);
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + http.address().port + '/device/api';
  const client = new ComfyClient(base);
  const monitor = new ComfyWsMonitor({ httpUrl: base, clientId: 'round16-fixture' });
  t.after(async () => {
    monitor.stop();
    for (const socket of ws.clients) socket.terminate();
    await new Promise(resolve => ws.close(resolve));
    const closed = new Promise(resolve => http.close(resolve));
    http.closeAllConnections();
    await closed;
  });
  assert.deepEqual(await client.listUserDataWorkflows(), ['smoke.json']);
  assert.equal(await client.cancelRunningPrompt('abc'), true);
  await assert.rejects(client.getModels('missing'), /HTTP 404/);
  await monitor.ready(1000);
  assert.deepEqual(seen, [
    ['GET', '/device/api/v2/userdata'],
    ['GET', '/device/api/system_stats'],
    ['POST', '/device/api/jobs/abc/cancel'],
    ['GET', '/device/api/models/missing'],
    ['WS', '/device/api/ws'],
  ]);
});

test('optional read alias and HTML proxy fallback cannot switch the namespace used for queue writes', { timeout: 10000 }, async t => {
  const seen = [];
  const http = createServer(async (req, res) => {
    const route = req.method + ' ' + req.url;
    seen.push(route);
    if (route === 'GET /api/models/checkpoints') return res.end('["fixture.safetensors"]');
    if (route === 'GET /api/system_stats') {
      res.setHeader('Content-Type', 'text/html');
      return res.end('<html>Fallback shell</html>');
    }
    if (route === 'GET /queue') return res.end('{"queue_running":[],"queue_pending":[]}');
    if (route === 'POST /queue') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), { clear: true });
      return res.end();
    }
    res.writeHead(404).end('{}');
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    const closed = new Promise(resolve => http.close(resolve));
    http.closeAllConnections();
    await closed;
  });
  const client = new ComfyClient('http://127.0.0.1:' + http.address().port);
  assert.deepEqual(await client.getModels('checkpoints'), ['fixture.safetensors']);
  await client.clearPendingQueue();
  assert.deepEqual(seen, [
    'GET /models/checkpoints', 'GET /api/models/checkpoints',
    'GET /system_stats', 'GET /api/system_stats', 'GET /queue', 'POST /queue',
  ]);
});

test('a valid namespaced core probe selects the namespace for a single write', { timeout: 10000 }, async t => {
  const seen = [];
  const http = createServer((req, res) => {
    const route = req.method + ' ' + req.url;
    seen.push(route);
    if (route === 'GET /api/system_stats') return res.end('{"system":{},"devices":[]}');
    if (route === 'POST /api/queue') return res.end();
    res.writeHead(404).end('{}');
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    const closed = new Promise(resolve => http.close(resolve));
    http.closeAllConnections();
    await closed;
  });
  const client = new ComfyClient('http://127.0.0.1:' + http.address().port);
  await client.clearPendingQueue();
  assert.deepEqual(seen, ['GET /system_stats', 'GET /api/system_stats', 'POST /api/queue']);
});
