import test from 'node:test';
import assert from 'node:assert/strict';
import { EndpointGate } from '../../../src/scoped/service/gate.ts';
test('endpoint gate: concurrent readers, fair exclusive edit, cancelled queued edit never applies', async () => {
  const g = new EndpointGate(),
    seen = [];
  let releaseA, releaseB;
  const a = g.with('read', async () => {
      seen.push('A');
      await new Promise((r) => (releaseA = r));
    }),
    b = g.with('read', async () => {
      seen.push('B');
      await new Promise((r) => (releaseB = r));
    });
  await Promise.resolve();
  assert.deepEqual(seen, ['A', 'B']);
  const w = g.with('write', async () => {
      seen.push('W');
    }),
    abort = new AbortController(),
    reject = g.with('write', async () => seen.push('not allowed'), abort.signal),
    c = g.with('read', async () => {
      seen.push('C');
    });
  abort.abort();
  await assert.rejects(reject, /取消/);
  releaseA();
  await a;
  assert.deepEqual(seen, ['A', 'B']);
  releaseB();
  await Promise.all([b, w, c]);
  assert.deepEqual(seen, ['A', 'B', 'W', 'C']);
});

test('a cancelled sidecar long-read cannot consume an already eligible delivery', async (t) => {
  const { Runtime } = await import('../../../src/scoped/service/runtime.ts'),
    { mock } = await import('../engine/mock.mjs');
  const fs = await import('node:fs/promises'),
    path = await import('node:path'),
    os = await import('node:os');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-recover-claim-')),
    rt = new Runtime(home);
  const source = JSON.parse(
    await fs.readFile(new URL('../../../examples/01-local-smoke.api.json', import.meta.url), 'utf8'),
  );
  const m = await mock({
    objectInfo: {
      EmptyImage: {
        input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
        output: ['IMAGE'],
        output_node: false,
        python_module: 'nodes',
      },
      SaveImage: {
        input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
        output: [],
        output_node: true,
        python_module: 'nodes',
      },
    },
  });
  t.after(async () => {
    await rt.close();
    await m.stop();
    await fs.rm(home, { recursive: true, force: true });
  });
  const { sessionKey: k } = await rt.dispatch('open_session', {}),
    use = (method, a = {}) => rt.dispatch(method, { sessionKey: k, ...a });
  await fs.writeFile(
    path.join(home, 'studios', k, 'operator.json'),
    JSON.stringify({ binding: 'existing-session', bindingId: 'a'.repeat(32), conversation: 'fixture-A' }),
  );
  await use('connect', { url: m.base });
  await use('update_settings', { notificationMode: 'existing-session' });
  const { workflow: w } = await use('import_workflow', { name: 'own-claim-test', graph: source }),
    { job } = await use('run_workflow', { workflowId: w.id, idempotencyKey: 'cancelled-reader' });
  m.finish(job.id);
  await use('wait_job', { jobId: job.id });
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await rt.dispatch('internal_take_notice', {}, aborted.signal), { notice: null });
  const actual = await rt.dispatch('internal_take_notice', {});
  assert.equal(actual.notice.jobId, job.id);
  assert.equal(
    (await use('internal_check_notice', { claimId: actual.notice.claimId, jobId: job.id })).allowed,
    true,
  );
});
