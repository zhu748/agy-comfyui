import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { descriptor, mock, until } from '../engine/mock.mjs';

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

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r12-output-evidence-'));
  const opts = { objectInfo };
  const device = await mock(opts);
  const owner = new Broker(home), peer = new Broker(home);
  t.after(async () => {
    await Promise.allSettled([owner.close(), peer.close()]);
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await owner.call('open_session', {});
  const call = (method, args = {}) => peer.call(method, { sessionKey, ...args });
  await call('connect', { url: device.base });
  const { workflow } = await call('import_workflow', { name: 'R12 history output evidence', graph });
  const start = async idempotencyKey => (await call('run_workflow', { workflowId: workflow.id, idempotencyKey })).job;
  return { opts, device, owner, sessionKey, start, call };
}

test('successful status-only, malformed output or transient history cannot seal a scoped media catalogue', { timeout: 12000 }, async t => {
  const f = await fixture(t);
  const job = await f.start('deferred-output-map');
  const first = descriptor('confirmed-from-ws.png'), second = descriptor('written-later.png');
  f.device.event(job.promptId, 'executed', { node: '2', output: { images: [first] } });
  await until(async () => (await f.call('get_job', { jobId: job.id })).job.outputs.length === 1);
  f.device.finish(job.promptId, { notify: false, outputs: {} });
  const history = f.device.history.get(job.promptId);
  delete history.outputs;
  f.device.event(job.promptId, 'execution_success');
  const result = await f.call('wait_job', { jobId: job.id, timeoutMs: 3000 });
  assert.equal(result.job.status, 'succeeded');
  assert.deepEqual(result.job.outputs.map(o => o.filename), [first.filename]);

  const reads = () => f.device.requests.filter(r => r === 'GET /history/' + job.promptId).length;
  const read = async () => (await f.call('get_outputs', { jobId: job.id })).outputs.map(o => o.filename);
  let before = reads();
  assert.deepEqual(await read(), [first.filename], 'status-only history does not discard retained output');
  assert.equal(reads() - before, 1, 'status-only history cannot block future explicit enrichment');
  history.outputs = { 2: { images: [first] }, 3: null };
  assert.deepEqual(await read(), [first.filename], 'a partially materialized map retains known assets');
  history.outputs = {};
  assert.deepEqual(await read(), [first.filename], 'an empty map cannot invalidate previously verified WS media');

  f.opts.onHistory = () => { throw Error('simulated transient fixture read failure'); };
  before = reads();
  assert.deepEqual(await read(), [first.filename]);
  assert.equal(reads() - before, 1);
  assert.equal((await f.call('get_job', { jobId: job.id })).job.status, 'succeeded');

  history.outputs = { 2: { images: [first, second] } };
  const held = Promise.withResolvers(), release = Promise.withResolvers(), both = Promise.withResolvers();
  const { engine } = await f.owner.rt.open(f.sessionKey);
  const original = engine.refreshOutputs.bind(engine);
  let joined = 0;
  engine.refreshOutputs = (...args) => {
    const p = original(...args);
    if (++joined === 2) both.resolve();
    return p;
  };
  f.opts.onHistory = async () => { held.resolve(); await release.promise; };
  before = reads();
  const parallel = Promise.all([read(), read()]);
  try {
    await Promise.all([held.promise, both.promise]);
  } finally {
    release.resolve();
  }
  assert.deepEqual(await parallel, [[first.filename, second.filename], [first.filename, second.filename]]);
  assert.equal(reads() - before, 1, 'concurrent explicit same-job readback joins the one probe');
  f.opts.onHistory = undefined;
  before = reads();
  assert.deepEqual(await read(), [first.filename, second.filename]);
  assert.equal(reads(), before, 'a verified successful output map stops further history reads');
  assert.equal(f.device.posts.length, 1);
});

test('a well-formed successful empty history is valid evidence if no earlier media contradicts it', async t => {
  const f = await fixture(t);
  const job = await f.start('intentionally-empty-output-map');
  f.device.finish(job.promptId, { outputs: {} });
  assert.equal((await f.call('wait_job', { jobId: job.id, timeoutMs: 3000 })).job.status, 'succeeded');
  const recordedRequests = [...f.device.requests];
  assert.deepEqual((await f.call('get_outputs', { jobId: job.id })).outputs, []);
  assert.deepEqual(f.device.requests, recordedRequests);
});
