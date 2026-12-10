import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ComfyClient } from '../src/comfyui/client.ts';
import { ComfyWsMonitor } from '../src/comfyui/ws-monitor.ts';
import { JobManager } from '../src/jobs/job-manager.ts';
import { ManagedBatches } from '../src/jobs/managed-batches.ts';
import { PluginStore } from '../src/store/store.ts';
import { mock, until } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';

const scope = 'runtime-lifecycle';
const batchId = 'batch_' + '1'.repeat(32);
const first = 'job_' + '2'.repeat(32);
const second = 'job_' + '3'.repeat(32);
const graph = {
  a: { class_type: 'EmptyImage', inputs: { width: 16, height: 16, batch_size: 1, color: 0 } },
  b: { class_type: 'SaveImage', inputs: { images: ['a', 0], filename_prefix: 'lifecycle' } },
};
const catalog = {
  EmptyImage: {
    output: ['IMAGE'], python_module: 'nodes',
    input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
  },
  SaveImage: {
    output_node: true, output: [], python_module: 'nodes',
    input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
  },
};

function plans(endpoint) {
  return [first, second].map(reservedJobId => ({
    reservedJobId, studioScope: scope, prompt: graph, workflowName: 'Lifecycle fixture',
    mode: 'async', endpoint, noticePlan: null,
  }));
}

function deferred() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

for (const scenario of ['shutdown', 'switch device']) {
  test('an unposted batch claim is staged again after ' + scenario + ' during HTTP preflight', { timeout: 6000 }, async t => {
    const entered = deferred(), unblock = deferred();
    let firstProbe = true;
    const original = await mock({ objectInfo: catalog, onStats: async () => {
      if (!firstProbe) return;
      firstProbe = false;
      entered.release();
      await unblock.promise;
    } });
    const other = await mock({ objectInfo: catalog });
    const home = mkdtempSync(join(tmpdir(), 'agy-fresh22-batch-'));
    const runtimes = [];
    t.after(async () => {
      unblock.release();
      for (const { manager, ws } of runtimes) { manager.stop(); ws.stop(); }
      await Promise.all([original.stop(), other.stop()]);
      rmSync(home, { recursive: true, force: true });
    });
    function runtime() {
      const store = new PluginStore(home);
      const client = new ComfyClient(original.base);
      const ws = new ComfyWsMonitor({ httpUrl: original.base });
      const jobs = new JobManager(store, client, ws);
      const manager = new ManagedBatches(store, jobs, client, ws);
      const parts = { store, client, ws, manager };
      runtimes.push(parts);
      return parts;
    }
    let active = runtime();
    const old = active;
    await old.ws.ready();
    await old.manager.create({ id: batchId, scope, title: 'Lifecycle fixture', endpoint: original.base, plans: plans(original.base) });
    await entered.promise;
    assert.equal(old.manager.details(scope, batchId).entries[0].status, 'unconfirmed');

    if (scenario === 'shutdown') {
      old.manager.stop();
      old.ws.stop();
    } else {
      old.client.setEndpoint(other.base);
      old.ws.setEndpoint(other.base);
      await old.ws.ready();
    }
    unblock.release();

    const staged = await until(() => {
      const batch = old.manager.details(scope, batchId);
      return batch.entries[0].status !== 'unconfirmed' && batch;
    });
    assert.deepEqual(staged.entries.map(e => e.status), ['staged', 'staged']);
    assert.equal(staged.paused, false);
    assert.equal(staged.diagnostics.reason, scenario === 'shutdown' ? 'websocket_disconnected' : 'endpoint_mismatch');
    assert.equal(old.store.getJob(first), undefined);
    assert.equal(original.wirePrompts.length, 0);
    assert.equal(other.wirePrompts.length, 0);

    if (scenario === 'shutdown') {
      active = runtime();
    } else {
      active.client.setEndpoint(original.base);
      active.ws.setEndpoint(original.base);
    }
    await active.ws.ready();
    active.manager.start();
    await until(() => original.posts.length === 1);
    assert.equal(original.posts[0].extra_data.agy_job_id, first);
    original.finish(original.posts[0].id, { outputs: { b: { text: ['first'] } } });
    await until(() => original.posts.length === 2);
    assert.equal(original.posts[1].extra_data.agy_job_id, second);
    original.finish(original.posts[1].id, { outputs: { b: { text: ['second'] } } });
    await until(() => active.manager.details(scope, batchId).diagnostics.state === 'done');
    assert.deepEqual(original.posts.map(p => p.extra_data.agy_job_id), [first, second]);
    assert.equal(other.wirePrompts.length, 0);
  });
}

test('shutdown does not cancel an already-dispatched POST or reclaim its durable id', { timeout: 6000 }, async t => {
  const entered = deferred(), release = deferred();
  const device = await mock({ objectInfo: catalog, onSubmit: async () => {
    entered.release();
    await release.promise;
  } });
  const home = mkdtempSync(join(tmpdir(), 'agy-fresh22-post-send-'));
  const store = new PluginStore(home), client = new ComfyClient(device.base);
  const ws = new ComfyWsMonitor({ httpUrl: device.base });
  const manager = new ManagedBatches(store, new JobManager(store, client, ws), client, ws);
  t.after(async () => {
    release.release();
    await manager.stop();
    ws.stop();
    await device.stop();
    rmSync(home, { recursive: true, force: true });
  });
  await ws.ready();
  await manager.create({ id: batchId, scope, title: 'in flight', endpoint: device.base, plans: plans(device.base) });
  await entered.promise;
  assert.equal(device.wirePrompts.length, 1);
  assert.equal(store.getJob(first)?.pendingPromptAck, true);
  const shutdown = manager.stop();
  ws.stop();
  await shutdown;
  assert.equal(store.getJob(first)?.pendingPromptAck, true);
  assert.equal(manager.details(scope, batchId).entries[0].status, 'unresolved');
  release.release();
  await until(() => store.getJob(first)?.submissionStatus === 'accepted');
  assert.equal(device.wirePrompts.length, 1);
  assert.equal(store.getJob(first).promptId, device.posts[0].id);
});
