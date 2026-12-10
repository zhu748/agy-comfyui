import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Broker } from '../src/scoped/service/broker.ts';
import { descriptor, mock, until } from './scoped/engine/mock.mjs';

const graph = JSON.parse(await readFile(new URL('../examples/01-local-smoke.api.json', import.meta.url)));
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
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r16-history-text-'));
  const device = await mock({ objectInfo });
  let broker = new Broker(home);
  t.after(async () => {
    await broker.close();
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await broker.call('open_session', {});
  const call = (method, args = {}) => broker.call(method, { sessionKey, ...args });
  await call('connect', { url: device.base });
  const { workflow } = await call('import_workflow', { name: 'Late terminal text', graph });
  const run = async () => (await call('run_workflow', { workflowId: workflow.id })).job;
  const wait = async id => (await call('wait_job', { jobId: id, timeoutMs: 3000 })).job;
  const view = (id, textView = {}) => call('get_job', { jobId: id, textView });
  const restart = async () => {
    await broker.close();
    broker = new Broker(home);
    await broker.call('ping', {});
  };
  return { call, device, run, wait, view, restart };
}

function initialStatusOnly(device, job) {
  device.finish(job.promptId, { notify: false });
  const history = device.history.get(job.promptId);
  delete history.outputs;
  device.event(job.promptId, 'execution_success');
  return history;
}

test('explicit asset refresh archives late terminal text without adding device reads to text views or leaking text', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const job = await f.run();
  const history = initialStatusOnly(f.device, job);
  assert.equal((await f.wait(job.id)).status, 'succeeded');
  assert.equal((await f.view(job.id)).textView.state, 'unknown');
  const lateText = 'scoped late terminal text: 42';
  history.outputs = { 2: { text: [lateText], images: [descriptor()] } };
  const assets = await f.call('get_outputs', { jobId: job.id });
  assert.deepEqual(assets.outputs.map(o => o.filename), ['result.png']);
  assert.ok(!JSON.stringify(assets).includes(lateText));
  const before = [...f.device.requests];
  const title = await f.view(job.id);
  assert.equal(title.textView.catalogEvidence, 'authoritative_terminal_history');
  assert.equal((await f.view(job.id, { nodeId: '2' })).textView.text, lateText);
  const ordinary = await f.call('get_job', { jobId: job.id });
  assert.ok(!JSON.stringify(ordinary).includes(lateText));
  await f.restart();
  assert.equal((await f.view(job.id, { nodeId: '2' })).textView.text, lateText);
  assert.deepEqual(f.device.requests, before);
  assert.equal(f.device.posts.length, 1);
});

test('late history requires exact markers and preserves earlier retained WS text omitted by the final map', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const job = await f.run();
  const original = 'only delivered over the owned WebSocket';
  f.device.event(job.promptId, 'executed', { node: '2', output: { text: [original] } });
  await until(async () => (await f.view(job.id)).textView.state === 'available');
  const history = initialStatusOnly(f.device, job);
  assert.equal((await f.wait(job.id)).status, 'succeeded');
  await f.restart();
  const foreign = 'not owned by the plugin job';
  history.outputs = { 3: { text: [foreign] } };
  const meta = history.prompt[3];
  history.prompt[3] = { ...meta, agy_comfyui_job_id: 'different-job' };
  await f.call('get_outputs', { jobId: job.id });
  assert.equal((await f.view(job.id)).textView.total, 1);
  assert.ok(!JSON.stringify(await f.view(job.id, { nodeId: '3' })).includes(foreign));
  const late = 'late but attributable';
  history.prompt[3] = meta;
  history.outputs = { 3: { text: [late] } };
  await f.call('get_outputs', { jobId: job.id });
  const catalog = await f.view(job.id);
  assert.equal(catalog.textView.catalogEvidence, 'retained_partial');
  assert.equal(catalog.textView.total, 2);
  assert.equal((await f.view(job.id, { nodeId: '2' })).textView.text, original);
  assert.equal((await f.view(job.id, { nodeId: '3' })).textView.text, late);
  assert.equal(f.device.posts.length, 1);
});
