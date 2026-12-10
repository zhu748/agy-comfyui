import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { applyOverrides, validateWorkflow } from '../src/scoped/library/graph.ts';
import { mock } from './scoped/engine/mock.mjs';

const catalog = {
  EmptyAudio: { input: { required: { duration: ['FLOAT'], sample_rate: ['INT'], channels: ['INT'] } },
    output: ['AUDIO'], output_node: false },
  PrimitiveString: { input: { required: { value: ['STRING'] } }, output: ['STRING'], output_node: false },
  SaveAudioAdvanced: {
    input: { required: {
      audio: ['AUDIO'], filename_prefix: ['STRING'],
      format: ['COMFY_DYNAMICCOMBO_V3', { options: [
        { key: 'mp3', inputs: { required: { quality: ['STRING'] } } }, { key: 'flac' },
      ] }],
    } },
    output: ['AUDIO'], output_node: true,
  },
};
function graph(quality) {
  return {
    1: { class_type: 'EmptyAudio', inputs: { duration: 0.2, sample_rate: 16000, channels: 1 } },
    2: { class_type: 'PrimitiveString', inputs: { value: '320k' } },
    3: { class_type: 'SaveAudioAdvanced', inputs: {
      audio: ['1', 0], filename_prefix: 'fresh20/audio', format: 'mp3', 'format.quality': quality,
    } },
  };
}
const change = { '3.format': 'flac' };

test('scoped overrides retire proven former scalar widgets without silently editing workflow edges', () => {
  const linked = graph(['2', 0]);
  assert.equal(validateWorkflow(linked, catalog).valid, true);
  const prepared = applyOverrides(linked, change, catalog);
  assert.deepEqual(prepared[3].inputs['format.quality'], ['2', 0]);
  const validation = validateWorkflow(prepared, catalog);
  assert.equal(validation.valid, false);
  assert.match(validation.errors.join(' '), /format\.quality.*未声明/);
  assert.equal(linked[3].inputs.format, 'mp3');

  const scalar = graph('320k');
  const switched = applyOverrides(scalar, change, catalog);
  assert.equal(Object.hasOwn(switched[3].inputs, 'format.quality'), false);
  assert.equal(validateWorkflow(switched, catalog).valid, true);
  assert.throws(() => applyOverrides(scalar, { ...change, '3.format.quality': 'V0' }, catalog), /未声明/);
  assert.equal(scalar[3].inputs['format.quality'], '320k');
});

test('scoped stdio validate and run preserve an older workflow cable and block dispatch for an incompatible selector edit', { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh20-selector-edge-'));
  const dev = await mock({ objectInfo: catalog });
  const client = new Client({ name: 'fresh20-selector-edge', version: '1' });
  t.after(async () => { await client.close(); await dev.stop(); await rm(dir, { recursive: true, force: true }); });
  const root = path.resolve(process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('..', import.meta.url)));
  const { mcpServers } = JSON.parse(await readFile(path.join(root, 'mcp_config.json'), 'utf8'));
  const source = process.env.AGY_FRESH20_SCOPED_MCP;
  await client.connect(new StdioClientTransport({
    command: process.execPath, stderr: 'pipe',
    args: source ? ['--import', 'tsx', source] : mcpServers.comfyui.args.map(x => x.replaceAll('${PLUGIN_ROOT}', root)),
    env: { ...process.env, HOME: dir, USERPROFILE: dir, AGY_COMFYUI_NATIVE_HOST: '', AGY_COMFYUI_NO_POINTER: '1',
      AGY_COMFYUI_PREFLIGHT: '1', AGY_COMFYUI_DATA_DIR: path.join(dir, 'scoped'), AGY_COMFY_HOME: path.join(dir, 'native') },
  }));
  let sessionKey;
  const raw = (name, args = {}) => client.callTool({ name: 'comfyui_' + name, arguments: { ...args, ...(sessionKey ? { sessionKey } : {}) } });
  const call = async (name, args) => {
    const value = await raw(name, args);
    assert.notEqual(value.isError, true, name + ': ' + value.content[0]?.text);
    return value.structuredContent ?? JSON.parse(value.content[0].text);
  };
  ({ sessionKey } = await call('open_session'));
  await call('connect', { url: dev.base });
  const { workflow: linked } = await call('import_workflow', { name: 'Linked MP3 source', graph: graph(['2', 0]) });
  const { workflow: scalar } = await call('import_workflow', { name: 'Fixed MP3 source', graph: graph('320k') });

  assert.equal((await call('validate_workflow', { workflowId: linked.id })).valid, true);
  const rejected = { workflowId: linked.id, overrides: change, idempotencyKey: 'linked-branch-change' };
  const invalid = await call('validate_workflow', { workflowId: linked.id, overrides: change });
  assert.equal(invalid.valid, false);
  assert.match(invalid.errors.join(' '), /format\.quality.*未声明/);
  assert.equal((await raw('run_workflow', rejected)).isError, true);
  assert.equal((await call('find_submission', { idempotencyKey: rejected.idempotencyKey })).found, false);
  assert.equal(dev.wirePrompts.length, 0);

  const accepted = { workflowId: scalar.id, overrides: change };
  assert.equal((await call('validate_workflow', accepted)).valid, true);
  const { job } = await call('run_workflow', { ...accepted, idempotencyKey: 'fixed-branch-change', mode: 'async' });
  assert.ok(job.id);
  assert.equal(dev.wirePrompts.length, 1);
  const sent = JSON.parse(dev.wirePrompts[0]).prompt[3].inputs;
  assert.deepEqual(sent, { audio: ['1', 0], filename_prefix: 'fresh20/audio', format: 'flac' });
});
