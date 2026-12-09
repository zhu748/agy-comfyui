import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { publishedTool, executable } from '../integrated-map.mjs';
import { mock } from '../engine/mock.mjs';

const root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../../../', import.meta.url));
const graph = JSON.parse(await readFile(path.join(root, 'examples', '01-local-smoke.api.json'), 'utf8'));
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

async function workspace(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r7-legacy-metadata-'));
  const device = await mock({ objectInfo });
  const client = new Client({ name: 'r7-metadata-fixture', version: '1' });
  t.after(async () => {
    await client.close();
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [executable(root, 'server')],
    env: {
      HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
      ...Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'TMP', 'TEMP', 'TMPDIR']
        .filter(k => process.env[k]).map(k => [k, process.env[k]])),
      AGY_COMFY_HOME: path.join(home, 'legacy'), AGY_COMFYUI_PLUGIN_DATA: path.join(home, 'native'),
      AGY_COMFYUI_NATIVE_HOST: '', AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_PREFLIGHT: '1',
    },
    stderr: 'pipe',
  }));
  const raw = (key, args) => client.callTool(
    { name: publishedTool(key), arguments: args }, undefined, { timeout: 6000 },
  );
  const ok = async (key, args) => {
    const r = await raw(key, args);
    assert.notEqual(r.isError, true, key + ': ' + r.content[0]?.text);
    return r.structuredContent ?? JSON.parse(r.content[0].text);
  };
  const rejected = async (key, args, text) => {
    const r = await raw(key, args);
    assert.equal(r.isError, true, key + ' unexpectedly accepted ' + JSON.stringify(Object.keys(args)));
    assert.match(r.content[0].text, text);
    assert.equal(r.structuredContent?.parameterPage, undefined);
    assert.equal(r.structuredContent?.job, undefined);
  };

  const { sessionKey } = await ok('open_session', {});
  await ok('connect', { sessionKey, url: device.base });
  const { workflow } = await ok('import_workflow', { sessionKey, name: 'Immutable legacy template', graph });
  await ok('restore_legacy', { sessionKey, confirm: true });
  return { device, client, sessionKey, workflow, ok, rejected };
}

test('compatibility metadata does not claim to return a native parameter page', { timeout: 15000 }, async t => {
  const { client, device, sessionKey, workflow, ok, rejected } = await workspace(t);
  const props = (await client.listTools()).tools.find(row => row.name === publishedTool('get_workflow')).inputSchema.properties;
  assert.equal(props.sessionKey, undefined, 'explicit legacy bearer remains a nonadvertised wire format');
  assert.equal(props.parameterView.type, 'object', 'the advertised native schema really has this option');
  const requests = device.requests.length;
  const directArgs = { sessionKey, id: workflow.id };
  const original = (await ok('get_workflow', directArgs)).workflow;
  assert.equal(original.id, workflow.id);
  assert.match(original.sha256, /^[a-f0-9]{64}$/);
  assert.equal(original.parameters.find(p => p.key === '1.width').value, 128);
  assert.equal(original.graph, undefined);
  assert.equal(original.skill, undefined);
  assert.deepEqual((await ok('get_workflow', { ...directArgs, includeGraph: true })).workflow.graph, graph);
  for (const args of [{ workflowId: workflow.id }, { workflowId: 'legacy:' + workflow.id }, { id: workflow.id }]) {
    const row = await ok('get_workflow', args);
    assert.equal(row.guarded, true);
    assert.equal(row.params.find(p => p.key === '1.width').defaultValue, 128);
    assert.equal(row.parameterPage, undefined);
    assert.equal(row.apiPrompt, undefined);
    for (const parameterView of [{}, { search: 'width', offset: 0, limit: 1 }]) {
      await rejected('get_workflow', { ...args, parameterView }, /旧工作|旧版|legacy/i);
    }
  }
  await rejected('get_workflow', { ...directArgs, parameterView: { limit: 1 } }, /参数无效|旧工作|旧版|legacy/i);
  assert.equal(device.requests.length, requests, 'metadata reads and unsupported requests do not fetch ComfyUI catalogs');
  assert.deepEqual(device.posts, []);
});

test('native version pins cannot be silently dropped before legacy validation or submission', { timeout: 15000 }, async t => {
  const { device, sessionKey, workflow, ok, rejected } = await workspace(t);
  const expectedWorkflowUpdatedAt = new Date(workflow.createdAt).toISOString();
  const requests = device.requests.length;
  for (const workflowId of [workflow.id, 'legacy:' + workflow.id]) {
    for (const key of ['validate_workflow', 'run_workflow']) {
      await rejected(key, { workflowId, expectedWorkflowUpdatedAt }, /旧工作|旧版|legacy/i);
    }
    for (const action of ['validate', 'run']) {
      await rejected('ui_workflow_action', { action, workflowId, expectedWorkflowUpdatedAt }, /旧工作|旧版|legacy/i);
    }
  }
  const direct = { sessionKey, workflowId: workflow.id };
  for (const key of ['validate_workflow', 'run_workflow']) {
    await rejected(key, { ...direct, expectedWorkflowUpdatedAt }, /参数无效|旧工作|旧版|legacy/i);
  }
  assert.equal(device.requests.length, requests, 'legacy version pins are blocked before live node/device checks');
  assert.deepEqual(device.posts, []);
  assert.equal((await ok('validate_workflow', direct)).valid, true);
  const accepted = await ok('run_workflow', { ...direct, idempotencyKey: 'r7-ordinary-old-run' });
  assert.equal(accepted.job.workflowId, workflow.id);
  assert.equal(device.posts.length, 1, 'unchanged explicit old requests retain their original behavior');
});
