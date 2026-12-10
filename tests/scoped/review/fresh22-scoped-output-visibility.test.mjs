import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { executable, publishedTool } from '../integrated-map.mjs';
import { descriptor, mock } from '../engine/mock.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const entry = executable(process.env.AGY_BUNDLE_DIR || root, 'server');
const graph = JSON.parse(await readFile(path.join(root, 'examples/01-local-smoke.api.json')));
const objectInfo = {
  EmptyImage: { input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
    output: ['IMAGE'], output_node: false, python_module: 'nodes' },
  SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    output: [], output_node: true, python_module: 'nodes' },
};

test('scoped MCP inline output does not return a record hidden during the optional image fetch', { timeout: 12000 }, async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'agy-scoped-inline-readback-'));
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let holdView = false;
  const device = await mock({ objectInfo, onView: async () => {
    if (holdView) { entered.resolve(); await release.promise; }
    return false;
  } });
  const clients = [];
  t.after(async () => {
    release.resolve();
    await Promise.allSettled(clients.map(c => c.close()));
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  async function client(name) {
    const c = new Client({ name, version: '1' });
    clients.push(c);
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [entry], stderr: 'pipe',
      env: { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, PATH: process.env.PATH,
        AGY_COMFY_HOME: path.join(home, 'scoped'), AGY_COMFYUI_DATA_DIR: path.join(home, 'native'),
        AGY_COMFYUI_PREFLIGHT: '1', AGY_COMFYUI_NO_POINTER: '1' } }));
    return async (key, args = {}) => {
      const r = await c.callTool({ name: publishedTool(key), arguments: args });
      assert.notEqual(r.isError, true, r.content[0]?.text);
      return r;
    };
  }
  const writer = await client('scoped-output-writer'), reader = await client('scoped-output-reader');
  const { sessionKey } = (await writer('open_session')).structuredContent;
  const call = (name, args = {}) => writer(name, { sessionKey, ...args });
  await call('connect', { url: device.base });
  const { workflow } = (await call('import_workflow', { name: 'Inline visibility', graph })).structuredContent;
  const { job } = (await call('run_workflow', { workflowId: workflow.id, idempotencyKey: 'scoped-inline-visibility' })).structuredContent;
  device.finish(job.promptId, { outputs: { 2: { images: [descriptor('hidden.png')], audio: [descriptor('retained.wav')] } } });
  const ids = { sessionKey, jobId: job.id };
  const waited = (await call('wait_job', { jobId: job.id, timeoutMs: 3000 })).structuredContent.job;
  assert.equal(waited.status, 'succeeded');
  assert.deepEqual(waited.outputs.map(o => o.filename), ['hidden.png', 'retained.wav']);
  const intact = await reader('get_outputs', { ...ids, includeImage: true });
  assert.deepEqual(intact.structuredContent.outputs.map(o => o.filename), ['hidden.png', 'retained.wav']);
  assert.equal(intact.content.filter(c => c.type === 'image').length, 1);
  assert.equal(intact.structuredContent.inlineImageUnavailable, undefined);
  holdView = true;
  const pending = reader('get_outputs', { ...ids, includeImage: true });
  try {
    await entered.promise;
    const outputId = waited.outputs.find(o => o.kind === 'image').id;
    const { forgotten, upstreamFileDeleted } = (await call('forget_asset', { jobId: job.id, outputId, confirm: true })).structuredContent;
    assert.equal(forgotten, true);
    assert.equal(upstreamFileDeleted, false);
  } finally {
    release.resolve();
  }
  const answer = await pending;
  assert.deepEqual(answer.structuredContent.outputs.map(o => o.filename), ['retained.wav']);
  assert.equal(answer.structuredContent.inlineImageUnavailable, undefined);
  assert.equal(answer.content.some(c => c.type === 'image'), false);
  assert.equal(answer.content[0].text.includes('hidden.png'), false);
  assert.equal(device.requests.filter(r => r === 'GET /view').length, 2);
  assert.equal(device.posts.length, 1);
});
