import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { JobEngine } from '../../../src/scoped/engine/index.ts';
import { graph, mock, until } from '../engine/mock.mjs';

async function candidate(t) {
  let posts = 0;
  const opened = Promise.withResolvers();
  const wss = new WebSocketServer({ noServer: true });
  const srv = createServer((req, res) => {
    if (req.url === '/prompt') {
      posts++;
      res.writeHead(500);
      return res.end('{}');
    }
    res.setHeader('content-type', 'application/json');
    const k = req.url.startsWith('/object_info/') ? decodeURIComponent(req.url.split('/').at(-1)) : undefined;
    res.end(JSON.stringify(k ? { [k]: {} } : {
      system: { os: 'fixture', comfyui_version: 'fixture' }, devices: [{ name: 'CPU' }],
    }));
  });
  srv.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => {
    const sid = new URL(req.url, 'http://127.0.0.1').searchParams.get('clientId');
    opened.resolve({ ws, sid });
  }));
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    await new Promise(resolve => { srv.close(resolve); srv.closeAllConnections(); });
  });
  const send = (ws, data = {}) => ws.send(JSON.stringify({
    type: 'status', data: { status: { exec_info: { queue_remaining: 4 } }, ...data },
  }));
  return { url: 'http://127.0.0.1:' + srv.address().port, opened: opened.promise, send, posts: () => posts };
}

for (const method of ['connect', 'update_settings']) {
  test('a wrong scoped candidate welcome preserves the prior device through ' + method, { timeout: 10000 }, async t => {
    const original = await mock(), other = await candidate(t);
    const home = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh19-stage-ws-'));
    const owner = new Broker(home), peer = new Broker(home);
    t.after(async () => {
      await Promise.allSettled([peer.close(), owner.close()]);
      await original.stop();
      await rm(home, { recursive: true, force: true });
    });
    const { sessionKey } = await owner.call('open_session', {});
    await owner.call('connect', { sessionKey, url: original.base });
    const initialWs = [...original.sockets.values()][0];
    let settled = false;
    const proposal = peer.call(method, {
      sessionKey, [method === 'connect' ? 'url' : 'baseUrl']: other.url,
    }).finally(() => { settled = true; });
    const outcome = proposal.then(value => ({ value }), error => ({ error }));
    const { ws } = await other.opened;
    other.send(ws); // A generic queue update isn't this connection's welcome.
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(settled, false);
    const persisted = async () =>
      JSON.parse(await readFile(path.join(home, 'studios', sessionKey, 'state.json'))).settings.baseUrl;
    assert.equal(await persisted(), original.base);
    other.send(ws, { sid: 'another-client' });
    assert.match((await outcome).error?.message ?? '', /different WebSocket client identifier/);
    const readback = await owner.call('system_info', { sessionKey });
    assert.equal(readback.connection.baseUrl, original.base);
    assert.equal(readback.connection.connected, true);
    assert.equal(await persisted(), original.base);
    assert.equal([...original.sockets.values()][0], initialWs);
  });
}

test('scoped start cannot dispatch a prompt on a socket upgrade without a welcome', { timeout: 5000 }, async t => {
  const other = await candidate(t);
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh19-wait-ws-'));
  const engine = await JobEngine.open({ dataDir: home, baseUrl: other.url, connectTimeoutMs: 600 });
  t.after(async () => {
    await engine.close();
    await rm(home, { recursive: true, force: true });
  });
  const attempt = engine.run({ scope: 'studio', workflow: graph, idempotencyKey: 'no-false-readiness' });
  const result = assert.rejects(attempt, /did not confirm the client identifier/);
  const { ws } = await other.opened;
  other.send(ws);
  await result;
  assert.equal(other.posts(), 0);
  assert.equal(engine.findByKey('studio', 'no-false-readiness'), undefined);
  assert.equal(engine.connection().connected, false);
});

test('simultaneous scoped connects share one socket, only accepting the exact welcome', { timeout: 5000 }, async t => {
  const other = await candidate(t);
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh19-good-ws-'));
  const engine = await JobEngine.open({ dataDir: home, baseUrl: other.url, connectTimeoutMs: 1000 });
  t.after(async () => {
    await engine.close();
    await rm(home, { recursive: true, force: true });
  });
  const ac = new AbortController();
  const abandoned = engine.connect(undefined, ac.signal);
  const stopped = assert.rejects(abandoned, { name: 'AbortError' });
  const surviving = engine.connect();
  const { ws, sid } = await other.opened;
  assert.equal(engine.connection().ws, 'connecting');
  ac.abort();
  await stopped;
  other.send(ws, { sid });
  const response = await surviving;
  assert.equal(response.connected, true);
  assert.equal(response.queueRemaining, 4);
  const closed = new Promise(resolve => ws.once('close', resolve));
  other.send(ws, { sid: '' });
  await closed;
  await until(() => !engine.connection().connected);
});

test('an abandoned first scoped readiness check closes the same-device handshake without enabling background reconnect',
  { timeout: 7000 }, async t => {
    const other = await candidate(t);
    const home = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh28-ws-no-readers-'));
    const engine = await JobEngine.open({ dataDir: home, baseUrl: other.url, connectTimeoutMs: 1600 });
    t.after(async () => {
      await engine.close();
      await rm(home, { recursive: true, force: true });
    });
    const stop = new AbortController();
    const abandoned = engine.run({ scope: 'studio', workflow: graph, idempotencyKey: 'abandoned-ready' }, stop.signal);
    const rejected = assert.rejects(abandoned, { name: 'AbortError' });
    const { ws } = await other.opened;
    const closed = Promise.withResolvers();
    ws.once('close', closed.resolve);
    stop.abort();
    await rejected;
    // The server intentionally withholds its welcome. Don't allow handshake
    // timeout or a later autonomous reconnect to stand in for reader cleanup.
    const result = await Promise.race([closed.promise.then(() => 'closed'),
      new Promise(resolve => setTimeout(resolve, 500, 'still open'))]);
    assert.equal(result, 'closed');
    assert.equal(engine.connection().ws, 'disconnected');
    assert.equal(engine.findByKey('studio', 'abandoned-ready'), undefined);
    assert.equal(other.posts(), 0);
  });
