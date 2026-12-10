import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { convertWorkflowToApi } from '../src/workflows/convert.ts';
import { promptRoleEvidence } from '../src/workflows/conditioning.ts';
import { applyWorkflowParams, extractWorkflowParams } from '../src/workflows/params.ts';
import { mock } from './scoped/engine/mock.mjs';

const graphNode = (class_type, inputs) => ({ class_type, inputs });

function rerouteCanvas() {
  const length = 4930;
  const nodes = [{ id: 1, type: 'EmptyImage', widgets_values: { width: 64, height: 64, batch_size: 1, color: 0 } }];
  const links = [];
  for (let id = 2; id <= length; id++) {
    nodes.push({ id, type: 'Reroute', inputs: [{ name: 'in', link: id - 1 }] });
    links.push([id - 1, id - 1, 0, id, 0, 'IMAGE']);
  }
  for (let id = length + 1; id <= length + 60; id++) {
    nodes.push({ id, type: 'SaveImage', inputs: [{ name: 'images', link: id - 1 }], widgets_values: { filename_prefix: 'route' } });
    links.push([id - 1, length, 0, id, 0, 'IMAGE']);
  }
  return { nodes, links };
}

test('virtual resolution handles the accepted canvas depth and shares a long path across output consumers', () => {
  const canvas = rerouteCanvas();
  const { apiPrompt } = convertWorkflowToApi(canvas);
  assert.equal(Object.keys(apiPrompt).length, 61);
  for (const [id, node] of Object.entries(apiPrompt)) {
    if (id !== '1') assert.deepEqual(node.inputs.images, ['1', 0]);
  }
  // Satisfy each input pointer, but loop the physical cables back around.
  canvas.links[0][1] = 4930;
  assert.throws(() => convertWorkflowToApi(canvas), /contains a virtual cycle/);
});

test('a downstream demand can expose a virtual cycle hidden by an intermediate wildcard', () => {
  const canvas = {
    nodes: [
      { id: 1, type: 'PrimitiveNode', widgets_values: [42] },
      { id: 2, type: 'Bypassed', mode: 4,
        inputs: [{ name: 'first', type: 'INT', link: 1 }, { name: 'second', type: 'FLOAT', link: 3 }],
        outputs: [{ name: 'output', type: '*', links: [2, 4, 5] }] },
      { id: 3, type: 'Reroute', inputs: [{ name: 'in', type: '*', link: 2 }] },
      { id: 4, type: 'PrimitiveFloat', inputs: [{ name: 'value', type: 'FLOAT', link: 4 }] },
      { id: 5, type: 'PrimitiveInt', inputs: [{ name: 'value', type: 'INT', link: 5 }] },
    ],
    links: [[1, 1, 0, 2, 0, 'INT'], [2, 2, 0, 3, 0, '*'], [3, 3, 0, 2, 1, 'FLOAT'],
      [4, 2, 0, 4, 0, 'FLOAT'], [5, 2, 0, 5, 0, 'INT']],
  };
  // The INT consumer selects the independent first input. The FLOAT
  // consumer selects the return cable and still requires FLOAT through the
  // reroute. Resolving the INT route cannot mask the FLOAT cycle.
  assert.throws(() => convertWorkflowToApi(canvas), /contains a virtual cycle/);
  canvas.nodes.splice(3, 1);
  canvas.nodes[1].outputs[0].links = [2, 5];
  canvas.links.splice(3, 1);
  assert.equal(convertWorkflowToApi(canvas).apiPrompt['5'].inputs.value, 42);
});

const zeroedGraph = {
  1: graphNode('CLIPTextEncode', { text: 'zeroed text' }),
  2: graphNode('ConditioningZeroOut', { conditioning: ['1', 0] }),
  3: graphNode('KSampler', { positive: ['2', 0] }),
  4: graphNode('VAEDecode', { samples: ['3', 0] }),
  5: graphNode('SaveImage', { images: ['4', 0], filename_prefix: 'test' }),
};

test('zeroed conditioning cannot gain a friendly prompt alias through saved title or parameter fallback', () => {
  const { params } = extractWorkflowParams(zeroedGraph);
  const row = params.find(p => p.nodeId === '1' && p.inputName === 'text');
  assert.ok(row);
  assert.notEqual(row.key, 'positive_prompt');
  const old = [{ ...row, key: 'positive_prompt' }];
  for (const inputs of [params, old]) {
    for (const key of ['positive_prompt', 'prompt'])
      assert.throws(() => applyWorkflowParams(zeroedGraph, inputs, { [key]: 'changed' }), /确切的节点 ID\.输入名|未知工作流参数/);
    assert.equal(applyWorkflowParams(zeroedGraph, inputs, { '1.text': 'exact' }).prompt['1'].inputs.text, 'exact');
  }

  const { roles, suppressed } = promptRoleEvidence(zeroedGraph);
  assert.equal(roles.has('1'), false);
  assert.equal(suppressed.has('1'), true);
  const primitive = { ...zeroedGraph, 1: graphNode('CLIPTextEncode', { text: ['6', 0] }), 6: graphNode('PrimitiveString', { value: 'arg' }) };
  assert.deepEqual([...promptRoleEvidence(primitive).suppressed].sort(), ['1', '6']);
  const direct = { ...zeroedGraph, 3: graphNode('KSampler', { positive: ['1', 0], negative: ['2', 0] }) };
  const active = extractWorkflowParams(direct).params;
  assert.equal(active.find(p => p.key === 'positive_prompt').nodeId, '1');
  assert.equal(applyWorkflowParams(direct, active, { positive_prompt: 'active' }).prompt['1'].inputs.text, 'active');
});

test('native MCP loads a long canvas, rejects zeroed aliases before dispatch, and accepts the exact preview', { timeout: 15000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r29-virtual-'));
  const root = fileURLToPath(new URL('../', import.meta.url));
  const client = new Client({ name: 'round29-virtual-routing', version: '1' });
  const def = (required, output, output_node = false) => ({ input: { required }, output, output_node, python_module: 'nodes' });
  const device = await mock({ objectInfo: {
    CLIPTextEncode: def({ text: ['STRING'] }, ['CONDITIONING']),
    ConditioningZeroOut: def({ conditioning: ['CONDITIONING'] }, ['CONDITIONING']),
    KSampler: def({ positive: ['CONDITIONING'] }, ['LATENT']),
    VAEDecode: def({ samples: ['LATENT'] }, ['IMAGE']),
    SaveImage: def({ images: ['IMAGE'], filename_prefix: ['STRING'] }, [], true),
  } });
  t.after(async () => { await client.close(); await device.stop(); await rm(home, { recursive: true, force: true }); });
  const args = process.env.AGY_WORKFLOW_SOURCE_TEST === '1' ? ['--import', 'tsx', 'src/mcp/server.ts']
    : [path.join(process.env.AGY_BUNDLE_DIR || root, 'dist/mcp-server.mjs')];
  await client.connect(new StdioClientTransport({ command: process.execPath, cwd: root, args, stderr: 'pipe', env: {
    ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: path.join(home, 'legacy'),
    AGY_COMFYUI_DATA_DIR: path.join(home, 'native'), AGY_COMFYUI_NATIVE_HOST: '',
    AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_PREFLIGHT: '1',
  } }));
  const call = async (name, args) => {
    const r = await client.callTool({ name: 'comfyui_' + name, arguments: args });
    return { isError: r.isError, result: r.structuredContent ?? JSON.parse(r.content[0].text) };
  };
  const { result: imported } = await call('import_workflow', { name: 'Zeroed conditioning r29', workflowJson: zeroedGraph, autoValidate: false });
  const workflowId = imported.workflow.id;
  const { result: preview } = await call('validate_workflow', { workflowId, checkRemoteServer: false, params: { prompt: 'x' } });
  assert.equal(preview.staticValid, false);
  assert.equal(preview.issues[0].code, 'INVALID_OVERRIDE');
  const { result: exact } = await call('validate_workflow', { workflowId, checkRemoteServer: false, includePlan: true, params: { '1.text': 'x' } });
  assert.deepEqual(exact.executionPlan.parameterEffects.changedNodeIds, ['1']);
  assert.equal((await call('connect', { url: device.base, autoDetect: false })).result.connected, true);
  const { isError, result } = await call('run_workflow', { workflowId, mode: 'async', expectedComfyUrl: device.base, params: { positive_prompt: 'x' } });
  assert.equal(isError, true);
  assert.equal(result.code, 'INVALID_OVERRIDE');
  assert.equal(result.submitted, false);
  assert.deepEqual(device.posts, []);
  assert.deepEqual(device.uploads, []);
  const canvas = await call('validate_workflow', { workflowJson: rerouteCanvas(), checkRemoteServer: false });
  assert.equal(canvas.result.staticValid, true, JSON.stringify(canvas));
});
