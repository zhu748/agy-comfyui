import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComfyClient } from '../src/comfyui/client.ts';
import { ComfyWsMonitor } from '../src/comfyui/ws-monitor.ts';
import { ManagedBatches } from '../src/jobs/managed-batches.ts';
import { ComfySidecarDaemon } from '../src/sidecar/main.ts';
import { PluginStore } from '../src/store/store.ts';
import { mock, snooze, until } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';

const catalog = {
  EmptyImage: { output: ['IMAGE'], input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } }, python_module: 'nodes' },
  SaveImage: { output_node: true, output: [], input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } }, python_module: 'nodes' },
};
const graph = {
  1: { class_type: 'EmptyImage', inputs: { width: 64, height: 64, batch_size: 1, color: 0 } },
  7: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'recovered-batch' } },
};

test('sidecar recovers its own stalled batch on exact history without re-posting the lost execution', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh18-sidecar-'));
  const device = await mock({ objectInfo: catalog });
  const peerStore = new PluginStore(dir);
  peerStore.updateSettings({ comfyUrl: device.base, autoDetect: false, notifyMode: 'none' });
  const daemon = new ComfySidecarDaemon({ dataDir: dir, reconcileIntervalMs: 20, staleRecoveryMs: 100 });
  const disconnected = Object.assign(new EventEmitter(), { getStatus: () => ({ connected: false }) });
  const peer = new ManagedBatches(peerStore, new EventEmitter(), new ComfyClient(device.base), disconnected);
  t.after(async () => {
    daemon.stop();
    peer.stop();
    await device.stop();
    await rm(dir, { recursive: true, force: true });
  });

  await daemon.start();
  await until(() => daemon.ws.getStatus().connected);
  const ws = await until(() => device.sockets.get(daemon.ws.getClientId()));
  const flags = once(daemon.ws, 'feature_flags');
  ws.send(JSON.stringify({ type: 'feature_flags', data: { supports_preview_metadata: true, unknown_flag: 'private-host-value' } }));
  await flags;
  await until(async () => JSON.parse(await readFile(daemon.store.paths.sidecarStateFile, 'utf8'))
    .ws.serverFeatures?.supports_preview_metadata === true);
  assert.deepEqual(JSON.parse(await readFile(daemon.store.paths.sidecarStateFile, 'utf8')).ws.serverFeatures,
    { supports_preview_metadata: true });
  await snooze(150);
  const queues = () => device.requests.filter(r => r === 'GET /queue').length;
  assert.equal(queues(), 0, 'no idle queue polling');

  const ids = ['job_' + '1'.repeat(32), 'job_' + '2'.repeat(32)];
  const scope = 'fresh18-own-batch';
  const batch = await peer.create({
    id: 'batch_' + 'c'.repeat(32), scope, title: 'Stale own batch',
    endpoint: device.base, plans: ids.map(reservedJobId => ({
      reservedJobId, prompt: graph, mode: 'async', workflowName: 'fixture',
      studioScope: scope, endpoint: device.base, noticePlan: null,
    })),
  });
  const first = await until(() => daemon.store.getJob(ids[0])?.submissionStatus === 'accepted' && device.posts[0]);
  assert.equal(first.client_id, daemon.ws.getClientId(), 'not a foreign job accidentally covered by legacy recovery');
  device.event(first.id, 'execution_start');
  await until(() => daemon.store.getJob(ids[0])?.status === 'running');

  // The WS remains healthy, but terminal frames are missing and history
  // is published after removal from the device queue.
  device.queue.delete(first.id);
  await until(() => device.requests.includes('GET /history/' + first.id));
  assert.equal(daemon.ws.getStatus().connected, true);
  assert.equal(device.wsCount, 1);
  assert.equal(daemon.store.getJob(ids[0]).status, 'running', 'missing queue/history does not prove completion');
  assert.equal(device.posts.length, 1, 'do not advance until exact terminal history exists');

  device.finish(first.id, { notify: false });
  const second = await until(() => daemon.store.getJob(ids[1])?.submissionStatus === 'accepted' && device.posts[1]);
  assert.equal(daemon.store.getJob(ids[0]).status, 'completed');
  const firstOutput = daemon.store.getJob(ids[0]).outputs[0];
  assert.equal(firstOutput.filename, 'result.png');
  assert.ok((await readFile(firstOutput.localPath)).length > 0);
  device.finish(second.id);
  await until(() => peer.details(scope, batch.id).diagnostics.state === 'done');
  assert.deepEqual(device.posts.map(p => p.extra_data.agy_job_id), ids);
  assert.deepEqual(peer.details(scope, batch.id).entries.map(e => e.status), ['completed', 'completed']);
  const settled = queues();
  await snooze(180);
  assert.equal(queues(), settled, 'stale recovery does not run after managed work completes');
});

function binaryId(value) {
  const bytes = Buffer.from(value);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(bytes.length);
  return Buffer.concat([len, bytes]);
}

test('WebSocket projects only bounded typed capability data and preserves negotiated text decoding', { timeout: 8000 }, async t => {
  const device = await mock();
  const ws = new ComfyWsMonitor({ httpUrl: device.base });
  t.after(async () => { ws.stop(); await device.stop(); });
  await ws.ready();
  const peer = await until(() => device.sockets.get(ws.getClientId()));
  const flags = once(ws, 'feature_flags');
  peer.send(JSON.stringify({ type: 'feature_flags', data: {
    supports_preview_metadata: 'true',
    supports_progress_text_metadata: true,
    supports_model_type_tags: false,
    assets: true,
    max_upload_size: 1048576,
    server_boot_id: 'current-device',
    arbitrary: 'large arbitrary feature'.repeat(5000),
    extension: { details: 'unpublished backend settings' },
  } }));
  const [reported] = await flags;
  const expected = {
    supports_progress_text_metadata: true, supports_model_type_tags: false,
    assets: true, max_upload_size: 1048576, server_boot_id: 'current-device',
  };
  assert.deepEqual(reported, expected);
  assert.deepEqual(ws.getStatus().serverFeatures, expected);
  reported.supports_progress_text_metadata = false;
  ws.getStatus().serverFeatures.supports_progress_text_metadata = false;
  const text = once(ws, 'text_output');
  peer.send(Buffer.concat([
    Buffer.from([0, 0, 0, 3]), binaryId('exact-prompt'), binaryId('7'), Buffer.from('sample'),
  ]));
  assert.deepEqual((await text)[0], {
    promptId: 'exact-prompt', nodeId: '7', text: 'sample', sourceTruncated: false,
  });
  ws.stop();
  assert.equal(ws.getStatus().serverFeatures, undefined);
});
