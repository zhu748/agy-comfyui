import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import { ComfyWsMonitor } from '../src/comfyui/ws-monitor.ts';

async function fixture(t) {
  const listener = createServer();
  const server = new WebSocketServer({ server: listener });
  const registered = new Map(), allSockets = [];
  server.on('connection', (socket, req) => {
    const sid = new URL(req.url, 'http://localhost').searchParams.get('clientId');
    allSockets.push(socket);
    // Stock ComfyUI replaces the socket identified by this clientId on
    // connect, then unconditionally deletes the key in the old handler's
    // finally block. A second handshake before the first close loses events.
    registered.set(sid, socket);
    socket.once('close', () => registered.delete(sid));
    socket.send(JSON.stringify({ type: 'status', data: { sid, status: { exec_info: { queue_remaining: 0 } } } }));
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const monitor = new ComfyWsMonitor({ httpUrl: 'http://127.0.0.1:' + listener.address().port });
  t.after(async () => {
    monitor.stop();
    for (const sock of allSockets) sock.terminate();
    await new Promise(resolve => listener.close(resolve));
    server.close();
  });
  const firstStatus = once(monitor, 'status');
  await monitor.ready();
  await firstStatus;
  return { monitor, registered, allSockets };
}

test('forced reconnect serializes retirement of the old same-ID socket before opening a replacement', { timeout: 5000 }, async t => {
  const { monitor, registered, allSockets } = await fixture(t);
  const sid = monitor.getClientId();
  const old = registered.get(sid);
  const oldClosed = once(old, 'close');
  old.pause(); // Delay the device reading its close frame without blocking new handshakes.
  const newStatus = once(monitor, 'status');
  monitor.reconnectNow();
  monitor.reconnectNow(); // A duplicate request must not open another socket.
  assert.equal(monitor.getStatus().connected, false);
  await delay(150);
  old.resume();
  await oldClosed;
  await newStatus;
  assert.equal(allSockets.length, 2, 'only one replacement handshake');
  const replacement = registered.get(sid);
  assert.ok(replacement && replacement !== old, 'old handler cleanup must not erase the replacement');
  const progress = once(monitor, 'progress');
  replacement.send(JSON.stringify({ type: 'progress', data: { prompt_id: 'in-flight', node: '2', value: 1, max: 2 } }));
  assert.equal((await progress)[0].promptId, 'in-flight');
});

test('stopping while a forced replacement waits for close suppresses the pending handshake', { timeout: 5000 }, async t => {
  const { monitor, registered, allSockets } = await fixture(t);
  const old = registered.get(monitor.getClientId());
  const oldClosed = once(old, 'close');
  old.pause();
  monitor.reconnectNow();
  monitor.stop();
  await delay(150);
  assert.equal(allSockets.length, 1);
  old.resume();
  await oldClosed;
  assert.equal(monitor.getStatus().connected, false);
  const status = once(monitor, 'status');
  await monitor.ready();
  await status;
  assert.equal(allSockets.length, 2, 'a later explicit start still works');
});
