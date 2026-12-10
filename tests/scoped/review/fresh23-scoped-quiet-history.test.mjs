import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { descriptor, mock, snooze, until } from '../engine/mock.mjs';

const graph = JSON.parse(await readFile(new URL('../../../examples/01-local-smoke.api.json', import.meta.url)));
const objectInfo = {
  EmptyImage: { input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
    output: ['IMAGE'], python_module: 'nodes' },
  SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    output: [], output_node: true, python_module: 'nodes' },
};

async function fixture(t, options = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh23-scoped-'));
  const device = await mock({ objectInfo, ...options });
  const owner = new Broker(home), peer = new Broker(home);
  t.after(async () => {
    await Promise.allSettled([peer.close(), owner.close()]);
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await owner.call('open_session', {});
  const call = (method, args = {}) => peer.call(method, { sessionKey, ...args });
  await call('connect', { url: device.base });
  const { workflow } = await call('import_workflow', { name: 'Quiet queue fixture', graph });
  let count = 0;
  const start = async () => {
    const { job } = await call('run_workflow', { workflowId: workflow.id, idempotencyKey: 'quiet-' + ++count });
    return job;
  };
  const send = q => device.sockets.get(device.posts.at(-1).client_id).send(JSON.stringify({
    type: 'status', data: { status: { exec_info: { queue_remaining: q } } },
  }));
  return { call, device, start, send };
}

test('a quiet drain gives missing history one bounded retry, then uses the exact owned terminal row', { timeout: 7000 }, async t => {
  let device, reads = 0;
  const f = await fixture(t, {
    onHistory(pid) {
      // The first read really responds with {}; the next sees published history.
      if (++reads === 2) device.finish(pid, { notify: false, outputs: { 2: { images: [descriptor('late.png')] } } });
    },
  });
  device = f.device;
  const job = await f.start();
  f.send(1); f.send(0);
  const { job: final } = await f.call('wait_job', { jobId: job.id, timeoutMs: 1500 });
  assert.equal(final.status, 'succeeded', 'one late publication must not leave a quiet run queued');
  assert.deepEqual(final.outputs.map(x => x.filename), ['late.png']);
  f.send(0); f.send(0);
  await snooze(300);
  assert.equal(reads, 2);
  assert.equal(device.posts.length, 1);
  assert.equal(device.wsCount, 1);
});

test('quiet drain retry has a strict cap with missing history and tolerates repeated idle frames', { timeout: 7000 }, async t => {
  const f = await fixture(t);
  const job = await f.start();
  const reads = () => f.device.requests.filter(r => r === 'GET /history/' + job.promptId).length;
  f.send(1); f.send(0);
  await until(() => reads() >= 1);
  f.send(0); f.send(0);
  const final = await f.call('wait_job', { jobId: job.id, timeoutMs: 700 });
  assert.equal(final.job.status, 'queued', 'a missing row is not a terminal result');
  assert.equal(final.timedOut, true);
  assert.equal(reads(), 2);
  assert.equal(f.device.posts.length, 1);
});

test('a busy queue suppresses the pending retry; a later observed drain has its own bound', { timeout: 7000 }, async t => {
  let f, reads = 0;
  f = await fixture(t, {
    onHistory() { if (++reads === 1) f.send(1); },
  });
  const job = await f.start();
  f.send(1); f.send(0);
  await until(() => reads === 1);
  await snooze(340);
  assert.equal(reads, 1, 'an older idle observation cannot trigger a retry on a busy device');
  f.device.finish(job.promptId, { notify: false });
  f.send(0);
  const final = await f.call('wait_job', { jobId: job.id, timeoutMs: 1500 });
  assert.equal(final.job.status, 'succeeded');
  assert.equal(reads, 2);
});

test('scoped node name pages coalesce and never deep-copy heavyweight schemas used only for names', { timeout: 7000 }, async t => {
  const choices = ['unique-choice', '界'.repeat(100000)];
  const catalog = { Zebra: {}, Alpha: { input: { required: { model: [choices] } } }, alphaDetail: {} };
  const f = await fixture(t, { objectInfo: { ...objectInfo, ...catalog } });
  const original = globalThis.structuredClone;
  let copies = 0;
  globalThis.structuredClone = (value, ...args) => {
    if (value?.Alpha?.input?.required?.model?.[0]?.[0] === 'unique-choice') copies++;
    return original(value, ...args);
  };
  try {
    const [first, second] = await Promise.all([
      f.call('list_nodes', { query: 'ALPHA', limit: 1 }),
      f.call('list_nodes', { query: 'alpha', offset: 1, limit: 1 }),
    ]);
    assert.deepEqual(first, { nodes: ['Alpha'], offset: 0, total: 2, nextOffset: 1 });
    assert.deepEqual(second, { nodes: ['alphaDetail'], offset: 1, total: 2 });
    assert.equal(f.device.requests.filter(r => r === 'GET /object_info').length, 1);
    assert.equal(copies, 0, 'large per-node input schemas should not be cloned for name-only pages');
    const detail = await f.call('list_nodes', { className: 'Alpha' });
    assert.deepEqual(detail.nodes, { Alpha: catalog.Alpha });
    assert.equal(f.device.requests.filter(r => r === 'GET /object_info/Alpha').length, 1);
  } finally {
    globalThis.structuredClone = original;
  }
});
