import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { executable, publishedTool } from '../integrated-map.mjs';
import { mock } from '../engine/mock.mjs';

const bundle = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../../../', import.meta.url));
const output = {
  input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
  output: [], output_node: true, python_module: 'nodes',
};
const source = {
  input: { required: {} }, output: ['IMAGE'], output_node: false, python_module: 'custom_nodes.local_fixture',
};

async function fixture(t, className, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-scoped-dispatch-trust-'));
  const runtimeHome = path.join(root, 'scoped');
  const env = {
    ...process.env,
    AGY_COMFY_HOME: runtimeHome,
    AGY_COMFYUI_PLUGIN_DATA: path.join(root, 'native'),
    HOME: root,
    USERPROFILE: root,
  };
  let onRead = () => source;
  const device = await mock({ ...options, objectInfo: {
    get [className]() { return onRead(); },
    SaveImage: output,
  } });
  const c = new Client({ name: 'fresh20-scoped-policy', version: '1' });
  t.after(async () => {
    await c.close().catch(() => {});
    await device.stop();
    await rm(root, { recursive: true, force: true });
  });
  await c.connect(new StdioClientTransport({
    command: process.execPath, args: [executable(bundle, 'server')], env, stderr: 'pipe',
  }));
  const invoke = (k, args) => c.callTool({ name: publishedTool(k), arguments: args });
  const { sessionKey } = (await invoke('open_session', {})).structuredContent;
  const raw = (k, args) => invoke(k, { sessionKey, ...args });
  const call = async (k, args) => {
    const result = await raw(k, args);
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return result.structuredContent;
  };
  const config = (mode, cls = className) => {
    const p = spawnSync(process.execPath, [executable(bundle, 'configure'), '--session', sessionKey, mode, cls], {
      env, encoding: 'utf8', timeout: 2000,
    });
    assert.equal(p.status, 0, p.stderr || String(p.error));
  };
  await call('connect', { url: device.base });
  const { workflow } = await call('import_workflow', {
    name: 'Studio policy dispatch fixture',
    graph: {
      1: { class_type: className, inputs: {} },
      2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'policy-fixture' } },
    },
  });
  const run = key => call('run_workflow', { workflowId: workflow.id, idempotencyKey: key });
  return { device, call, config, run, onRead: f => { onRead = f; } };
}

test('scoped MCP retry cannot send a custom node after the operator revokes its grant during preflight', { timeout: 10000 }, async t => {
  const f = await fixture(t, 'LocalFixturePixels');
  f.config('--trust-node');
  const first = (await f.run('initial-with-grant')).job;
  f.device.finish(first.promptId, { status: 'error' });
  assert.equal((await f.call('wait_job', { jobId: first.id, timeoutMs: 3000 })).job.status, 'failed');
  let reads = 0;
  f.onRead(() => {
    if (++reads === 2) f.config('--untrust-node'); // after runtime validation, before POST
    return source;
  });
  const retry = (await f.call('retry_job', { jobId: first.id, idempotencyKey: 'revoked-retry' })).job;
  assert.equal(reads, 2);
  assert.equal(f.device.posts.length, 1, 'only the first explicitly approved POST reached the device');
  assert.equal(retry.status, 'failed');
  assert.match(retry.error, /信任/);
  assert.equal((await f.call('find_submission', { idempotencyKey: 'revoked-retry' })).job.id, retry.id);
  f.onRead(() => source);
  f.config('--trust-node');
  const replay = (await f.call('retry_job', { jobId: first.id, idempotencyKey: 'revoked-retry' })).job;
  assert.equal(replay.id, retry.id, 're-grant does not dispatch an already reserved idempotency key');
  assert.equal(f.device.posts.length, 1);
  const authorized = (await f.call('retry_job', { jobId: first.id, idempotencyKey: 'new-approved-retry' })).job;
  assert.equal(authorized.status, 'queued');
  assert.equal(f.device.posts.length, 2);
});

test('scoped MCP run uses fresh implementation metadata before dispatching an exact class name', { timeout: 10000 }, async t => {
  const f = await fixture(t, 'EmptyImage');
  const builtIn = { ...source, python_module: 'nodes' };
  let reads = 0;
  f.onRead(() => ++reads === 1 ? builtIn : source);
  const withheld = (await f.run('same-name-new-origin')).job;
  assert.equal(f.device.posts.length, 0, 'a built-in name alone is not approval of its new custom implementation');
  assert.equal(withheld.status, 'failed');
  assert.match(withheld.error, /信任/);
  f.onRead(() => builtIn);
  assert.equal((await f.run('unchanged-built-in')).job.status, 'queued');
  assert.equal(f.device.posts.length, 1);
});


test('scoped dispatch releases the operator grant lock before the device acknowledges an admitted job', { timeout: 10000 }, async t => {
  const accepted = Promise.withResolvers(), unblock = Promise.withResolvers();
  const f = await fixture(t, 'LocalFixturePixels', {
    onSubmit: async () => {
      accepted.resolve();
      await unblock.promise;
    },
  });
  f.config('--trust-node');
  const inFlight = f.run('post-awaiting-device-ack');
  try {
    await accepted.promise;
    f.config('--untrust-node');
  } finally {
    unblock.resolve();
    await inFlight;
  }
  assert.equal((await inFlight).job.status, 'queued');
  assert.equal(f.device.posts.length, 1);
  assert.equal((await f.call('find_submission', { idempotencyKey: 'post-awaiting-device-ack' })).found, true);
});

test('scoped configure grants/revokes an exact Unicode class advertised by the device', { timeout: 10000 }, async t => {
  const f = await fixture(t, '鲜色 (CPU)');
  await assert.rejects(f.run('no-local-grant'), /不在已审核的本地节点列表/);
  assert.equal(f.device.posts.length, 0);
  f.config('--trust-node');
  assert.equal((await f.run('with-exact-grant')).job.status, 'queued');
  assert.equal(f.device.posts.length, 1);
  f.config('--untrust-node');
  await assert.rejects(f.run('revoked'), /不在已审核的本地节点列表/);
  assert.equal(f.device.posts.length, 1);
});
