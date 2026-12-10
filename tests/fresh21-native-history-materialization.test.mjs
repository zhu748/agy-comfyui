import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ComfySidecarDaemon } from '../dist/sidecar.mjs';
import { descriptor, mock, PNG, until } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';
const prompt = JSON.parse(await readFile(new URL('../examples/01-local-smoke.api.json', import.meta.url)));
const objectInfo = {
  EmptyImage: { input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
    output: ['IMAGE'], python_module: 'nodes' },
  SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    output: [], output_node: true, python_module: 'nodes' },
};

async function fixture(t) {
  const device = await mock({ objectInfo });
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh21-native-history-'));
  const daemon = new ComfySidecarDaemon({ dataDir });
  t.after(async () => {
    daemon.stop();
    await device.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  daemon.store.updateSettings({ comfyUrl: device.base, autoDetect: false, notifyMode: 'none' });
  await daemon.start();
  const { id, promptId } = await daemon.jobManager.submitWorkflow({ prompt, workflowName: 'History fixture',
    studioScope: 'fresh21-history', mode: 'async', noticePlan: null });
  return { device, daemon, id, promptId };
}

test('a successful native job waits for non-materialized standard media fields before publishing its archive', { timeout: 7000 }, async t => {
  const { device, daemon, id, promptId } = await fixture(t);
  const first = descriptor('sibling.png'), late = descriptor('late.png');
  device.finish(promptId, { notify: false, outputs: { 2: { images: [first] }, 3: { images: null } } });
  const waiting = await daemon.jobManager.reconcileSingleJob(id);
  assert.equal(waiting.observedStatus,'completed');
  assert.equal(waiting.outputsPending,true);
  assert.notEqual(daemon.store.getJob(id).status, 'completed');
  assert.deepEqual(daemon.store.listAssets(), [], 'do not publish a partial archive');
  device.history.get(promptId).outputs[3].images = [null, {filename: late.filename, type: 'pending'}];
  await daemon.jobManager.reconcileSingleJob(id);
  assert.notEqual(daemon.store.getJob(id).status, 'completed', 'a placeholder inside an array is not a materialized result');
  assert.deepEqual(daemon.store.listAssets(), []);
  device.history.get(promptId).outputs[3].images = [late];
  const completed = await until(() => {
    const row = daemon.store.getJob(id);
    return row.status === 'completed' && row;
  });
  assert.deepEqual(completed.outputs.map(o => o.filename), [first.filename, late.filename]);
  for (const item of completed.outputs) assert.deepEqual(await readFile(item.localPath), PNG);
  assert.equal(device.posts.length, 1);
});

test('failed native jobs retain explicit output readback after malformed media fields, without changing the failure', { timeout: 7000 }, async t => {
  const { device, daemon, id, promptId } = await fixture(t);
  device.finish(promptId, { status: 'error', notify: false, outputs: { 2: { videos: [{type: 'output'}] } } });
  await daemon.jobManager.reconcileSingleJob(id);
  assert.equal(daemon.store.getJob(id).status, 'failed');
  assert.equal(daemon.store.getJob(id).pendingTerminalOutputs, true);
  assert.deepEqual(daemon.store.listAssets(), []);
  device.history.get(promptId).outputs[2] = { videos: [descriptor('returned.mp4')] };
  await daemon.jobManager.reconcileJobReadback(id);
  const finished = daemon.store.getJob(id);
  assert.equal(finished.status, 'failed');
  assert.equal(finished.pendingTerminalOutputs, undefined);
  assert.deepEqual(finished.outputs.map(o => o.filename), ['returned.mp4']);
  assert.equal(device.posts.length, 1);
});
