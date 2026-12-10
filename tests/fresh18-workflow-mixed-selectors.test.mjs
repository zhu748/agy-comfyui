import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { convertWorkflowToApi } from '../src/workflows/convert.ts';
import { validateWorkflow as guardedValidation } from '../src/scoped/library/graph.ts';
import { mock } from './scoped/engine/mock.mjs';

const dynamic = (...options) => ['COMFY_DYNAMICCOMBO_V3', { options: options.map(([key, required]) => ({ key, inputs: { required } })) }];
const enc = dynamic(['auto', {}], ['re-encode', { crf: ['FLOAT', { min: 0, max: 51 }] }]);
const info = {
  CreateVideo: { input: { required: { images: ['IMAGE'], fps: ['FLOAT'] } }, output: ['VIDEO'], output_node: false },
  EmptyImage: { input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } }, output: ['IMAGE'], output_node: false },
  SaveVideo: {
    input: { required: { video: ['VIDEO'], filename_prefix: ['STRING'], format: dynamic(
      ['mp4', { codec: dynamic(['h264', { encoding: enc }]) }],
      ['mov', { codec: dynamic(['prores', {}]) }],
    ) } },
    output: ['VIDEO'], output_node: true,
  },
};
const envelope = (value, values) => ({ value, values });
const graph = (format = 'mp4') => ({
  1: { class_type: 'EmptyImage', inputs: { width: 16, height: 16, batch_size: 2, color: 0x284668 } },
  2: { class_type: 'CreateVideo', inputs: { images: ['1', 0], fps: 3 } },
  3: { class_type: 'SaveVideo', inputs: {
    'format.codec.encoding.crf': 19, // strongest value, deliberately before its selectors
    'format.codec': envelope('h264', { encoding: envelope('re-encode', { crf: 35 }) }),
    video: ['2', 0], filename_prefix: 'mixed-selectors', format,
  } },
});

test('mixed flat and enveloped dynamic selectors resolve ancestors before descendants without changing original values', () => {
  for (const format of ['mp4', envelope('mp4', { codec: 'unreachable-default' })]) {
    const original = graph(format), snapshot = structuredClone(original);
    const wf = convertWorkflowToApi(original, info).apiPrompt;
    assert.deepEqual(wf[3].inputs, {
      video: ['2', 0], filename_prefix: 'mixed-selectors',
      format: 'mp4', 'format.codec': 'h264', 'format.codec.encoding': 're-encode', 'format.codec.encoding.crf': 19,
    });
    assert.deepEqual(convertWorkflowToApi(wf, info).apiPrompt, wf);
    assert.equal(guardedValidation(wf, info).valid, true);
    assert.deepEqual(original, snapshot);
  }
  const literal = { ...graph()[3].inputs, format: 'mov' };
  const inactive = graph('mov');
  // A stale inactive leaf remains visible to validation, rather than being
  // quietly converted according to the previously selected parent's schema.
  inactive[3].inputs['format.codec'] = 'prores';
  inactive[3].inputs['format.codec.encoding'] = envelope('auto', {});
  const converted = convertWorkflowToApi(inactive, info).apiPrompt;
  assert.deepEqual(converted[3].inputs['format.codec.encoding'], envelope('auto', {}));
  assert.equal(guardedValidation(converted, info).valid, false);
  const canvas = { nodes: [{ id: 3, type: 'SaveVideo', widgets_values: literal }], links: [] };
  assert.throws(() => convertWorkflowToApi(canvas, info), /format\.codec: unknown or ambiguous/);
  const ambiguous = structuredClone(info);
  ambiguous.SaveVideo.input.required.format[1].options[0].inputs.required.codec[1].options.push({ key: 'h264' });
  assert.throws(() => convertWorkflowToApi(graph(), ambiguous), /format\.codec: unknown or ambiguous/);
});

test('MCP live validation and submit agree on the active mixed branch; parallel invalid branch creates no jobs', { timeout: 20000 }, async t => {
  const runtime = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh18-workflow-'));
  const device = await mock({ objectInfo: info });
  const client = new Client({ name: 'agy-fresh18-workflow-mixed', version: '1' });
  t.after(async () => { await client.close(); await device.stop(); await rm(runtime, { recursive: true, force: true }); });
  const root = fileURLToPath(new URL('..', import.meta.url));
  const entry = process.env.AGY_FRESH18_WORKFLOW_MCP ?? path.join(process.env.AGY_BUNDLE_DIR || root, 'dist/mcp-server.mjs');
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, args: entry.endsWith('.ts') ? ['--import', 'tsx', entry] : [entry], stderr: 'pipe',
    env: { ...process.env, HOME: runtime, USERPROFILE: runtime, AGY_COMFY_HOME: path.join(runtime, 'legacy'),
      AGY_COMFYUI_DATA_DIR: path.join(runtime, 'native'), AGY_COMFYUI_NATIVE_HOST: '', AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_PREFLIGHT: '1' },
  }));
  const raw = (name, args) => client.callTool({ name: 'comfyui_' + name, arguments: args });
  const read = result => result.structuredContent ?? JSON.parse(result.content[0].text);
  async function call(name, args) { const result = await raw(name, args); assert.notEqual(result.isError, true, result.content[0].text); return read(result); }
  assert.equal((await call('connect', { url: device.base, autoDetect: false })).connected, true);
  const [good, bad] = await Promise.all([
    call('validate_workflow', { workflowJson: graph(), includePlan: true }),
    call('validate_workflow', { workflowJson: graph('mov'), includePlan: true }),
  ]);
  assert.equal(good.valid, true, JSON.stringify(good));
  assert.equal(bad.valid, false);
  assert.match(JSON.stringify(bad.issues), /format\.codec: unknown or ambiguous/);
  assert.equal((await raw('run_workflow', { workflowJson: graph('mov'), mode: 'async' })).isError, true);
  assert.equal(device.wirePrompts.length, 0);
  await call('run_workflow', { workflowJson: graph(), mode: 'async' });
  assert.equal(device.wirePrompts.length, 1);
  const { prompt } = JSON.parse(device.wirePrompts[0]);
  assert.equal(prompt[3].inputs['format.codec.encoding.crf'], 19);
  assert.equal(prompt[3].inputs['format.codec.encoding'], 're-encode');
  assert.equal(prompt[3].inputs['format.codec'], 'h264');
  assert.equal(prompt[3].inputs.format, 'mp4');
});
