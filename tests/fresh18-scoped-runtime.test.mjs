import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { JobEngine } from '../src/scoped/engine/index.ts';
import { Broker } from '../src/scoped/service/broker.ts';
import { descriptor, mock, PNG } from './scoped/engine/mock.mjs';

const graph = JSON.parse(await fs.readFile(new URL('../examples/01-local-smoke.api.json', import.meta.url)));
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

async function within(promise, ms = 1500) {
  let timer;
  try {
    return await Promise.race([
      promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Operation did not settle promptly')), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'agy-fresh18-scoped-'));
  const device = await mock({ objectInfo });
  const owner = new Broker(dir);
  const peer = new Broker(dir);
  t.after(async () => {
    await Promise.allSettled([peer.close(), owner.close()]);
    await device.stop();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const { sessionKey } = await owner.call('open_session', {});
  const call = (method, args = {}, signal) => peer.call(method, { sessionKey, ...args }, signal);
  await call('connect', { url: device.base });
  const { workflow } = await call('import_workflow', { name: 'Scoped recovery', graph });
  return {
    call, owner, device, sessionKey, root: path.join(dir, 'studios', sessionKey),
    async submit() { return (await call('run_workflow', { workflowId: workflow.id })).job; },
    async finish(job, names) {
      device.finish(job.promptId, names ? { outputs: { 2: { images: names.map(descriptor) } } } : undefined);
      const { job: done } = await call('wait_job', { jobId: job.id, timeoutMs: 3500 });
      assert.equal(done.status, 'succeeded');
      return done;
    },
  };
}

test('engine shutdown cancels a hanging class preflight without dispatching or leaving a reservation', { timeout: 7000 }, async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'agy-fresh18-admission-'));
  const device = await mock({ objectInfo });
  const engine = await JobEngine.open({ dataDir: root, baseUrl: device.base });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const fetch = globalThis.fetch;
  globalThis.fetch = async (resource, init) => {
    if (String(resource) === device.base + '/object_info/EmptyImage') {
      entered.resolve();
      const signal = init?.signal;
      await new Promise((resolve, reject) => {
        if (!signal) return release.promise.then(resolve, reject);
        if (signal.aborted) return reject(signal.reason);
        const cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        void release.promise.then(() => {
          signal.removeEventListener('abort', cancel);
          resolve();
        });
      });
    }
    return fetch(resource, init);
  };
  t.after(async () => {
    release.resolve();
    globalThis.fetch = fetch;
    await engine.close();
    await device.stop();
    await fs.rm(root, { recursive: true, force: true });
  });

  const running = engine.run({ workflow: graph, scope: 'local', idempotencyKey: 'stopped-before-dispatch' }).then(
    () => 'unexpectedly dispatched', e => e,
  );
  await entered.promise;
  try {
    await within(engine.close());
    assert.equal((await running).name, 'AbortError');
    assert.equal(device.posts.length, 0);
    assert.equal(engine.findByKey('local', 'stopped-before-dispatch'), undefined);
  } finally {
    release.resolve();
  }
});

test('a second cancellation caller can leave while the first still reconciles the same request', { timeout: 7500 }, async t => {
  // Engine-level, not HTTP peer: the coordinator owner is a real call path
  // and must observe its caller signal even without a socket to break.
  const root = await fs.mkdtemp(path.join(tmpdir(), 'agy-fresh18-cancel-'));
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let hold = false;
  const device = await mock({ objectInfo, onQueueSnapshot: async () => {
    if (hold) {
      entered.resolve();
      await release.promise;
    }
  } });
  const engine = await JobEngine.open({ dataDir: root, baseUrl: device.base });
  t.after(async () => {
    release.resolve();
    await engine.close();
    await device.stop();
    await fs.rm(root, { recursive: true, force: true });
  });
  const job = await engine.run({ workflow: graph, scope: 'local' });
  hold = true;
  const first = engine.cancel('local', job.id);
  await entered.promise;
  const controller = new AbortController();
  const second = engine.cancel('local', job.id, controller.signal).then(() => null, e => e);
  try {
    controller.abort();
    assert.equal((await within(second))?.name, 'AbortError');
    assert.equal(device.cancelRoutes.length, 0);
  } finally {
    hold = false;
    release.resolve();
    const cancelled = await first;
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(device.cancelRoutes.length, 1, 'the surviving caller did not issue a duplicate cancel');
  }
});

test('completion receipts count only visible assets toward their inline image read budget', { timeout: 7000 }, async t => {
  const f = await fixture(t);
  const done = await f.finish(await f.submit(), ['hidden-1.png', 'hidden-2.png', 'hidden-3.png', 'visible.png']);
  for (const output of done.outputs.filter(o => o.filename.startsWith('hidden-'))) {
    await f.call('forget_asset', { jobId: done.id, outputId: output.id, confirm: true });
  }
  const { receipt } = await f.call('create_receipt', { jobId: done.id });
  const before = f.device.requests.filter(r => r === 'GET /view').length;
  const value = await f.call('read_completion', { receipt, includeImage: true });
  assert.equal(value.job.outputs.length, 1);
  assert.equal(value._image?.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(value._image.data, 'base64'), PNG);
  assert.equal(value.inlineImageUnavailable, undefined);
  assert.equal(f.device.requests.filter(r => r === 'GET /view').length - before, 1);
});

test('failed notification receipt persistence preserves the original claim for an exact retry', { timeout: 7000 }, async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, 'operator.json'), JSON.stringify({
    binding: 'existing-session', bindingId: 'b'.repeat(32), conversation: 'local-test-binding',
  }));
  await f.call('update_settings', { notificationMode: 'existing-session' });
  const job = await f.finish(await f.submit());
  const { notice } = await f.owner.call('internal_take_notice', {}, AbortSignal.timeout(1500));
  const state = path.join(f.root, 'state.json'), parked = state + '.parked';
  const args = { jobId: job.id, claimId: notice.claimId, delivered: true };
  await fs.rename(state, parked);
  await fs.mkdir(state);
  try {
    await assert.rejects(f.call('internal_notice_receipt', args));
    const readback = await f.call('get_job', { jobId: job.id });
    assert.equal(readback.notificationDelivery, 'claimed');
    assert.ok(readback.notificationClaimedAt);
  } finally {
    await fs.rmdir(state);
    await fs.rename(parked, state);
  }
  assert.deepEqual(await f.call('internal_notice_receipt', args), { ok: true });
  const persisted = JSON.parse(await fs.readFile(state, 'utf8'));
  assert.equal(persisted.delivered[job.id], 'accepted-by-agentapi');
  assert.equal(persisted.claims?.[job.id], undefined);
  assert.deepEqual(await f.call('internal_notice_receipt', args), { ok: false });
});

test('aborting an idempotent submission follower does not stop the original POST or replay it', { timeout: 7500 }, async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'agy-fresh18-coalesced-run-'));
  const sent = Promise.withResolvers(), release = Promise.withResolvers();
  const device = await mock({ objectInfo, onSubmit: async () => {
    sent.resolve();
    await release.promise;
  } });
  const engine = await JobEngine.open({ dataDir: root, baseUrl: device.base });
  t.after(async () => {
    release.resolve();
    await engine.close();
    await device.stop();
    await fs.rm(root, { recursive: true, force: true });
  });
  const args = { workflow: graph, scope: 'local', idempotencyKey: 'coalesced-run' };
  const original = engine.run(args);
  await sent.promise;
  const stop = new AbortController();
  const follower = engine.run(args, stop.signal).then(() => null, e => e);
  try {
    stop.abort();
    assert.equal((await within(follower))?.name, 'AbortError');
    assert.equal(device.posts.length, 1);
  } finally {
    release.resolve();
    const job = await original;
    assert.equal(job.status, 'queued');
    assert.equal((await engine.run(args)).id, job.id);
    assert.equal(device.posts.length, 1);
  }
});

test('coordinator shutdown flushes release of a persisted notice before a new owner takes the writer role', { timeout: 8500 }, async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, 'operator.json'), JSON.stringify({
    binding: 'existing-session', bindingId: 'b'.repeat(32), conversation: 'local-test-binding',
  }));
  await f.call('update_settings', { notificationMode: 'existing-session' });
  const job = await f.finish(await f.submit());
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), shutdown = Promise.withResolvers();
  const rt = f.owner.rt, persist = rt.persist.bind(rt), close = rt.close.bind(rt);
  let claimId;
  rt.persist = async (session, patch) => {
    await persist(session, patch);
    if (!claimId && session.state.delivered[job.id] === 'claimed') {
      claimId = session.state.claims[job.id].id;
      entered.resolve();
      await release.promise;
    }
  };
  rt.close = () => {
    const closing = close();
    shutdown.resolve();
    return closing;
  };
  const taking = f.owner.call('internal_take_notice', {});
  await entered.promise;
  const closing = f.owner.close();
  try {
    await shutdown.promise;
    await assert.rejects(within(closing, 100), /did not settle promptly/);
  } finally {
    release.resolve();
    await closing;
    assert.deepEqual(await taking, { notice: null });
  }
  const replacement = new Broker(f.owner.base);
  t.after(() => replacement.close());
  const { notice } = await replacement.call('internal_take_notice', {}, AbortSignal.timeout(1500));
  assert.equal(notice.jobId, job.id);
  assert.notEqual(notice.claimId, claimId);
  assert.equal(f.device.posts.length, 1);
  // Simulate the watcher acknowledging a claim. No external host is called.
  const args = { sessionKey: f.sessionKey, jobId: job.id, claimId: notice.claimId, delivered: true };
  const results = await Promise.all([
    replacement.call('internal_notice_receipt', args),
    replacement.call('internal_notice_receipt', args),
  ]);
  assert.deepEqual(results, [{ ok: true }, { ok: false }]);
});
