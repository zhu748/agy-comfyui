import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobEngine } from '../../../src/scoped/engine/index.ts';
import { Store } from '../../../src/scoped/engine/store.ts';
import { Runtime } from '../../../src/scoped/service/runtime.ts';
import { descriptor, graph, mock, PNG } from '../engine/mock.mjs';

const studioGraph = JSON.parse(await readFile(new URL('../../../examples/01-local-smoke.api.json', import.meta.url)));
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

test('a temporary post-acceptance write failure still returns the original job identity', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-reservation-after-post-'));
  const opts = {};
  const m = await mock(opts);
  const config = { dataDir: dir, baseUrl: m.base, projectId: 'test' };
  let engine = await JobEngine.open(config);
  t.after(async () => {
    await engine.close();
    await m.stop();
    await rm(dir, { recursive: true, force: true });
  });
  opts.onSubmit = () => {
    engine.store.save = async () => { throw Error('simulated post-acceptance disk failure'); };
  };
  const input = { workflow: graph, scope: 'agent', idempotencyKey: 'keep-this-id' };
  const job = await engine.run(input);
  assert.equal(job.status, 'queued');
  assert.match(engine.connection().lastError, /could not be saved/i);
  assert.equal((await engine.run(input)).id, job.id);
  const durable = await Store.open(dir, 'test');
  const rows = await durable.load();
  assert.deepEqual(rows.map(row => row.job.id), [job.id]);
  assert.equal(rows[0].job.status, 'submitting');

  await engine.close();
  m.finish(job.promptId, { notify: false });
  engine = await JobEngine.open(config);
  await engine.connect();
  assert.equal((await engine.wait('agent', job.id, { timeoutMs: 3000 })).status, 'succeeded');
  assert.equal((await engine.run(input)).id, job.id);
  assert.equal(m.posts.length, 1);
});

async function studio(t, opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-scoped-media-'));
  const m = await mock({ objectInfo, ...opts });
  const runtime = new Runtime(dir);
  t.after(async () => {
    await runtime.close();
    await m.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const { sessionKey } = await runtime.dispatch('open_session', {});
  const call = (method, args, signal) => runtime.dispatch(method, { sessionKey, ...args }, signal);
  await call('connect', { url: m.base });
  const { workflow } = await call('import_workflow', { name: 'Local color card', graph: studioGraph });
  const submit = (overrides = {}, signal) =>
    call('run_workflow', { workflowId: workflow.id, idempotencyKey: 'first', overrides }, signal);
  return { m, dir, sessionKey, runtime, call, submit };
}

test('effective parameters are present in the durable reservation at the moment ComfyUI accepts', async (t) => {
  let beforeAck;
  let f;
  f = await studio(t, { onSubmit: async () => {
    const store = await Store.open(join(f.dir, 'studios', f.sessionKey, 'engine'), f.sessionKey);
    [beforeAck] = await store.load();
  } });
  const { job } = await f.submit({ '1.width': 160 });
  assert.equal(beforeAck?.job.id, job.id);
  assert.deepEqual(beforeAck.job.params, { '1.width': 160 });
  assert.equal(beforeAck.effectiveParams['1.height'], 96);
  assert.equal(job.params['1.height'], 96);
  assert.equal(beforeAck.effectiveParams['1.width'], 160);
  assert.equal((await f.submit({ '1.width': 160 })).job.id, job.id);
  await assert.rejects(f.submit({ '1.width': 192 }), /幂等/);
  assert.equal(f.m.posts.length, 1);
});

test('aborting a scoped run during live node preflight makes no reservation or POST', { timeout: 5000 }, async (t) => {
  const f = await studio(t);
  const { engine } = await f.runtime.open(f.sessionKey);
  const listNodes = engine.listNodes.bind(engine);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  engine.listNodes = async (name, signal) => {
    if (name === 'EmptyImage') {
      entered.resolve();
      await release.promise;
    }
    return listNodes(name, signal);
  };
  const abort = new AbortController();
  const pending = f.submit({}, abort.signal);
  await entered.promise;
  abort.abort();
  release.resolve();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal((await f.call('find_submission', { idempotencyKey: 'first' })).found, false);
  assert.equal(f.m.posts.length, 0);
  assert.equal((await f.submit()).job.status, 'queued');
  assert.equal(f.m.posts.length, 1);
});

test('aborting after reservation but before dispatch leaves a replayable non-submitted job', async (t) => {
  const f = await studio(t);
  const { engine } = await f.runtime.open(f.sessionKey);
  const initial = engine.store.initial.bind(engine.store);
  const abort = new AbortController();
  engine.store.initial = async (row) => {
    await initial(row);
    abort.abort();
  };
  const { job } = await f.submit({}, abort.signal);
  assert.equal(job.status, 'failed');
  assert.match(job.error, /no workflow was submitted/i);
  assert.equal((await f.submit()).job.id, job.id);
  assert.equal(f.m.posts.length, 0);
});

test('aborting the caller after ComfyUI accepts keeps the generation and its identity', async (t) => {
  const abort = new AbortController();
  const f = await studio(t, { onSubmit: () => abort.abort() });
  const { job } = await f.submit({}, abort.signal);
  assert.equal(job.status, 'queued');
  f.m.finish(job.promptId);
  assert.equal((await f.call('wait_job', { jobId: job.id, timeoutMs: 3000 })).job.status, 'succeeded');
  assert.equal((await f.submit()).job.id, job.id);
  assert.equal(f.m.posts.length, 1);
  assert.deepEqual(f.m.cancelRoutes, []);
});

test('scoped media only falls back to a whole-file read when HTTP 200 indicates ranges were ignored', async (t) => {
  let mode = '404';
  const requests = [];
  const f = await studio(t, { onView(req, res) {
    requests.push(req.headers.range ?? 'full');
    if (mode === 'ignore') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG.length });
      res.end(PNG);
    } else if (mode === 'malformed') {
      res.writeHead(206, { 'content-type': 'image/png' });
      res.end(PNG.subarray(0, 8));
    } else {
      res.writeHead(Number(mode));
      res.end();
    }
    return true;
  } });
  const { job } = await f.submit();
  f.m.finish(job.promptId);
  const { job: completed } = await f.call('wait_job', { jobId: job.id, timeoutMs: 3000 });
  const args = { jobId: completed.id, outputId: completed.outputs[0].id, limit: 8 };
  for (const [status, expected] of [
    ['404', /HTTP 404/], ['500', /HTTP 500/], ['416', /outside the output file/],
    ['malformed', /safe byte range/],
  ]) {
    mode = status;
    requests.length = 0;
    await assert.rejects(f.call('get_media', args), expected);
    assert.deepEqual(requests, ['bytes=0-7']);
  }
  mode = 'ignore';
  requests.length = 0;
  const first = await f.call('get_media', args);
  assert.deepEqual(Buffer.from(first.data, 'base64'), PNG.subarray(0, 8));
  const next = await f.call('get_media', { ...args, offset: first.nextOffset });
  assert.deepEqual(Buffer.from(next.data, 'base64'), PNG.subarray(8, 16));
  assert.deepEqual(requests, ['bytes=0-7', 'full']);
});

test('a read-only completion receipt keeps the status when requested images are missing', async (t) => {
  let allMissing = false;
  const requests = [];
  const f = await studio(t, { onView(_req, res, url) {
    const name = url.searchParams.get('filename');
    requests.push(name);
    if (allMissing || name === 'removed.png') {
      res.writeHead(404);
      res.end();
      return true;
    }
    return false;
  } });
  const { job } = await f.submit();
  f.m.finish(job.promptId, { outputs: { 2: { images: [
    descriptor('removed.png'), descriptor('available.png'),
  ] } } });
  await f.call('wait_job', { jobId: job.id, timeoutMs: 3000 });
  const { receipt } = await f.call('create_receipt', { jobId: job.id });
  const visible = await f.call('read_completion', { receipt, includeImage: true });
  assert.equal(visible.job.status, 'succeeded');
  assert.equal(visible.job.outputs.length, 2);
  assert.deepEqual(Buffer.from(visible._image.data, 'base64'), PNG);
  assert.deepEqual(requests, ['removed.png', 'available.png']);

  allMissing = true;
  const archived = await f.call('read_completion', { receipt, includeImage: true });
  assert.equal(archived.job.status, 'succeeded');
  assert.equal(archived.job.outputs.length, 2);
  assert.equal(archived._image, undefined);
  assert.equal(archived.inlineImageUnavailable, true);
});

test('an inline receipt does not fall back to the large interactive media budget', async (t) => {
  const requests = [];
  const payload = Buffer.alloc(321 * 1024);
  const f = await studio(t, { onView(req, res, url) {
    const name = url.searchParams.get('filename');
    requests.push([name, Boolean(req.headers.range)]);
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': payload.length });
    res.end(payload);
    return true;
  } });
  const { job } = await f.submit();
  const names = ['big-1.png', 'big-2.png', 'big-3.png', 'unprobed.png'];
  f.m.finish(job.promptId, { outputs: { 2: { images: names.map(descriptor) } } });
  await f.call('wait_job', { jobId: job.id, timeoutMs: 3000 });
  const { receipt } = await f.call('create_receipt', { jobId: job.id });
  const result = await f.call('read_completion', { receipt, includeImage: true });
  assert.equal(result.inlineImageUnavailable, true);
  assert.equal(result.job.outputs.length, 4);
  assert.deepEqual(requests, names.slice(0, 3).flatMap(name => [[name, true], [name, false]]));
});
