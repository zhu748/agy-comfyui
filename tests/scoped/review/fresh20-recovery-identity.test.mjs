import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JobEngine } from '../../../src/scoped/engine/index.ts';
import { descriptor, graph, mock } from '../engine/mock.mjs';

test('scoped recovery requires both original markers until submission is acknowledged; marked recovery preserves the reservation', { timeout: 10000 }, async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh20-scoped-recovery-'));
  const device = await mock({
    onSubmit(state, id, _body, req) {
      state.queue.delete(id);
      req.socket.destroy();
    },
  });
  const engine = await JobEngine.open({ dataDir: temp, baseUrl: device.base });
  t.after(async () => {
    await engine.close();
    await device.stop();
    await rm(temp, { recursive: true, force: true });
  });
  const run = { scope: 'trusted', workflow: graph, idempotencyKey: 'loss' };
  const job = await engine.run(run);
  assert.equal(job.status, 'unknown');
  const clientId = engine.connection().clientId;
  const pid = job.promptId;

  // An older or incomplete queue proxy echoes the provisional ID and only
  // the client marker, but not the reservation marker.
  device.queue.set(pid, { state: 'running', d: { prompt: graph, client_id: clientId } });
  await engine.reconcile(run.scope);
  assert.equal(engine.get(run.scope, job.id).status, 'unknown');
  await assert.rejects(engine.cancel(run.scope, job.id), /ownership/);
  assert.equal(device.cancelRoutes.length, 0);

  device.queue.delete(pid);
  device.history.set(pid, {
    prompt: [1, pid, graph, { client_id: clientId }, []],
    status: { completed: false, status_str: 'error' },
    outputs: { 7: { images: [descriptor('unproven.png')] } },
  });
  await engine.reconcile(run.scope);
  const unproven = engine.get(run.scope, job.id);
  assert.equal(unproven.status, 'unknown');
  assert.deepEqual(unproven.outputs, []);
  await assert.rejects(engine.retry(run.scope, job.id, 'unsafe-retry'), /unknown|confirmed/i);

  device.finish(pid, { notify: false, outputs: { 7: { images: [descriptor('bound.png')] } } });
  await engine.reconcile(run.scope);
  const recovered = engine.get(run.scope, job.id);
  assert.equal(recovered.status, 'succeeded');
  assert.equal(recovered.promptId, pid);
  assert.deepEqual(recovered.outputs.map(f => f.filename), ['bound.png']);
  assert.equal((await engine.run(run)).id, job.id);
  assert.equal(device.posts.length, 1);
  assert.ok(!device.requests.includes('GET /history'));
});

test('scoped readback does not move an acknowledged job to a later, different prompt ID reusing its metadata', { timeout: 10000 }, async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh20-scoped-bound-'));
  const device = await mock();
  const engine = await JobEngine.open({ dataDir: temp, baseUrl: device.base });
  t.after(async () => {
    await engine.close();
    await device.stop();
    await rm(temp, { recursive: true, force: true });
  });
  const job = await engine.run({ scope: 'trusted', workflow: graph });
  const slot = device.queue.get(job.promptId);
  device.queue.delete(job.promptId);
  device.queue.set('different-prompt', { ...slot, state: 'running' });
  await engine.reconcile(job.scope);
  const pending = engine.get(job.scope, job.id);
  assert.equal(pending.promptId, job.promptId);
  assert.equal(pending.status, 'unknown');
  await assert.rejects(engine.cancel(job.scope, job.id), /No live queue entry/);
  assert.deepEqual(device.cancelRoutes, []);

  // Legacy terminal records without queue metadata can still resolve an
  // acknowledged identity; they must not add unproven output paths.
  device.history.set(job.promptId, { status: { completed: true, status_str: 'success' }, outputs: {} });
  await engine.reconcile(job.scope);
  const finished = engine.get(job.scope, job.id);
  assert.equal(finished.promptId, job.promptId);
  assert.equal(finished.status, 'succeeded');
  assert.equal(device.posts.length, 1);
});
