import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { mock } from '../engine/mock.mjs';

const graph = JSON.parse(await readFile(new URL('../../../examples/01-local-smoke.api.json', import.meta.url)));
const objectInfo = {
  EmptyImage: {
    input: { required: {
      width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'],
    } },
    output: ['IMAGE'], output_node: false, python_module: 'nodes',
  },
  SaveImage: {
    input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    output: [], output_node: true, python_module: 'nodes',
  },
};

test('a disconnected remote watcher cannot consume a claim which was saved but never handed off', { timeout: 8000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'agy-r6-notice-handoff-'));
  const m = await mock({ objectInfo });
  const owner = new Broker(home), remote = new Broker(home);
  const saved = Promise.withResolvers(), release = Promise.withResolvers(), serverAborted = Promise.withResolvers();
  t.after(async () => {
    release.resolve();
    await Promise.allSettled([remote.close(), owner.close()]);
    await m.stop();
    await rm(home, { force: true, recursive: true });
  });

  const { sessionKey } = await owner.call('open_session', {});
  const base = join(home, 'studios', sessionKey);
  const state = () => readFile(join(base, 'state.json'), 'utf8').then(JSON.parse);
  const call = (method, args) => owner.call(method, { sessionKey, ...args });
  await writeFile(join(base, 'operator.json'), JSON.stringify({
    binding: 'existing-session', bindingId: 'a'.repeat(32), conversation: 'r6-local-fixture',
  }));
  await call('connect', { url: m.base });
  await call('update_settings', { notificationMode: 'existing-session' });
  const { workflow } = await call('import_workflow', { name: 'R6 local fixture', graph });
  const { job } = await call('run_workflow', { workflowId: workflow.id, idempotencyKey: 'r6-handoff' });
  m.finish(job.promptId);
  assert.equal((await call('wait_job', { jobId: job.id, timeoutMs: 3000 })).job.status, 'succeeded');

  // Delay only the first handoff after its normal atomic write succeeds.
  // The local RPC then observes a real remote response/socket close.
  const rt = owner.rt, persist = rt.persist.bind(rt), dispatch = rt.dispatch.bind(rt);
  let hold = true;
  rt.persist = async (session, patch) => {
    await persist(session, patch);
    if (hold && session.state.delivered[job.id] === 'claimed') {
      hold = false;
      saved.resolve();
      await release.promise;
    }
  };
  rt.dispatch = (method, args, signal) => {
    if (method === 'internal_take_notice' && signal && hold) {
      if (signal.aborted) serverAborted.resolve();
      else void once(signal, 'abort').then(() => serverAborted.resolve());
    }
    return dispatch(method, args, signal);
  };
  const stop = new AbortController();
  const pending = assert.rejects(remote.call('internal_take_notice', {}, stop.signal), { name: 'AbortError' });
  await saved.promise;
  const original = await state();
  assert.equal(original.delivered[job.id], 'claimed');
  stop.abort();
  await pending;
  await serverAborted.promise;
  release.resolve();
  await rt.serial;
  assert.equal((await state()).delivered[job.id], undefined);

  const { notice } = await remote.call('internal_take_notice', {}, AbortSignal.timeout(1500));
  assert.equal(notice.jobId, job.id);
  assert.notEqual(notice.claimId, original.claims[job.id].id);
  assert.equal((await call('internal_check_notice', { jobId: job.id, claimId: notice.claimId })).allowed, true);
  await call('internal_notice_receipt', { jobId: job.id, claimId: notice.claimId, delivered: true });
  assert.equal((await state()).delivered[job.id], 'accepted-by-agentapi');
  assert.equal(m.posts.length, 1);
});
