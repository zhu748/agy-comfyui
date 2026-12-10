import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rename, rm, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { descriptor, mock, PNG, until } from '../engine/mock.mjs';

const graph = JSON.parse(await readFile(new URL('../../../examples/01-local-smoke.api.json', import.meta.url)));
const objectInfo = {
  EmptyImage: {
    input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
    output: ['IMAGE'], output_node: false, python_module: 'nodes',
  },
  SaveImage: {
    input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    output: [], output_node: true, python_module: 'nodes',
  },
};

async function fixture(t, extra = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r26-scoped-media-'));
  const options = { objectInfo, ...extra };
  const device = await mock(options);
  const owner = new Broker(home), peer = new Broker(home);
  t.after(async () => {
    await Promise.allSettled([owner.close(), peer.close()]);
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await owner.call('open_session', {});
  const call = (method, args = {}) => peer.call(method, { sessionKey, ...args });
  await call('connect', { url: device.base });
  const { workflow } = await call('import_workflow', { name: 'Scoped asset visibility', graph });
  const { job } = await call('run_workflow', { workflowId: workflow.id, idempotencyKey: 'round26-media-fixture' });
  device.finish(job.promptId, { outputs: { 2: { images: [descriptor('selected.png')] } } });
  const done = (await call('wait_job', { jobId: job.id, timeoutMs: 3500 })).job;
  assert.equal(done.status, 'succeeded');
  assert.equal(done.outputs.length, 1);
  const target = { jobId: job.id, outputId: done.outputs[0].id };
  const statePath = path.join(home, 'studios', sessionKey, 'state.json');
  const state = async () => JSON.parse(await readFile(statePath, 'utf8'));
  const get = () => call('get_media', target);
  const forget = () => call('forget_asset', { ...target, confirm: true });
  const outputs = async () => (await call('get_outputs', { jobId: job.id })).outputs;
  return { options, device, target, statePath, state, get, forget, outputs, call };
}

test('a failed scoped asset hide retains the media and does not publish a new job revision', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const before = await f.call('watch_job', { jobId: f.target.jobId });
  const parked = f.statePath + '.parked';
  await rename(f.statePath, parked);
  await mkdir(f.statePath);
  try {
    await assert.rejects(f.forget());
    assert.equal((await f.outputs()).length, 1, 'failed local commit does not hide a selected asset in memory');
    assert.deepEqual(Buffer.from((await f.get()).data, 'base64'), PNG);
    const during = await f.call('watch_job', { jobId: f.target.jobId, after: before.revision, timeoutMs: 0 });
    assert.equal(during.changed, false);
  } finally {
    await rmdir(f.statePath);
    await rename(parked, f.statePath);
  }
  assert.deepEqual((await f.state()).hidden, []);
  await f.call('update_settings', { waitTimeoutMs: 2000 });
  assert.deepEqual((await f.state()).hidden, [], 'unrelated durable settings write does not smuggle in a failed hide');
});

for (const noRange of [false, true]) {
  test('a scoped asset forgotten during ' + (noRange ? 'full fallback' : 'ranged') + ' read is not returned', { timeout: 10000 }, async t => {
    const f = await fixture(t, { noRange });
    let entered = false;
    const release = Promise.withResolvers();
    f.options.onView = async req => {
      if (noRange === !req.headers.range) {
        entered = true;
        await release.promise;
      }
      return false;
    };
    const inFlight = f.get().then(value => ({ value }), error => ({ error }));
    let before, after;
    try {
      await until(() => entered);
      before = await f.call('watch_job', { jobId: f.target.jobId });
      const mutations = await Promise.all([f.forget(), f.forget()]);
      assert.deepEqual(mutations, Array(2).fill({ forgotten: true, upstreamFileDeleted: false }));
      assert.deepEqual((await f.state()).hidden, [f.target.jobId + ':' + f.target.outputId]);
      after = await f.call('watch_job', { jobId: f.target.jobId, after: before.revision, timeoutMs: 0 });
    } finally {
      release.resolve();
    }
    const result = await inFlight;
    assert.match(result.error?.message ?? '', /该资产记录已移除/);
    assert.equal(after.revision, before.revision + 1, 'duplicate hides do not create a second visibility revision');
    assert.deepEqual(await f.outputs(), []);
    const upstreamReads = f.device.requests.filter(r => r === 'GET /view').length;
    assert.equal(upstreamReads, noRange ? 2 : 1);
    await assert.rejects(f.get(), /该资产记录已移除/);
    assert.equal(f.device.requests.filter(r => r === 'GET /view').length, upstreamReads);
  });
}

test('an unsupported filename extension does not discard a valid sibling in exact terminal history', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const { workflow } = await f.call('import_workflow', { name: 'Mixed output extensions', graph });
  const { job } = await f.call('run_workflow', { workflowId: workflow.id, idempotencyKey: 'round26-mixed-extensions' });
  f.device.finish(job.promptId, { outputs: { 2: { images: [
    descriptor('ignored.constructor'), descriptor('verified.png'),
  ] } } });
  const done = (await f.call('wait_job', { jobId: job.id, timeoutMs: 3500 })).job;
  assert.equal(done.status, 'succeeded');
  assert.deepEqual(done.outputs.map(o => o.filename), ['verified.png']);
  const reads = f.device.requests.length;
  await f.call('get_outputs', { jobId: job.id });
  assert.equal(f.device.requests.length, reads, 'an intentionally unsupported extension is not incomplete history');
});
