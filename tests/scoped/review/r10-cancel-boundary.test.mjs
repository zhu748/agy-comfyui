import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { mock } from '../engine/mock.mjs';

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

async function fixture(t, older = false) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r10-cancel-'));
  const opts = { objectInfo, noTargetCancel: older };
  const device = await mock(opts);
  const owner = new Broker(home), client = new Broker(home);
  t.after(async () => {
    await Promise.allSettled([client.close(), owner.close()]);
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await owner.call('open_session', {});
  const call = (method, args, signal) => client.call(method, { sessionKey, ...args }, signal);
  await call('connect', { url: device.base });
  const { workflow } = await call('import_workflow', { name: 'local R10 cancellation fixture', graph });
  const { job } = await call('run_workflow', { workflowId: workflow.id, idempotencyKey: 'queued-job' });

  const serverAborted = Promise.withResolvers(), serverSettled = Promise.withResolvers();
  const original = owner.rt.dispatch.bind(owner.rt);
  let watched = false;
  owner.rt.dispatch = (method, args, signal) => {
    const p = original(method, args, signal);
    if (!watched && method === 'cancel_job') {
      watched = true;
      if (signal.aborted) serverAborted.resolve();
      else signal.addEventListener('abort', serverAborted.resolve, { once: true });
      void p.then(result => serverSettled.resolve({ result }), error => serverSettled.resolve({ error }));
    }
    return p;
  };
  return { opts, device, job, call, serverAborted, serverSettled };
}

for (const fallback of [false, true]) {
  test('closing a scoped caller before the ' + (fallback ? 'legacy exact queue delete' : 'targeted cancel POST') +
    ' does not dispatch that mutation', { timeout: 8000 }, async t => {
      const f = await fixture(t, fallback);
      const captured = Promise.withResolvers(), release = Promise.withResolvers();
      let reads = 0;
      f.opts.onQueueSnapshot = async () => {
        reads++;
        if (reads !== (fallback ? 2 : 1)) return;
        captured.resolve();
        await release.promise;
      };
      const controller = new AbortController();
      const pending = assert.rejects(f.call('cancel_job', { jobId: f.job.id }, controller.signal), { name: 'AbortError' });
      try {
        await captured.promise;
        controller.abort();
        await pending;
        await f.serverAborted.promise;
      } finally {
        release.resolve();
      }
      assert.equal((await f.serverSettled.promise).error?.name, 'AbortError');
      const fresh = (await f.call('get_job', { jobId: f.job.id })).job;
      assert.equal(fresh.status, 'queued');
      assert.equal(fresh.cancelRequested, undefined);
      assert.deepEqual(f.device.cancelRoutes, []);
      assert.equal(f.device.requests.filter(p => p === 'POST /api/jobs/' + f.job.promptId + '/cancel').length, fallback ? 1 : 0);
      assert.ok(!f.device.requests.includes('POST /queue'));
      assert.ok(!f.device.requests.includes('POST /interrupt'));

      // A new explicit request still works, without repeating generation.
      f.opts.onQueueSnapshot = undefined;
      assert.equal((await f.call('cancel_job', { jobId: f.job.id })).job.status, 'cancelled');
      assert.equal(f.device.cancelRoutes.length, 1);
      assert.equal(f.device.posts.length, 1);
    });
}

test('closing a scoped caller after an accepted cancel does not stop reconciliation or resend it', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const accepted = Promise.withResolvers(), release = Promise.withResolvers();
  f.opts.onQueueSnapshot = async () => {
    if (!f.device.cancelRoutes.length) return;
    accepted.resolve();
    await release.promise;
  };
  const controller = new AbortController();
  const pending = assert.rejects(f.call('cancel_job', { jobId: f.job.id }, controller.signal), { name: 'AbortError' });
  try {
    await accepted.promise;
    controller.abort();
    await pending;
    await f.serverAborted.promise;
  } finally {
    release.resolve();
  }
  const out = await f.serverSettled.promise;
  assert.equal(out.result.job.status, 'cancelled');
  assert.equal((await f.call('get_job', { jobId: f.job.id })).job.status, 'cancelled');
  assert.equal(f.device.cancelRoutes.length, 1);
  assert.equal(f.device.posts.length, 1);
  assert.ok(!f.device.requests.includes('POST /interrupt'));
});

test('server failure after a targeted write gets one readback, not a second cancellation or fabricated success', async t => {
  const f = await fixture(t);
  const historyRoute = 'GET /history/' + f.job.promptId;
  const historyReads = f.device.requests.filter(p => p === historyRoute).length;
  // This ordinary fixture removes the queued row, but its response handler
  // fails before sending the success acknowledgement. No history exists yet.
  Object.defineProperty(f.opts, 'declineTargetCancel', { get() {
    f.device.queue.delete(f.job.promptId);
    throw Error('simulated reply failure');
  } });
  await assert.rejects(f.call('cancel_job', { jobId: f.job.id }), /did not confirm.*no cancellation was retried/i);
  assert.equal(f.device.requests.filter(p => p === historyRoute).length - historyReads, 1);
  assert.deepEqual(f.device.cancelRoutes.map(row => row.id), [f.job.promptId]);
  const { job } = await f.call('get_job', { jobId: f.job.id });
  assert.equal(job.status, 'unknown', 'absence without a verified cancel is not proof of cancellation');
  assert.equal(job.cancelRequested, undefined);
  assert.ok(!f.device.requests.includes('POST /queue'));
  assert.ok(!f.device.requests.includes('POST /interrupt'));
  assert.equal(f.device.posts.length, 1);
});
