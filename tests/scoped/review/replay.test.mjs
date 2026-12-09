import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runtime } from '../../../src/scoped/service/runtime.ts';
import { mock } from '../engine/mock.mjs';

const graph = JSON.parse(await readFile(new URL('../../../examples/01-local-smoke.api.json', import.meta.url)));
const objectInfo = {
  EmptyImage: {
    input: { required: {
      width: ['INT', { min: 1, max: 8192 }],
      height: ['INT', { min: 1, max: 8192 }],
      batch_size: ['INT', { min: 1, max: 64 }],
      color: ['INT', { min: 0, max: 16777215 }],
    } },
    output: ['IMAGE'], output_node: false, python_module: 'nodes',
  },
  SaveImage: {
    input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    output: [], output_node: true, python_module: 'nodes',
  },
};

test('a committed scoped submission can be replayed offline without weakening key conflicts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-offline-replay-'));
  const m = await mock({ objectInfo });
  let runtime = new Runtime(dir), serverStopped = false;
  t.after(async () => {
    await runtime.close();
    if (!serverStopped) await m.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const { sessionKey } = await runtime.dispatch('open_session', {});
  const dispatch = (method, args) => runtime.dispatch(method, { sessionKey, ...args });
  await dispatch('connect', { url: m.base });
  const { workflow } = await dispatch('import_workflow', { name: 'Local color card', graph });
  const args = { workflowId: workflow.id, idempotencyKey: 'same-request', overrides: { '1.width': 96, '1.height': 80 } };
  const { job } = await dispatch('run_workflow', args);
  m.event(job.promptId, 'execution_error', { node_id: '2', exception_message: 'Fixture write failure' });
  assert.equal((await dispatch('wait_job', { jobId: job.id, timeoutMs: 2000 })).job.status, 'failed');
  const retryArgs = { jobId: job.id, idempotencyKey: 'same-retry' };
  const { job: retry } = await dispatch('retry_job', retryArgs);
  m.finish(retry.promptId);
  assert.equal((await dispatch('wait_job', { jobId: retry.id, timeoutMs: 2000 })).job.status, 'succeeded');
  await runtime.close();
  await m.stop();
  serverStopped = true;
  runtime = new Runtime(dir);

  const { job: prior } = await dispatch('run_workflow', { ...args, overrides: { '1.height': 80, '1.width': 96 } });
  assert.equal(prior.id, job.id);
  assert.equal(prior.status, 'failed');
  assert.equal((await dispatch('retry_job', retryArgs)).job.id, retry.id);
  await assert.rejects(dispatch('run_workflow', { ...args, overrides: { ...args.overrides, '1.width': 97 } }), /幂等/);
  await assert.rejects(dispatch('run_workflow', { ...args, workflowId: 'another-workflow' }), /幂等/);
  assert.equal(m.posts.length, 2);
});
