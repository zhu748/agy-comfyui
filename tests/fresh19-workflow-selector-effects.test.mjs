import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { applyWorkflowParams, extractWorkflowParams } from '../src/workflows/params.ts';
import { mock } from './scoped/engine/mock.mjs';

const dynamic = (...options) => ['COMFY_DYNAMICCOMBO_V3', {
  options: options.map(([key, required]) => ({ key, inputs: { required } })),
}];
const graph = {
  1: { class_type: 'EmptyAudio', inputs: { duration: 0.2, sample_rate: 16000, channels: 1 } },
  2: { class_type: 'SaveAudioAdvanced', inputs: {
    audio: ['1', 0], filename_prefix: 'fresh19-switch', format: 'mp3', 'format.quality': '320k',
  } },
};
const catalog = {
  EmptyAudio: { input: { required: { duration: ['FLOAT'], sample_rate: ['INT'], channels: ['INT'] } }, output: ['AUDIO'], output_node: false },
  SaveAudioAdvanced: { input: { required: {
    audio: ['AUDIO'], filename_prefix: ['STRING'], format: dynamic(['mp3', { quality: [['V0', '320k']] }], ['flac', {}]),
  } }, output: ['AUDIO'], output_node: true },
};
const switchFormat = { audio_format: 'flac' };

test('only previously live-declared unedited scalars are retired on a proven branch switch', () => {
  const original = structuredClone(graph);
  const specs = extractWorkflowParams(graph, catalog).params;
  const change = (params, options) => applyWorkflowParams(graph, specs, params, options);
  const switched = change({}, { promptRoleCatalog: catalog, additionalOverrideLayers: [switchFormat] });
  assert.equal(switched.prompt[2].inputs.format, 'flac');
  assert.equal(Object.hasOwn(switched.prompt[2].inputs, 'format.quality'), false);
  assert.equal(Object.hasOwn(switched.resolvedParams, 'audio_quality'), false);
  assert.equal(change(switchFormat).prompt[2].inputs['format.quality'], '320k', 'offline cannot prove removal');
  assert.equal(change({ audio_format: 'unknown' }, { promptRoleCatalog: catalog }).prompt[2].inputs['format.quality'], '320k');
  assert.equal(change(switchFormat, { promptRoleCatalog: catalog, additionalOverrideLayers: [{ audio_format: 'mp3' }] }).prompt[2].inputs['format.quality'], '320k');
  assert.equal(change(switchFormat, { promptRoleCatalog: catalog, additionalOverrideLayers: [{ audio_quality: 'V0' }] }).prompt[2].inputs['format.quality'], 'V0');
  assert.deepEqual(graph, original);

  for (const value of [['3', 0], 'raw also remains']) {
    const altered = structuredClone(graph);
    const field = typeof value === 'string' ? 'format.unrecognized' : 'format.quality';
    altered[2].inputs[field] = value;
    const switched = applyWorkflowParams(altered, specs, switchFormat, { promptRoleCatalog: catalog });
    assert.deepEqual(switched.prompt[2].inputs[field], value);
  }
  const incomplete = structuredClone(catalog);
  incomplete.SaveAudioAdvanced.input.required.format[1].options[1].inputs.required = [];
  assert.equal(change(switchFormat, { promptRoleCatalog: incomplete }).prompt[2].inputs['format.quality'], '320k');
});

test('nested selectors safely retire only the formerly active fields and keep exact static dotted inputs', () => {
  const wf = structuredClone(graph), defs = structuredClone(catalog);
  defs.SaveAudioAdvanced.input.required.format = dynamic(
    ['mp3', { codec: dynamic(['coarse', { quality: [['320k']] }], ['lossless', {}]) }],
    ['flac', {}],
  );
  defs.SaveAudioAdvanced.input.required['format.pin'] = ['STRING'];
  wf[2].inputs = { format: 'mp3', 'format.codec': 'coarse', 'format.codec.quality': '320k', 'format.pin': 'fixed' };
  const checks = [
    [{ '2.format.codec': 'lossless' }, { format: 'mp3', 'format.codec': 'lossless', 'format.pin': 'fixed' }],
    [{ '2.format': 'flac' }, { format: 'flac', 'format.pin': 'fixed' }],
    [{ '2.format.codec': 'invalid' }, { format: 'mp3', 'format.codec': 'invalid', 'format.codec.quality': '320k', 'format.pin': 'fixed' }],
  ];
  for (const [edit, result] of checks) {
    const changed = applyWorkflowParams(wf, [], edit, { promptRoleCatalog: defs });
    assert.deepEqual(changed.prompt[2].inputs, result);
  }
});

test('MCP keeps proof and wire payload aligned for one accepted and one explicitly invalid audio override', { timeout: 20000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh19-audio-'));
  const device = await mock({ objectInfo: catalog });
  const client = new Client({ name: 'fresh19-audio-control', version: '1' });
  t.after(async () => { await client.close(); await device.stop(); await rm(home, { recursive: true, force: true }); });
  const root = fileURLToPath(new URL('..', import.meta.url));
  const entry = process.env.AGY_FRESH19_WORKFLOW_MCP ?? path.join(process.env.AGY_BUNDLE_DIR || root, 'dist/mcp-server.mjs');
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, args: entry.endsWith('.ts') ? ['--import', 'tsx', entry] : [entry], stderr: 'pipe',
    env: { ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: path.join(home, 'legacy'),
      AGY_COMFYUI_DATA_DIR: path.join(home, 'native'), AGY_COMFYUI_NATIVE_HOST: '', AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_PREFLIGHT: '1' },
  }));
  const raw = (name, arguments_) => client.callTool({ name: 'comfyui_' + name, arguments: arguments_ });
  const call = async (name, args) => {
    const r = await raw(name, args);
    assert.notEqual(r.isError, true, r.content[0]?.text);
    return r.structuredContent ?? JSON.parse(r.content[0].text);
  };
  assert.equal((await call('connect', { url: device.base, autoDetect: false })).connected, true);
  const { workflow } = await call('import_workflow', { workflowJson: graph, name: 'MP3 source template', autoValidate: false });
  const expected = { workflowId: workflow.id, expectedWorkflowUpdatedAt: workflow.updatedAt, expectedComfyUrl: device.base };
  const denied = { ...switchFormat, audio_quality: 'V0' };
  const [good, bad, original] = await Promise.all([
    call('validate_workflow', { ...expected, params: switchFormat, includePlan: true }),
    call('validate_workflow', { ...expected, params: denied, includePlan: true }),
    call('validate_workflow', { ...expected, includePlan: true }),
  ]);
  assert.equal(good.valid, true, JSON.stringify(good));
  assert.deepEqual(good.executionPlan.parameterEffects, {
    changedInputCount: 2, changedNodeCount: 1, changedNodeIds: ['2'], removedInactiveInputCount: 1,
    retainedChangedInputCount: 2, excludedChangedInputCount: 0,
  });
  assert.doesNotMatch(JSON.stringify(good.executionPlan), /format\.quality|320k/);
  assert.equal(original.valid, true, JSON.stringify(original));
  assert.equal(bad.valid, false);
  assert.equal(device.wirePrompts.length, 0);
  assert.equal((await raw('run_workflow', { ...expected, params: denied, mode: 'async' })).isError, true);
  assert.equal(device.wirePrompts.length, 0);
  const { job } = await call('run_workflow', { ...expected, params: switchFormat, mode: 'async' });
  assert.equal(device.wirePrompts.length, 1);
  const { prompt } = JSON.parse(device.wirePrompts[0]);
  assert.equal(prompt[2].inputs.format, 'flac');
  assert.equal(Object.hasOwn(prompt[2].inputs, 'format.quality'), false);
  assert.equal(typeof job.id, 'string');
  const saved = await call('get_workflow', { workflowId: workflow.id, parameterView: { exactKeys: ['audio_format', 'audio_quality'] } });
  assert.deepEqual(saved.parameterPage.items.map(p => p.key).sort(), ['audio_format', 'audio_quality']);
});
