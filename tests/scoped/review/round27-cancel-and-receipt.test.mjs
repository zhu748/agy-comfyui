import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { descriptor, mock } from '../engine/mock.mjs';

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
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r27-scoped-control-'));
  const options = { objectInfo, ...extra };
  const device = await mock(options);
  const owner = new Broker(home), peer = new Broker(home);
  t.after(async () => {
    await Promise.allSettled([owner.close(), peer.close()]);
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await owner.call('open_session', {});
  const call = (method, args = {}, signal) => peer.call(method, { sessionKey, ...args }, signal);
  await call('connect', { url: device.base });
  const { workflow } = await call('import_workflow', { name: 'Scoped action evidence', graph });
  const { job } = await call('run_workflow', { workflowId: workflow.id, idempotencyKey: 'round27-scoped-fixture' });
  return { home, options, device, owner, peer, sessionKey, call, job };
}

for (const noTargetCancel of [false, true]) {
  test('coordinator shutdown persists a dispatched ' + (noTargetCancel ? 'legacy queue' : 'exact device') +
    ' cancel without sending it again', { timeout: 12000 }, async t => {
    const f = await fixture(t, { noTargetCancel });
    const dispatched = Promise.withResolvers(), release = Promise.withResolvers();
    const fetch = globalThis.fetch;
    const route = noTargetCancel ? '/queue' : '/api/jobs/' + f.job.promptId + '/cancel';
    globalThis.fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method === 'POST' && String(input) === f.device.base + route) {
        dispatched.resolve();
        await release.promise;
      }
      return response;
    };
    let close;
    const call = f.call('cancel_job', { jobId: f.job.id }).then(result => ({ result }), error => ({ error }));
    try {
      await dispatched.promise;
      assert.equal(f.device.queue.has(f.job.promptId), false, 'device already applied cancellation');
      close = f.owner.close();
      const stillOwned = await Promise.race([close.then(() => false), new Promise(r => setTimeout(r, 60, true))]);
      assert.equal(stillOwned, true, 'coordinator must retain writer ownership until cancellation readback is saved');
    } finally {
      release.resolve();
      globalThis.fetch = fetch;
      await close;
      await call;
    }
    const reopener = new Broker(f.home);
    t.after(() => reopener.close());
    try {
      const read = await reopener.call('get_job', { sessionKey: f.sessionKey, jobId: f.job.id });
      assert.equal(read.job.status, 'cancelled', 'reopened job keeps verified cancellation rather than unknown');
      assert.equal(f.device.cancelRoutes.length, 1);
      assert.equal(f.device.posts.length, 1, 'cancel reconciliation did not replay a generation');
      assert.equal(f.device.requests.some(x => x.endsWith(' /interrupt')), false);
    } finally {
      await reopener.close();
    }
  });
}

test('coordinator shutdown does not dispatch a cancel still verifying its queue target', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.options.onQueueSnapshot = async () => { entered.resolve(); await release.promise; };
  const call = f.owner.call('cancel_job', { sessionKey: f.sessionKey, jobId: f.job.id })
    .then(result => ({ result }), error => ({ error }));
  try {
    await entered.promise;
    await f.owner.close();
  } finally {
    release.resolve();
  }
  assert.equal((await call).error?.name, 'AbortError');
  assert.equal(f.device.queue.has(f.job.promptId), true);
  assert.equal(f.device.cancelRoutes.length, 0);
});

test('a compatibility fallback does not start during shutdown while a declined route is in flight', { timeout: 10000 }, async t => {
  const f = await fixture(t, { noTargetCancel: true });
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  const fetch = globalThis.fetch, route = f.device.base + '/api/jobs/' + f.job.promptId + '/cancel';
  globalThis.fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (init?.method === 'POST' && String(input) === route) {
      arrived.resolve(response.status);
      await release.promise;
    }
    return response;
  };
  const call = f.owner.call('cancel_job', { sessionKey: f.sessionKey, jobId: f.job.id })
    .then(result => ({ result }), error => ({ error }));
  let close;
  try {
    assert.equal(await arrived.promise, 404);
    close = f.owner.close();
    const stillOwned = await Promise.race([close.then(() => false), new Promise(r => setTimeout(r, 60, true))]);
    assert.equal(stillOwned, true, 'do not hand off the writer before observing the original mutation result');
  } finally {
    release.resolve();
    globalThis.fetch = fetch;
    await close;
  }
  assert.equal((await call).error?.name, 'AbortError');
  assert.equal(f.device.cancelRoutes.length, 0);
  assert.equal(f.device.queue.has(f.job.promptId), true);
});

test('scoped receipt no longer advertises an image hidden while redemption reads it', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.device.finish(f.job.promptId, { outputs: { 2: { images: [descriptor('only.png')], audio: [descriptor('retained.wav')] } } });
  const { job } = await f.call('wait_job', { jobId: f.job.id, timeoutMs: 3500 });
  assert.equal(job.status, 'succeeded');
  const { receipt } = await f.call('create_receipt', { jobId: job.id });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.options.onView = async () => { entered.resolve(); await release.promise; return false; };
  const redeem = f.peer.call('read_completion', { receipt, includeImage: true });
  try {
    await entered.promise;
    await f.call('forget_asset', { jobId: job.id, outputId: job.outputs.find(o => o.kind === 'image').id, confirm: true });
  } finally {
    release.resolve();
  }
  const result = await redeem;
  assert.deepEqual(result.job.outputs, [{ kind: 'audio', mime: 'audio/wav' }]);
  assert.equal(result._image, undefined);
  assert.equal(result.inlineImageUnavailable, undefined);
  assert.equal(f.device.requests.filter(r => r === 'GET /view').length, 1);
});

test('authorized local path readback cannot outlive a concurrently hidden scoped asset', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const filename = 'hide-before-path.png';
  f.device.finish(f.job.promptId, { outputs: { 2: { images: [descriptor(filename)] } } });
  const { job } = await f.call('wait_job', { jobId: f.job.id, timeoutMs: 3500 });
  assert.equal(job.status, 'succeeded');
  const root = path.join(f.home, 'output');
  const file = path.join(root, 'studio', filename);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, 'local test fixture');
  // Preserve the canonical path spelling used by Windows and macOS.
  const outputDirectory = await fs.realpath(root);
  await fs.writeFile(path.join(f.home, 'studios', f.sessionKey, 'operator.json'),
    JSON.stringify({ outputDirectory }), { mode: 0o600 });
  const args = { jobId: job.id, outputId: job.outputs[0].id };
  assert.equal((await f.call('output_path', args)).path, await fs.realpath(file));
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const realpath = fs.realpath;
  fs.realpath = async (...params) => {
    const target = await realpath(...params);
    if (typeof target === 'string' && path.basename(target) === filename) {
      entered.resolve();
      await release.promise;
    }
    return target;
  };
  const read = f.call('output_path', args).then(result => ({ result }), error => ({ error }));
  try {
    await entered.promise;
    await f.call('forget_asset', { ...args, confirm: true });
  } finally {
    release.resolve();
    fs.realpath = realpath;
  }
  assert.match((await read).error?.message ?? '', /该资产记录已移除/);
  assert.equal(await fs.readFile(file, 'utf8'), 'local test fixture');
});
