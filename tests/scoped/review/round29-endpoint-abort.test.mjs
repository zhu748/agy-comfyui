import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { JobEngine } from '../../../src/scoped/engine/index.ts';
import { mock, until } from '../engine/mock.mjs';

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r29-endpoint-abort-'));
  const original = await mock();
  const owner = new Broker(home), peer = new Broker(home);
  t.after(async () => {
    await Promise.allSettled([owner.close(), peer.close()]);
    await original.stop();
    await rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await owner.call('open_session', {});
  const call = (method, args = {}, signal) => owner.call(method, { sessionKey, ...args }, signal);
  const callPeer = (method, args = {}, signal) => peer.call(method, { sessionKey, ...args }, signal);
  await call('connect', { url: original.base });
  const savedEndpoint = async () =>
    JSON.parse(await readFile(path.join(home, 'studios', sessionKey, 'state.json'), 'utf8')).settings.baseUrl;
  const abandonedPeerRequest = () => {
    const closed = Promise.withResolvers();
    const observe = (_req, res) => res.once('close', () => {
      if (!res.writableEnded) {
        owner.http.removeListener('request', observe);
        closed.resolve();
      }
    });
    owner.http.on('request', observe);
    return closed.promise;
  };
  return { original, call, callPeer, savedEndpoint, abandonedPeerRequest };
}

for (const method of ['connect', 'update_settings']) {
  test('scoped ' + method + ' releases its gate when a peer abandons HTTP preflight', { timeout: 10000 }, async t => {
    const f = await fixture(t);
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const candidate = await mock({ onStats: async () => {
      entered.resolve();
      await release.promise;
    } });
    t.after(() => candidate.stop());
    const controller = new AbortController(), args = method === 'connect'
      ? { url: candidate.base } : { baseUrl: candidate.base };
    const proposal = f.callPeer(method, args, controller.signal).catch(e => e);
    let read;
    try {
      await entered.promise;
      controller.abort();
      assert.equal((await proposal).name, 'AbortError');
      // system_info takes a device read gate and therefore cannot bypass a
      // pending endpoint write. It must complete without releasing the mock.
      read = f.call('system_info');
      const result = await Promise.race([read, new Promise(resolve => {
        const timeout = setTimeout(resolve, 1200, null);
        read.finally(() => clearTimeout(timeout)).catch(() => {});
      })]);
      assert.equal(result?.connection?.baseUrl, f.original.base);
      assert.equal(await f.savedEndpoint(), f.original.base);
      assert.equal(candidate.wsCount, 0);
    } finally {
      release.resolve();
      await Promise.allSettled([proposal, read]);
    }
  });
}

test('scoped connect abandoned during the candidate WebSocket handshake never commits the replacement', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), upgradeClosed = Promise.withResolvers();
  const candidate = createServer((req, res) => res.end(JSON.stringify({
    system: { os: 'mock', comfyui_version: 'fixture' },
    devices: [{ name: 'Candidate CPU' }],
  })));
  const wss = new WebSocketServer({ noServer: true });
  candidate.on('upgrade', (req, socket, head) => {
    socket.once('close', upgradeClosed.resolve);
    socket.once('end', () => socket.destroy());
    socket.resume();
    entered.resolve();
    void release.promise.then(() => {
      if (!socket.destroyed) wss.handleUpgrade(req, socket, head, () => {});
    });
  });
  await new Promise(resolve => candidate.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    candidate.closeAllConnections();
    await new Promise(resolve => candidate.close(resolve));
  });
  const controller = new AbortController();
  const abandoned = f.abandonedPeerRequest();
  const originalSocket = [...f.original.sockets.values()][0];
  assert.ok(originalSocket);
  const proposal = f.callPeer('connect', { url: 'http://127.0.0.1:' + candidate.address().port },
    controller.signal).catch(e => e);
  try {
    await entered.promise;
    controller.abort();
    assert.equal((await proposal).name, 'AbortError');
    // Wait until the broker owner observed the HTTP disconnect, not merely
    // until undici rejected on the peer. Its pending RPC socket then closes.
    await abandoned;
    const result = await f.call('system_info');
    assert.equal(result.connection.baseUrl, f.original.base);
    assert.equal(result.connection.connected, true);
    assert.equal([...f.original.sockets.values()][0], originalSocket, 'never replace the original working WS');
    assert.equal(await f.savedEndpoint(), f.original.base);
    // The held candidate upgrade closes without the mock sending its
    // handshake, and the device-read gate above has already released.
    await upgradeClosed.promise;
  } finally {
    release.resolve();
    await proposal;
  }
  await until(() => wss.clients.size === 0);
});

test('scoped detection cancelled during a focused scan does not probe its next candidate', { timeout: 10000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r29-detect-abort-'));
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const first = await mock({ onStats: async () => { entered.resolve(); await release.promise; } });
  const second = await mock();
  const engine = await JobEngine.open({ dataDir: home });
  t.after(async () => {
    await Promise.all([engine.close(), first.stop(), second.stop()]);
    await rm(home, { recursive: true, force: true });
  });
  const controller = new AbortController();
  const scan = engine.detect([first.port, second.port], controller.signal).catch(e => e);
  try {
    await entered.promise;
    controller.abort();
    assert.equal((await scan).name, 'AbortError');
    assert.equal(first.wsCount, 0);
    assert.deepEqual(second.requests, []);
  } finally {
    release.resolve();
    await scan;
  }
});

test('the scoped coordinator releases the first same-device WebSocket when its only peer leaves',
  { timeout: 8000 }, async t => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh28-idle-ws-'));
    const seed = new Broker(home), owner = new Broker(home), peer = new Broker(home);
    const upgrades = [];
    const wss = new WebSocketServer({ noServer: true });
    const device = createServer((req, res) => res.end(JSON.stringify({
      system: { os: 'mock', comfyui_version: 'fixture' }, devices: [{ name: 'CPU' }],
    })));
    device.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => {
      const sid = new URL(req.url, 'http://127.0.0.1').searchParams.get('clientId');
      const closed = Promise.withResolvers();
      ws.once('close', closed.resolve);
      upgrades.push({ ws, sid, closed: closed.promise });
    }));
    await new Promise(resolve => device.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      await Promise.allSettled([seed.close(), owner.close(), peer.close()]);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      await new Promise(resolve => { device.close(resolve); device.closeAllConnections(); });
      await rm(home, { recursive: true, force: true });
    });
    const url = 'http://127.0.0.1:' + device.address().port;
    const { sessionKey } = await seed.call('open_session', {});
    const firstUse = seed.call('connect', { sessionKey, url });
    const initial = await until(() => upgrades[0]);
    const welcome = ({ ws, sid }) => ws.send(JSON.stringify({
      type: 'status', data: { sid, status: { exec_info: { queue_remaining: 0 } } },
    }));
    welcome(initial);
    assert.equal((await firstUse).connection.connected, true);
    // A fresh owner must use these exact saved settings but have no automatic
    // reconnect state, no live job and no surviving callers yet.
    await seed.close();
    await initial.closed;
    assert.equal((await owner.call('system_info', { sessionKey })).connection.ws, 'disconnected');

    const stop = new AbortController();
    const abandoned = assert.rejects(peer.call('connect', { sessionKey, url }, stop.signal), { name: 'AbortError' });
    const handshake = await until(() => upgrades[1]);
    stop.abort();
    await abandoned;
    const assertClosed = AbortSignal.timeout(600);
    const closed = await Promise.race([handshake.closed.then(() => true),
      new Promise(resolve => assertClosed.addEventListener('abort', () => resolve(false), { once: true }))]);
    assert.equal(closed, true, 'server saw close without supplying the required welcome');
    assert.equal((await owner.call('system_info', { sessionKey })).connection.ws, 'disconnected');
    assert.equal(upgrades.length, 2);

    const retry = owner.call('connect', { sessionKey, url });
    const live = await until(() => upgrades[2]);
    welcome(live);
    assert.equal((await retry).connection.connected, true);
  });
