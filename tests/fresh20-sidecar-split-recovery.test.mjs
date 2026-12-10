import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComfySidecarDaemon } from '../dist/sidecar.mjs';
import { mock, until } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';

test('a restarted native sidecar recovers an acknowledged job through exact history even when queue readback is unavailable', { timeout: 12000 }, async t => {
  let queueUnavailable = false;
  const device = await mock({
    onQueueSnapshot(q) {
      if (queueUnavailable) delete q.queue_pending;
    },
    objectInfo: {
      EmptyImage: { input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
        output: ['IMAGE'], python_module: 'nodes' },
      SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
        output: [], output_node: true, python_module: 'nodes' },
    },
  });
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh20-split-recovery-'));
  const submitting = new ComfySidecarDaemon({ dataDir });
  const daemons = new Set([submitting]);
  t.after(async () => {
    for (const daemon of daemons) daemon.stop();
    await device.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  submitting.store.updateSettings({ comfyUrl: device.base, autoDetect: false, notifyMode: 'none' });
  await submitting.start();
  const job = await submitting.jobManager.submitWorkflow({
    prompt: {
      1: { class_type: 'EmptyImage', inputs: { width: 64, height: 64, batch_size: 1, color: 0 } },
      2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'Recovery' } },
    },
    mode: 'async', workflowName: 'Exact history', noticePlan: null,
  });
  assert.equal(job.submissionStatus, 'accepted');
  submitting.stop();
  daemons.delete(submitting);
  device.finish(job.promptId, { notify: false, outputs: { 2: { images: [{ filename: 'finished.png', subfolder: 'studio', type: 'output' }] } } });
  queueUnavailable = true;
  const from = device.requests.length;
  const restarted = new ComfySidecarDaemon({ dataDir });
  daemons.add(restarted);
  await restarted.start();
  await restarted.ws.ready();
  const recovered = await until(() => {
    const row = restarted.store.getJob(job.id);
    return row?.status === 'completed' && row;
  }, 2000);
  assert.equal(recovered.outputs[0]?.filename, 'finished.png');
  const requests = device.requests.slice(from);
  assert.ok(requests.includes('GET /queue'));
  assert.ok(requests.includes('GET /history/' + job.promptId));
  assert.ok(!requests.some(request => request === 'GET /history' || request.startsWith('POST ')));
  assert.equal(device.posts.length, 1, 'never resubmit a recovered job');
});
