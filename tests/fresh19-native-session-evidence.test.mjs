import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComfySidecarDaemon } from '../dist/sidecar.mjs';
import { mock, PNG, until } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';

async function fixture(t, options = {}) {
  const device = await mock(options);
  const temp = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh19-ws-'));
  const daemon = new ComfySidecarDaemon({ dataDir: temp });
  daemon.store.updateSettings({ comfyUrl: device.base, autoDetect: false, notifyMode: 'none' });
  t.after(async () => {
    daemon.stop();
    await device.stop();
    await rm(temp, { recursive: true, force: true });
  });
  await daemon.start();
  await until(() => daemon.ws.getStatus().connected);
  return { daemon, device, sid: daemon.ws.getClientId() };
}

async function flush(socket, monitor, count) {
  const status = once(monitor, 'status');
  socket.send(JSON.stringify({ type: 'status', data: { status: { exec_info: { queue_remaining: count } } } }));
  await status;
}

test('native sidecar reconnect only restores anonymous output for a uniquely socket-bound queue identity', { timeout: 8000 }, async t => {
  let duplicate;
  const { daemon, device, sid } = await fixture(t, {
    onQueueSnapshot(q) { if (duplicate) q.queue_pending.push([3, duplicate, {}, {}, []]); },
  });
  const previews = [];
  daemon.ws.on('preview', data => previews.push(data.promptId));
  const frame = Buffer.concat([Buffer.from([0, 0, 0, 1, 0, 0, 0, 2]), PNG]);
  const reconnect = async () => {
    // Observe completion of the production reconnect refresh, not merely
    // the WS handshake, before sending the legacy frame under test.
    let refreshed;
    const original = daemon.ws.refreshRunningIds.bind(daemon.ws);
    daemon.ws.refreshRunningIds = (...args) => refreshed = original(...args);
    try {
      const open = once(daemon.ws, 'reconnected');
      daemon.ws.reconnectNow();
      await open;
      await refreshed;
    } finally {
      daemon.ws.refreshRunningIds = original;
    }
    const socket = device.sockets.get(sid);
    socket.send(frame);
    await flush(socket, daemon.ws, 1);
  };

  device.queue.set('other-socket', { state: 'running', d: { client_id: 'foreign-client' } });
  await reconnect();
  assert.deepEqual(previews, [], 'global queue membership alone must not enroll a foreign prompt');
  device.queue.clear();
  device.queue.set('missing-client', { state: 'running', d: {} });
  await reconnect();
  assert.deepEqual(previews, [], 'missing metadata cannot identify the current client');
  device.queue.clear();
  device.queue.set('local-prompt', { state: 'running', d: { client_id: sid } });
  duplicate = 'local-prompt';
  await reconnect();
  assert.deepEqual(previews, [], 'a duplicate in pending and running is conflicting evidence');
  duplicate = undefined;
  await reconnect();
  assert.deepEqual(previews, ['local-prompt'], 'a uniquely matching row restores legacy output after reconnect');
});

test('anonymous execution failure is only a history hint, never a durable failure or error text', { timeout: 8000 }, async t => {
  const { daemon, device, sid } = await fixture(t, {
    objectInfo: {
      EmptyImage: { input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
        output: ['IMAGE'], python_module: 'nodes' },
      SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
        output: [], output_node: true, python_module: 'nodes' },
    },
  });
  const job = await daemon.jobManager.submitWorkflow({
    prompt: {
      1: { class_type: 'EmptyImage', inputs: { width: 64, height: 64, batch_size: 1, color: 0 } },
      2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'Evidence' } },
    },
    mode: 'async', workflowName: 'Test', noticePlan: null,
  });
  const socket = device.sockets.get(sid);
  device.event(job.promptId, 'execution_start');
  socket.send(JSON.stringify({
    type: 'execution_error', data: { exception_message: 'foreign or stale error body' },
  }));
  await flush(socket, daemon.ws, 1);
  const pending = daemon.store.getJob(job.id);
  assert.equal(pending.status, 'running');
  assert.equal(pending.error, undefined);
  assert.ok(pending.historySignalAt, 'retain a bounded read-only recovery path');
  await until(() => device.requests.includes('GET /history/' + job.promptId));

  device.event(job.promptId, 'execution_start');
  socket.send(JSON.stringify({ type: 'execution_interrupted', data: {} }));
  await flush(socket, daemon.ws, 1);
  assert.equal(daemon.store.getJob(job.id).status, 'running', 'anonymous interruption is not cancellation');

  device.event(job.promptId, 'execution_error', { exception_message: 'confirmed by an exact WS frame' });
  await flush(socket, daemon.ws, 1);
  assert.equal(daemon.store.getJob(job.id).status, 'failed');
  assert.equal(daemon.store.getJob(job.id).error.message, 'confirmed by an exact WS frame');
  assert.equal(device.posts.length, 1);
});
