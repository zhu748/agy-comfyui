import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComfyClient } from '../src/comfyui/client.ts';
import { ComfyWsMonitor } from '../src/comfyui/ws-monitor.ts';
import { JobManager } from '../src/jobs/job-manager.ts';
import { PluginStore } from '../src/store/store.ts';
import { mock } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';

async function fixture(t, backendOptions) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agy-r26-inferred-'));
  const backend = await mock(backendOptions);
  const store = new PluginStore(dir);
  store.updateSettings({ comfyUrl: backend.base, autoDetect: false });
  const ws = new ComfyWsMonitor({ httpUrl: backend.base });
  const jobs = new JobManager(store, new ComfyClient(backend.base), ws);
  t.after(async () => {
    ws.stop();
    await backend.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const saved = {
    id: 'legacy-r26', promptId: 'legacy-prompt-id', clientId: 'original-cli', studioScope: 'original-scope',
    createdAt: new Date().toISOString(), workflowName: 'old work', mode: 'async', outputs: [],
    status: 'queued', progress: { label: 'queued', percent: null, isDeterminate: false },
  };
  store.reserveNewJob(saved);
  store.load();
  assert.equal(store.getJob(saved.id).comfyEndpointInferred, true);
  return { backend, store, ws, jobs, saved };
}

test('an inferred endpoint cannot finalize a historical job from same-ID WebSocket or bare history', async t => {
  const { backend, store, ws, jobs, saved } = await fixture(t);
  const { id, promptId } = saved;

  ws.emit('executed', { promptId, nodeId: '1', output: { text: ['unattributed live text'] } });
  assert.equal(store.getJob(id).textOutputs, undefined);
  ws.emit('execution_error', { promptId, exceptionMessage: 'not an identifiable local run' });
  assert.equal(store.getJob(id).status, 'queued');

  const history = { status: { completed: true, status_str: 'success' }, outputs: { '1': { text: ['verified text'] } } };
  backend.history.set(promptId, history);
  await jobs.reconcileJobReadback(id);
  assert.equal(store.getJob(id).status, 'queued');
  assert.equal(store.getJob(id).textOutputs, undefined);
  backend.history.set(promptId, { ...history, prompt: [1, promptId, {}, { client_id: saved.clientId, agy_job_id: id }] });
  await jobs.reconcileJobReadback(id);
  assert.equal(store.getJob(id).status, 'completed');
  assert.equal(store.getJob(id).textOutputs?.[0].text, 'verified text');
  assert.equal(backend.posts.length, 0);
});

test('targeted cancellation on a guessed endpoint requires the original reservation and client', async t => {
  const { backend, store, jobs, saved } = await fixture(t);
  const { id, promptId } = saved;
  backend.queue.set(promptId, { state: 'queued', d: { prompt: {} } });
  const refused = await jobs.cancelJobWithReceipt(id);
  assert.equal(refused.receipt.requestStatus, 'not_sent');
  assert.equal(refused.receipt.reason, 'target_identity_conflict');
  assert.equal(store.getJob(id).status, 'queued');
  assert.deepEqual(backend.cancelRoutes, []);

  backend.queue.set(promptId, {
    state: 'queued', d: { prompt: {}, client_id: saved.clientId, extra_data: { agy_job_id: id } },
  });
  const confirmed = await jobs.cancelJobWithReceipt(id);
  assert.equal(confirmed.receipt.verificationStatus, 'confirmed');
  assert.equal(confirmed.job.status, 'canceled');
  assert.deepEqual(backend.cancelRoutes, [{ route: '/queue', body: { delete: [promptId] } }]);
});

test('device interrupt does not turn a same-ID row on an inferred endpoint into a verified target', async t => {
  const { backend, store, jobs, saved } = await fixture(t);
  backend.queue.set(saved.promptId, { state: 'running', d: { prompt: {} } });
  const { receipt } = await jobs.interruptActiveWithReceipt();
  assert.equal(receipt.requestStatus, 'not_sent');
  assert.equal(receipt.reason, 'target_identity_conflict');
  assert.equal(store.getJob(saved.id).status, 'queued');
  assert.deepEqual(backend.requests, ['GET /queue']);
});


test('an authorized device clear does not falsely cancel an unbound local record', async t => {
  let clearWasSent = () => false;
  const { backend, store, jobs, saved } = await fixture(t, {
    onQueueSnapshot(snapshot) {
      if (clearWasSent()) snapshot.queue_pending = [];
    },
  });
  clearWasSent = () => backend.cancelRoutes.some(({ body }) => body?.clear);
  backend.queue.set(saved.promptId, { state: 'queued', d: { prompt: {} } });
  const { clearedQueuedJobs, receipt } = await jobs.clearPendingQueueWithReceipt();
  assert.deepEqual(backend.cancelRoutes, [{ route: '/queue', body: { clear: true } }]);
  assert.equal(receipt.requestStatus, 'acknowledged');
  assert.equal(receipt.verificationStatus, 'inconclusive');
  assert.equal(clearedQueuedJobs, 0);
  assert.equal(store.getJob(saved.id).status, 'queued');
});
