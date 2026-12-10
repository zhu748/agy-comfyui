import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComfyClient } from '../src/comfyui/client.ts';
import { ComfyWsMonitor } from '../src/comfyui/ws-monitor.ts';
import { JobManager } from '../src/jobs/job-manager.ts';
import { PluginStore } from '../src/store/store.ts';
import { descriptor, mock, snooze, until } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';

async function fixture(t, options) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh27-native-drain-'));
  const device = await mock({ objectInfo: {
    EmptyImage: { input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } }, output: ['IMAGE'], python_module: 'nodes' },
    SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } }, output: [], output_node: true, python_module: 'nodes' },
  }, ...options });
  const store = new PluginStore(dir);
  const client = new ComfyClient(device.base);
  const ws = new ComfyWsMonitor({ httpUrl: device.base });
  const jobs = new JobManager(store, client, ws);
  t.after(async () => {
    ws.stop();
    await device.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const initial = once(ws, 'status');
  ws.start();
  await initial;
  const start = () => jobs.submitWorkflow({
    prompt: {
      1: {class_type: 'EmptyImage', inputs: {width: 32, height: 24, batch_size: 1, color: 0x306090}},
      7: {class_type: 'SaveImage', inputs: {images: ['1', 0], filename_prefix: 'quiet'}},
    }, workflowName: 'Quiet native run', studioScope: 'fixture', mode: 'async', noticePlan: null,
  });
  const send = async count => {
    const delivered = once(ws, 'status');
    device.sockets.get(ws.getClientId()).send(JSON.stringify({
      type: 'status', data: { status: { exec_info: { queue_remaining: count } } },
    }));
    assert.equal((await delivered)[0].queueRemaining, count);
  };
  const read = id => device.requests.filter(r => r === 'GET /history/' + id).length;
  return { client, ws, start, send, read, device, store, jobs };
}

test('native async runs recover only owned exact history on a busy-to-idle status; never poll idle or repeat a POST', { timeout: 8000 }, async t => {
  const { start, send, read, device, store } = await fixture(t);
  const job = await start();
  const { promptId } = job;
  await send(0); await send(0);
  assert.equal(read(promptId), 0);
  device.event(promptId, 'execution_start');
  await until(() => store.getJob(job.id).status === 'running');
  const queueReads = device.requests.filter(r => r === 'GET /queue').length;
  device.finish(promptId, { notify: false, outputs: { 7: { images: [descriptor('quiet.png')] } } });
  const row = device.history.get(promptId);
  delete row.prompt[3].agy_job_id;
  await send(1); await send(0);
  await until(() => read(promptId) === 1, 1200);
  await snooze(220);
  assert.equal(store.getJob(job.id).status, 'running', 'unmarked output is not drain proof');
  assert.equal(read(promptId), 1, 'do not retry a foreign or unproved row');
  assert.ok(!device.requests.includes('GET /view'));

  row.prompt[3].agy_job_id = job.id;
  await send(1); await send(0); await send(0);
  const done = await until(() => {
    const current = store.getJob(job.id);
    return current.status === 'completed' ? current : undefined;
  }, 1500);
  assert.equal(done.outputs.length, 1);
  assert.equal((await readFile(done.outputs[0].localPath)).subarray(1, 4).toString(), 'PNG');
  assert.equal(read(promptId), 2);
  assert.equal(device.requests.filter(r => r === 'GET /queue').length, queueReads);
  assert.equal(device.requests.filter(r => r.startsWith('POST ')).length, 1);
  assert.equal(device.wsCount, 1);
});

test('a drain before the native HTTP acknowledgement gets one bounded retry for still-empty exact history', { timeout: 8000 }, async t => {
  const submitted = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const { start, send, read, device, store, jobs } = await fixture(t, {
    onSubmit(_state, id) { submitted.resolve(id); return release.promise; },
  });
  const submission = start();
  const pid = await submitted.promise;
  const queueReads = device.requests.filter(r => r === 'GET /queue').length;
  await send(1); await send(0);
  // A same-process store observer can see our durable reservation before
  // this process's pending POST, especially with the Sidecar file watcher.
  jobs.resumePendingAcknowledgements();
  await snooze(75);
  assert.equal(device.requests.filter(r => r === 'GET /queue').length, queueReads);
  assert.equal(read(pid), 0, 'do not probe a not-yet-acknowledged reservation');
  release.resolve();
  const job = await submission;
  await until(() => read(pid) === 1, 1200);
  assert.equal(store.getJob(job.id).status, 'queued', 'empty history does not imply completion or cancellation');
  device.finish(pid, { notify: false });
  await until(() => store.getJob(job.id).status === 'completed', 1500);
  assert.equal(read(pid), 2);
  assert.equal(device.requests.filter(r => r === 'GET /queue').length, queueReads);
  assert.equal(device.posts.length, 1);
});

test('stopping the native monitor abandons a pending drain probe', { timeout: 8000 }, async t => {
  const readStarted = Promise.withResolvers(), release = Promise.withResolvers(), disconnected = Promise.withResolvers();
  t.after(() => release.resolve());
  const { start, send, read, client, ws, device, store } = await fixture(t, {
    onHistory(_id, _req, res) {
      res.once('close', () => disconnected.resolve());
      readStarted.resolve();
      return release.promise;
    },
  });
  const job = await start();
  await send(1); await send(0);
  await Promise.race([readStarted.promise, snooze(1200).then(() => { assert.fail('No exact history probe'); })]);
  ws.stop();
  await Promise.race([disconnected.promise, snooze(1200).then(() => { assert.fail('Socket stop did not abort old history'); })]);
  device.finish(job.promptId, { notify: false });
  release.resolve();
  await snooze(220);
  assert.equal(store.getJob(job.id).status, 'queued');
  assert.equal(read(job.promptId), 1);
  assert.equal(client.getBaseUrl(), device.base);
});

test('native drain history has a four-request concurrency ceiling and no global history scan', { timeout: 8000 }, async t => {
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  let fetching = 0, peak = 0;
  const { start, send, device, store } = await fixture(t, {
    async onHistory() {
      peak = Math.max(peak, ++fetching);
      try { await release.promise; }
      finally { fetching--; }
    },
  });
  const jobs = [];
  for (let i = 0; i < 7; i++) {
    const job = await start();
    device.finish(job.promptId, { notify: false, outputs: {} });
    jobs.push(job);
  }
  await send(7); await send(0);
  await until(() => fetching === 4, 1200);
  await snooze(100);
  assert.equal(fetching, 4);
  release.resolve();
  await until(() => jobs.every(job => store.getJob(job.id).status === 'completed'), 2000);
  assert.equal(peak, 4);
  assert.deepEqual(new Set(device.requests.filter(r => r.startsWith('GET /history'))),
    new Set(jobs.map(job => 'GET /history/' + job.promptId)));
  assert.equal(device.requests.filter(r => r.startsWith('GET /history')).length, jobs.length);
  assert.equal(device.posts.length, jobs.length);
});
