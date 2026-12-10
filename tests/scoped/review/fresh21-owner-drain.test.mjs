import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { mock } from '../engine/mock.mjs';

test('a broker cannot hand off the writer lock while a local settings RPC can still commit', { timeout: 7000 }, async t => {
  const home = await fs.mkdtemp(join(tmpdir(), 'agy-scoped-owner-drain-'));
  const first = new Broker(home), next = new Broker(home);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const realRead = fs.readFile;
  t.after(async () => {
    release.resolve();
    fs.readFile = realRead;
    await Promise.allSettled([first.close(), next.close()]);
    await fs.rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await first.call('open_session', {});
  const operator = join(home, 'studios', sessionKey, 'operator.json');
  await fs.writeFile(operator, '{}');
  fs.readFile = async (path, ...args) => {
    if (path === operator) {
      entered.resolve();
      await release.promise;
    }
    return realRead(path, ...args);
  };
  const old = first.call('update_settings', { sessionKey, waitTimeoutMs: 5000 });
  // Observe both outcomes; the assertion after handoff checks the old update.
  const result = old.then(value => ({ value }), error => ({ error }));
  await entered.promise;
  try {
    const closed = first.close();
    assert.equal(await Promise.race([closed.then(() => 'closed'), delay(120, 'waiting')]), 'waiting',
      'the old writer must not release its lock with an admitted mutation still paused');
    await fs.stat(join(home, 'writer.lock'));
    release.resolve();
    const stopped = await result;
    assert.match(stopped.error?.message ?? '', /退出|停止|aborted/i);
    await closed;
    const nextState = await next.call('get_settings', { sessionKey });
    assert.equal(nextState.settings.waitTimeoutMs, 45000, 'an update not committed before shutdown stays unchanged');
    await next.call('update_settings', { sessionKey, waitTimeoutMs: 8000 });
    const saved = JSON.parse(await realRead(join(home, 'studios', sessionKey, 'state.json'), 'utf8'));
    assert.equal(saved.settings.waitTimeoutMs, 8000, 'the replacement owner still persists new settings');
  } finally {
    release.resolve();
    await result;
  }
});

const graph = JSON.parse(await fs.readFile(new URL('../../../examples/01-local-smoke.api.json', import.meta.url)));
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

test('broker shutdown ends local wait and watch without cancelling the accepted ComfyUI job', { timeout: 7000 }, async t => {
  const home = await fs.mkdtemp(join(tmpdir(), 'agy-scoped-owner-wait-')), device = await mock({ objectInfo });
  const first = new Broker(home), next = new Broker(home);
  t.after(async () => {
    await Promise.allSettled([first.close(), next.close()]);
    await device.stop();
    await fs.rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await first.call('open_session', {});
  const call = (method, args) => first.call(method, { sessionKey, ...args });
  await call('connect', { url: device.base });
  const { workflow } = await call('import_workflow', { name: 'Owner shutdown', graph });
  const { job } = await call('run_workflow', { workflowId: workflow.id, idempotencyKey: 'shutdown-wait' });
  const status = await call('watch_job', { jobId: job.id });
  const waiting = call('wait_job', { jobId: job.id, timeoutMs: 60_000 });
  const watching = call('watch_job', {
    jobId: job.id, after: status.revision, serverInstanceId: status.serverInstanceId, timeoutMs: 25_000,
  });
  // Admission is proven by both distinct waiters being installed on the
  // actual per-job bus before shutting down the broker.
  const session = await first.rt.sessions.get(sessionKey);
  const event = 'job:' + job.id;
  for (let i = 0; i < 40 && session.bus.listenerCount(event) < 2; i++) await delay(10);
  assert.equal(session.bus.listenerCount(event), 2);
  const settlements = Promise.allSettled([waiting, watching]);
  await first.close();
  const stopped = await settlements;
  for (const done of stopped) {
    assert.equal(done.status, 'rejected', 'a stopped wait must not masquerade as a new progress observation');
    assert.match(done.reason.message, /退出|停止|终止|aborted/i);
  }
  assert.equal(session.bus.listenerCount(event), 0);
  assert.equal(device.posts.length, 1);
  assert.equal(device.requests.filter(r => r === 'POST /interrupt' || r === 'POST /queue').length, 0);
  device.finish(job.promptId);
  await next.call('connect', { sessionKey });
  const observed = await next.call('wait_job', { sessionKey, jobId: job.id, timeoutMs: 3000 });
  assert.equal(observed.job.status, 'succeeded');
});
