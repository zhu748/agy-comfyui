import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Broker } from '../src/scoped/service/broker.ts';
import { descriptor, mock, snooze, until } from './scoped/engine/mock.mjs';

const graph = JSON.parse(await readFile(new URL('../examples/01-local-smoke.api.json', import.meta.url)));
const objectInfo = {
  EmptyImage: { input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
    output: ['IMAGE'], python_module: 'nodes' },
  SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    output: [], output_node: true, python_module: 'nodes' },
};

async function fixture(t, options = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh21-queue-drain-'));
  const device = await mock({ objectInfo, ...options });
  const broker = new Broker(home);
  t.after(async () => {
    await broker.close();
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await broker.call('open_session', {});
  const call = (method, args = {}) => broker.call(method, { sessionKey, ...args });
  await call('connect', { url: device.base });
  const { workflow } = await call('import_workflow', { name: 'Queue drain fixture', graph });
  const start = idempotencyKey => call('run_workflow', { workflowId: workflow.id, idempotencyKey });
  const send = (peer, count) => peer.send(JSON.stringify({
    type: 'status', data: { status: { exec_info: { queue_remaining: count } } },
  }));
  return { call, device, start, send };
}

test('verified queue drain recovers a run without terminal WS frames; idle and foreign evidence do not finalize jobs', { timeout: 8000 }, async t => {
  const { call, device, start, send } = await fixture(t);
  const { job } = await start('quiet-completion');
  const peer = device.sockets.get(device.posts[0].client_id);
  assert.ok(peer);
  const reads = () => device.requests.filter(r => r === 'GET /history/' + job.promptId).length;

  send(peer, 0); send(peer, 0);
  await snooze(100);
  assert.equal(reads(), 0, 'repeat idle events must not trigger checks');

  device.event(job.promptId, 'execution_start');
  await until(async () => (await call('get_job', { jobId: job.id })).job.status === 'running');
  send(peer, 1); send(peer, 0);
  await until(() => reads() === 1, 1200);
  assert.equal((await call('get_job', { jobId: job.id })).job.status, 'running', 'queue count is only a hint');

  device.finish(job.promptId, { notify: false, outputs: { 2: { images: [descriptor('quiet.png')] } } });
  const history = device.history.get(job.promptId);
  const marker = history.prompt[3].agy_comfyui_job_id;
  history.prompt[3].agy_comfyui_job_id = 'wrong-request';
  send(peer, 1); send(peer, 0);
  await until(() => reads() === 2, 1200);
  assert.equal((await call('get_job', { jobId: job.id })).job.status, 'running', 'foreign markers must not finalize');

  history.prompt[3].agy_comfyui_job_id = marker;
  send(peer, 1); send(peer, 0);
  const finished = await until(async () => {
    const jobRow = (await call('get_job', { jobId: job.id })).job;
    return jobRow.status === 'succeeded' && jobRow;
  }, 1600);
  assert.deepEqual(finished.outputs.map(o => o.filename), ['quiet.png']);
  assert.equal(device.wsCount, 1, 'healthy socket was not reconnected');
  assert.equal(device.requests.filter(r => r.startsWith('POST ')).length, 1, 'never replay or mutate a queue');
});

test('quiet completion before the prompt HTTP acknowledgment is recovered after ownership is known', { timeout: 8000 }, async t => {
  const pending = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const { call, device, start, send } = await fixture(t, {
    onSubmit(_, id, request) { pending.resolve({ id, request }); return release.promise; },
  });
  const pendingRun = start('late-ack');
  const { id, request } = await pending.promise;
  const peer = device.sockets.get(request.client_id);
  device.finish(id, { notify: false, outputs: { 2: { images: [descriptor('late-ack.png')] } } });
  const queueReads = device.requests.filter(r => r === 'GET /queue').length;
  send(peer, 1); send(peer, 0);
  await snooze(100);
  assert.equal(device.requests.filter(r => r === 'GET /history/' + id).length, 0, 'no completion until HTTP acknowledgment');
  release.resolve();
  const { job } = await pendingRun;
  const finished = await until(async () => {
    const jobRow = (await call('get_job', { jobId: job.id })).job;
    return jobRow.status === 'succeeded' && jobRow;
  }, 1600);
  assert.deepEqual(finished.outputs.map(o => o.filename), ['late-ack.png']);
  assert.equal(device.requests.filter(r => r === 'GET /queue').length, queueReads, 'drain fallback reads exact history only');
  assert.equal(device.posts.length, 1);
});
