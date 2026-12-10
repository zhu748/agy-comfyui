import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PluginStore } from '../src/store/store.ts';
import { descriptor, mock, until } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';
const root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('..', import.meta.url));
const objectInfo = {
  EmptyImage: { input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } }, output: ['IMAGE'], python_module: 'nodes' },
  SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } }, output_node: true, output: [], python_module: 'nodes' },
};
const graph = {
  1: { class_type: 'EmptyImage', inputs: { width: 64, height: 64, batch_size: 2, color: 0 } },
  2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'ExactMedia' } },
};
const a = descriptor('a.png');
const b = { ...descriptor('b.png'), subfolder: 'studio/nested' };
const outputs = (images) => ({ 2: { images } });

async function fixture(t, extra = {}, unblock = () => {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-exact-media-'));
  const dir = path.join(home, 'native');
  const m = await mock({ objectInfo, ...extra });
  const client = new Client({ name: 'exact-media-regression', version: '1' });
  t.after(async () => {
    unblock();
    await client.close();
    await m.stop();
    await rm(home, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, 'dist/mcp-server.mjs')],
    stderr: 'pipe',
    env: {
      ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: path.join(home, 'legacy'),
      AGY_COMFYUI_DATA_DIR: dir, AGY_COMFYUI_NATIVE_HOST: '1',
      AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_PREFLIGHT: '1',
    },
  }));
  const call = async (name, args) => {
    const result = await client.callTool({
      name: 'comfyui_' + name, arguments: args,
      _meta: { 'antigravity.google/root_conversation_id': 'exact-media-owner' },
    });
    assert.ok(!result.isError, name + ': ' + result.content[0]?.text);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  await call('connect', { url: m.base, autoDetect: false });
  const run = () => call('run_workflow', { workflowJson: graph, mode: 'async' });
  const poll = (id, reconcile = false) => call('get_job', { jobId: id, reconcile }).then(r => r.job);
  return { m, run, poll };
}

test('MCP does not archive partial successful history when the same node emitted two images', { timeout: 10000 }, async t => {
  const { m, run, poll } = await fixture(t);
  const { job: { id: jobId } } = await run();
  const pid = m.posts[0].id;
  m.event(pid, 'execution_start');
  m.event(pid, 'executed', { node: '2', output: outputs([a, b])[2] });
  // The subsequent progress event acts as an ordered barrier for the WS output.
  m.event(pid, 'progress', { node: '2', value: 1, max: 5 });
  await until(async () => (await poll(jobId)).progress?.step === 1);

  m.finish(pid, { notify: false, outputs: outputs([a, { ...b, subfolder: 'elsewhere' }]) });
  const partial = await poll(jobId, true);
  assert.equal(partial.status, 'running');
  assert.deepEqual(partial.outputs, []);
  assert.equal(m.requests.includes('GET /view'), false,
    'another file with the same name and node does not justify archiving');

  m.finish(pid, { notify: false, outputs: outputs([a, { ...b, subfolder: 'studio\\nested' }]) });
  await until(async () => (await poll(jobId, true)).status === 'completed');
  const complete = await poll(jobId);
  assert.deepEqual(complete.outputs.map(row => row.filename), [a.filename, b.filename]);
  assert.equal(m.requests.filter(r => r === 'GET /view').length, 2);
  assert.equal(m.posts.length, 1);
});

test('MCP late failed-job history keeps exact early WS evidence despite a legacy rewritten prompt ID', { timeout: 10000 }, async t => {
  const unblock = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const { m, run, poll } = await fixture(t, {
    legacyIds: true,
    async onSubmit(state, pid, request) {
      state.event(pid, 'execution_start');
      state.event(pid, 'executed', { node: '2', output: outputs([a, b])[2] });
      state.event(pid, 'execution_error', { exception_message: 'fixture failure' });
      // Ordered WebSocket control frame: prove all three events reached the
      // socket while the POST ACK is still held, without a guessed delay.
      const peer = state.sockets.get(request.client_id);
      const barrier = once(peer, 'pong');
      peer.ping();
      await barrier;
      entered.resolve();
      await unblock.promise;
    },
  }, unblock.resolve);
  const submitting = run();
  void submitting.catch(() => {});
  await entered.promise;
  unblock.resolve();
  const { job: { id: jobId } } = await submitting;
  const pid = m.posts[0].id;
  await until(async () => (await poll(jobId)).status === 'failed');
  m.finish(pid, { notify: false, status: 'error', outputs: outputs([a]) });
  const partial = await poll(jobId, true);
  assert.equal(partial.status, 'failed');
  assert.equal(partial.pendingTerminalOutputs, true);
  assert.deepEqual(partial.outputs, []);
  m.finish(pid, { notify: false, status: 'error', outputs: outputs([a, b]) });
  const complete = await poll(jobId, true);
  assert.equal(complete.status, 'failed');
  assert.notEqual(complete.pendingTerminalOutputs, true);
  assert.deepEqual(complete.outputs.map(row => row.filename), [a.filename, b.filename]);
  assert.equal(m.requests.includes('GET /view'), false,
    'explicit recovery on a failed job restores metadata, not file bytes');
  assert.equal(m.posts.length, 1);
});

test('an in-flight archive cannot publish after WS adds a second file from its same node', { timeout: 10000 }, async t => {
  const streaming = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let views = 0;
  const { m, run, poll } = await fixture(t, { async onView() {
    if (++views === 1) {
      streaming.resolve();
      await resume.promise;
    }
  } }, resume.resolve);
  const { job: { id: jobId } } = await run();
  const pid = m.posts[0].id;
  m.event(pid, 'execution_start');
  m.event(pid, 'executed', { node: '2', output: outputs([a])[2] });
  m.event(pid, 'progress', { node: '2', value: 1, max: 5 });
  await until(async () => (await poll(jobId)).progress?.step === 1);
  m.finish(pid, { notify: false, outputs: outputs([a]) });
  const archiving = poll(jobId, true);
  void archiving.catch(() => {});
  await streaming.promise;
  m.event(pid, 'executed', { node: '2', output: outputs([a, b])[2] });
  m.event(pid, 'progress', { node: '2', value: 2, max: 5 });
  await until(async () => (await poll(jobId)).progress?.step === 2);
  resume.resolve();
  assert.equal((await archiving).status, 'running');
  assert.deepEqual((await poll(jobId)).outputs, []);
  m.finish(pid, { notify: false, outputs: outputs([a, b]) });
  await until(async () => (await poll(jobId, true)).status === 'completed');
  assert.deepEqual((await poll(jobId)).outputs.map(row => row.filename), [a.filename, b.filename]);
  assert.equal(m.posts.length, 1);
});

test('serialized media evidence from the same node survives stale peer progress and stays bounded', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agy-exact-media-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new PluginStore(dir), peer = new PluginStore(dir);
  const j = {
    id: 'job_exact_media', promptId: 'exact-prompt', clientId: 'exact-client',
    mode: 'async', comfyUrl: 'http://127.0.0.1:8188', status: 'running',
    progress: { label: 'running' }, createdAt: new Date().toISOString(), outputs: [],
  };
  store.reserveNewJob(j);
  const keys = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(64, '0'));
  const stale = structuredClone(store.getJob(j.id));
  assert.ok(store.recordActiveJobMedia(stale, '2', keys.slice(0, 1)));
  assert.ok(peer.recordActiveJobMedia(stale, '2', keys));
  assert.ok(store.saveJob({ ...stale, progress: { label: 'stale progress' } }));
  assert.deepEqual(store.getJob(j.id).observedMediaNodes, ['2']);
  assert.deepEqual(store.getJob(j.id).observedMediaKeys, keys.slice(0, 32));
  assert.equal(peer.recordActiveJobMedia(stale, '2', keys), undefined);
});
