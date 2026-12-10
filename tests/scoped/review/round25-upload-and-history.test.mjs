import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rename, rm, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { descriptor, mock, PNG, until } from '../engine/mock.mjs';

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
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r25-scoped-evidence-'));
  const options = { objectInfo };
  const device = await mock(options);
  const owner = new Broker(home), peer = new Broker(home);
  t.after(async () => {
    await device.stop();
    await Promise.allSettled([owner.close(), peer.close()]);
    await rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await owner.call('open_session', {});
  const call = (method, args = {}, signal) => peer.call(method, { sessionKey, ...args }, signal);
  const statePath = path.join(home, 'studios', sessionKey, 'state.json');
  const state = async () => JSON.parse(await readFile(statePath, 'utf8'));
  const connect = async () => {
    await call('connect', { url: device.base });
    const s = await owner.rt.open(sessionKey);
    await s.saving;
    return s;
  };
  const upload = (filename, signal) =>
    call('upload_media', { filename, mime: 'image/png', data: PNG.toString('base64') }, signal);
  const start = async key => {
    const { workflow } = await call('import_workflow', { name: 'Exact output history', graph });
    return (await call('run_workflow', { workflowId: workflow.id, idempotencyKey: key })).job;
  };
  return { options, device, owner, call, connect, upload, start, state, statePath, sessionKey };
}

test('scoped upload stopped during implicit readiness never posts the file', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const session = await f.connect();
  f.device.sockets.get(session.engine.connection().clientId).terminate();
  await until(() => !session.engine.connection().connected);
  const entered = Promise.withResolvers(), released = Promise.withResolvers(),
    aborted = Promise.withResolvers(), settled = Promise.withResolvers();
  f.options.onStats = async () => { entered.resolve(); await released.promise; };
  const dispatch = f.owner.rt.dispatch.bind(f.owner.rt);
  f.owner.rt.dispatch = (method, args, signal) => {
    const p = dispatch(method, args, signal);
    if (method === 'upload_media') {
      signal.addEventListener('abort', aborted.resolve, { once: true });
      void p.then(settled.resolve, settled.resolve);
    }
    return p;
  };
  const stop = new AbortController();
  const upload = assert.rejects(f.upload('cancelled.png', stop.signal), { name: 'AbortError' });
  try {
    await entered.promise;
    stop.abort();
    await Promise.all([upload, aborted.promise]);
  } finally {
    released.resolve();
  }
  assert.match((await settled.promise).message, /未上传文件/);
  assert.deepEqual(f.device.uploads, []);
  assert.deepEqual((await f.state()).uploaded, []);
  assert.equal(f.device.posts.length, 0);
});

test('scoped upload already dispatched is recorded once after caller abort and during broker shutdown', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  await f.connect();
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  f.options.onUpload = async () => { arrived.resolve(); await release.promise; };
  const stop = new AbortController();
  const inFlight = assert.rejects(f.upload('accepted.png', stop.signal), { name: 'AbortError' });
  let close;
  try {
    await arrived.promise;
    stop.abort();
    await inFlight;
    close = f.owner.close();
    const remains = await Promise.race([close.then(() => false), new Promise(r => setTimeout(r, 50, true))]);
    assert.equal(remains, true, 'writer lock is retained while the acknowledged upload can still be committed');
    assert.deepEqual((await f.state()).uploaded, []);
  } finally {
    release.resolve();
    await close;
  }
  assert.equal(f.device.uploads.length, 1);
  const { uploaded } = await f.state();
  assert.deepEqual(uploaded.map(({ relativePath, mime, baseUrl }) => [relativePath.split('/').at(-1), mime, baseUrl]),
    [['accepted.png', 'image/png', f.device.base]]);
  assert.equal(f.device.posts.length, 0);
});

test('a failed scoped upload ledger commit neither grants use in memory nor discards adjacent successful receipts', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const session = await f.connect();
  const pair = await Promise.all([f.upload('one.png'), f.upload('two.png')]);
  const verified = pair.map(v => v.relativePath).sort();
  const storedPaths = state => state.uploaded.map(v => v.relativePath).sort();
  assert.deepEqual(storedPaths(await f.state()), verified);
  await rename(f.statePath, f.statePath + '.parked');
  await mkdir(f.statePath);
  try {
    await assert.rejects(f.upload('uncommitted.png'), /设备已确认上传.*未能保存/);
    assert.deepEqual(storedPaths(session.state), verified);
  } finally {
    await rmdir(f.statePath);
    await rename(f.statePath + '.parked', f.statePath);
  }
  assert.equal(f.device.uploads.length, 3);
  assert.equal(f.device.posts.length, 0);
  assert.deepEqual(storedPaths(await f.state()), verified);
});

test('weak scoped success history never adds unowned media or seals an empty catalogue', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  await f.connect();
  const job = await f.start('late-exact-asset');
  const id = job.id, pid = job.promptId, owned = descriptor('exact-owned.png');
  f.device.finish(pid, { notify: false, outputs: { 2: { images: [descriptor('unowned.png')] } } });
  const row = f.device.history.get(pid), meta = row.prompt[3], marker = meta.agy_comfyui_job_id;
  delete meta.agy_comfyui_job_id;
  f.device.event(pid, 'execution_success');
  const wait = (await f.call('wait_job', { jobId: id, timeoutMs: 2000 })).job;
  assert.equal(wait.status, 'succeeded', 'legacy evidence still resolves job status');
  assert.deepEqual(wait.outputs, [], 'status alone cannot attribute device media');
  const read = async () => (await f.call('get_outputs', { jobId: id })).outputs.map(o => o.filename);
  assert.deepEqual(await read(), []);
  row.outputs = {};
  assert.deepEqual(await read(), []);
  meta.agy_comfyui_job_id = marker;
  row.outputs = { 2: { images: [null] } };
  assert.deepEqual(await read(), [], 'an exact but malformed output array does not finalize the catalogue');
  row.outputs = { 2: { images: [owned] } };
  assert.deepEqual(await read(), [owned.filename]);
  const reads = f.device.requests.length;
  assert.deepEqual(await read(), [owned.filename]);
  assert.equal(f.device.requests.length, reads, 'exact complete history seals the catalogue');
  assert.equal(f.device.posts.length, 1);
});

test('existing scoped WS media survives incomplete history, an empty unmarked snapshot and delayed exact evidence', async t => {
  const f = await fixture(t);
  await f.connect();
  const job = await f.start('verify-success-history');
  const pid = job.promptId, first = descriptor('observed.png'), second = descriptor('late.png');
  f.device.event(pid, 'executed', { node: '2', output: { images: [first] } });
  await until(async () => (await f.call('get_job', { jobId: job.id })).job.outputs.length === 1);
  f.device.finish(pid, { outputs: null });
  const row = f.device.history.get(pid);
  assert.equal((await f.call('wait_job', { jobId: job.id, timeoutMs: 2500 })).job.status, 'succeeded');
  const read = async () => (await f.call('get_outputs', { jobId: job.id })).outputs.map(o => o.filename);
  const prompt = row.prompt;
  delete row.prompt;
  row.outputs = { 2: { images: [descriptor('unverified.png')] } };
  assert.deepEqual(await read(), [first.filename]);
  row.prompt = prompt;
  row.outputs = { 2: { images: [first, second] } };
  assert.deepEqual(await read(), [first.filename, second.filename]);
  assert.equal(f.device.posts.length, 1);
});
