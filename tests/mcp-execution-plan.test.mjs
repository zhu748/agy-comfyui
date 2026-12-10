import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock } from './scoped/engine/mock.mjs';

const root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('..', import.meta.url));
const definitions = {
  EmptyImage: { input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } }, output: ['IMAGE'], python_module: 'nodes' },
  SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } }, output_node: true, output: [], python_module: 'nodes' },
};
const graph = {
  1: { class_type: 'EmptyImage', inputs: { width: 128, height: 96, batch_size: 1, color: 0 } },
  2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'from-first' } },
  3: { class_type: 'EmptyImage', inputs: { width: 160, height: 120, batch_size: 1, color: 0 } },
  4: { class_type: 'SaveImage', inputs: { images: ['3', 0], filename_prefix: 'from-second' } },
};

async function fixture(t, objectInfo = structuredClone(definitions)) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-mcp-plan-'));
  const m = await mock({ objectInfo });
  const client = new Client({ name: 'mcp-plan-test', version: '1' });
  t.after(async () => { await client.close(); await m.stop(); await rm(home, { recursive: true, force: true }); });
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [path.join(root, 'dist/mcp-server.mjs')], stderr: 'pipe', env: {
      ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: path.join(home, 'legacy'),
      AGY_COMFYUI_DATA_DIR: path.join(home, 'native'), AGY_COMFYUI_NATIVE_HOST: '',
      AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_PREFLIGHT: '1',
    } }));
  const raw = (k, args) => client.callTool({ name: 'comfyui_' + k, arguments: args }, undefined, { timeout: 10000 });
  const call = async (k, args) => {
    const result = await raw(k, args);
    assert.ok(!result.isError, k + ': ' + result.content[0]?.text);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  await call('connect', { url: m.base, autoDetect: false });
  return { client, m, raw, call, objectInfo };
}

test('MCP execution plan reports selected branch and redacted scalar effects matching the subsequent prompt', { timeout: 15000 }, async t => {
  const { client, m, call } = await fixture(t);
  const tool = (await client.listTools()).tools.find(row => row.name === 'comfyui_validate_workflow');
  assert.equal(tool.inputSchema.properties.includePlan.type, 'boolean');
  const { workflow } = await call('import_workflow', { name: 'two independent outputs', autoValidate: false, workflowJson: graph });
  const privateValue = 'PRIVATE-TEST-STRING-MARKER';
  const request = { workflowId: workflow.id, outputNodes: ['2'], params: { '1.width': 320, '3.width': 640, '2.filename_prefix': privateValue } };
  assert.equal((await call('validate_workflow', request)).executionPlan, undefined);
  const planned = await call('validate_workflow', { ...request, includePlan: true });
  assert.equal(planned.valid, true);
  assert.equal(planned.staticValidationScope, 'selected_graph');
  assert.equal(planned.outputSelectionValidated, true);
  const {planRevision, ...plan} = planned.executionPlan;
  assert.match(planRevision, /^[a-f0-9]{64}$/);
  assert.deepEqual(plan, {
    validationOnly: true, revalidationRequired: true, comfyUrl: m.base, workflowUpdatedAt: workflow.updatedAt, catalogState: 'available',
    outputSelection: { mode: 'explicit', status: 'verified', outputCount: 1, outputIds: ['2'] },
    nodeCountBeforeSelection: 4, nodeCountAfterSelection: 2,
    parameterEffects: { changedInputCount: 3, changedNodeCount: 3, changedNodeIds: ['1', '2', '3'], retainedChangedInputCount: 2, excludedChangedInputCount: 1 },
  });
  assert.ok(!JSON.stringify(planned).includes(privateValue));
  assert.ok(!JSON.stringify(planned.executionPlan).includes('filename_prefix'));
  assert.equal(m.posts.length, 0);
  assert.equal(m.uploads.length, 0);
  assert.equal((await call('list_jobs', {})).total, 0);
  await call('run_workflow', { ...request, expectedComfyUrl: planned.executionPlan.comfyUrl,
    expectedWorkflowUpdatedAt: planned.executionPlan.workflowUpdatedAt, expectedPlanRevision: planRevision,
    mode: 'async', idempotencyKey: 'verified-plan-to-real-prompt' });
  assert.equal(m.posts.length, 1);
  const posted = m.posts[0];
  assert.deepEqual(Object.keys(posted.prompt), ['1', '2']);
  assert.equal(posted.prompt[1].inputs.width, 320);
  assert.equal(posted.prompt[2].inputs.filename_prefix, privateValue);
  assert.deepEqual(posted.partial_execution_targets, planned.executionPlan.outputSelection.outputIds);
});

test('MCP static validation does not claim an output branch; live selection fails closed', { timeout: 15000 }, async t => {
  const { m, call, objectInfo } = await fixture(t);
  const before = m.requests.filter(r => r === 'GET /object_info').length;
  const request = { workflowJson: graph, includePlan: true, outputNodes: ['2'], params: { '3.width': 640 } };
  const offline = await call('validate_workflow', { ...request, checkRemoteServer: false });
  assert.equal(offline.executionPlan.planRevision, undefined);
  assert.equal(offline.valid, false);
  assert.equal(offline.staticValid, true);
  assert.equal(offline.staticValidationScope, 'full_graph_only');
  assert.equal(offline.outputSelectionValidated, false);
  assert.equal(offline.executionPlan.catalogState, 'not_requested');
  assert.equal(offline.executionPlan.comfyUrl, undefined);
  assert.deepEqual(offline.executionPlan.outputSelection, { mode: 'explicit', status: 'unverified' });
  assert.equal(offline.executionPlan.nodeCountAfterSelection, undefined);
  assert.equal(offline.executionPlan.parameterEffects.retainedChangedInputCount, undefined);
  assert.equal(m.requests.filter(r => r === 'GET /object_info').length, before);

  const invalid = await call('validate_workflow', { ...request, outputNodes: ['1'] });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.outputSelectionValidated, false);
  assert.deepEqual(invalid.executionPlan.outputSelection, { mode: 'explicit', status: 'invalid' });
  const all = await call('validate_workflow', { workflowJson: graph, includePlan: true });
  assert.deepEqual(all.executionPlan.outputSelection, { mode: 'all', status: 'verified', outputCount: 2, outputIds: ['2', '4'] });

  const large = { 1: graph[1] };
  for (let i = 2; i <= 31; i++) large[i] = graph[2];
  const bounded = (await call('validate_workflow', { workflowJson: large, includePlan: true })).executionPlan.outputSelection;
  assert.equal(bounded.outputCount, 30);
  assert.equal(bounded.outputIds.length, 24);
  assert.equal(bounded.outputIdsTruncated, true);

  for (const type of Object.keys(objectInfo)) delete objectInfo[type];
  const unavailable = await call('validate_workflow', request);
  assert.equal(unavailable.valid, false);
  assert.equal(unavailable.staticValidationScope, 'full_graph_only');
  assert.equal(unavailable.executionPlan.catalogState, 'unavailable');
  assert.equal(unavailable.executionPlan.outputSelection.status, 'unverified');
  assert.ok(unavailable.issues.some(i => i.code === 'OUTPUT_SELECTION_UNVERIFIED'));
  assert.equal(m.posts.length, 0);
  assert.equal(m.uploads.length, 0);
});

test('reviewed execution refuses changed inputs, scheduling, device and used declarations before allocating a job', { timeout: 15000 }, async t => {
  const { m, raw, call, objectInfo } = await fixture(t);
  const other = await mock({ objectInfo });
  t.after(() => other.stop());
  const args = { workflowJson: graph, outputNodes: ['2'], params: { width: 42, height: 25 }, front: true };
  const plan = (await call('validate_workflow', { ...args, includePlan: true })).executionPlan;
  assert.deepEqual(plan.dispatch, { front: true, managedBatch: false, startPaused: false });
  const reviewed = { ...args, mode: 'async', expectedPlanRevision: plan.planRevision, idempotencyKey: 'exact-intent' };
  const verifyChanged = async (input, tool = 'run_workflow') => {
    const result = await raw(tool, input);
    assert.equal(result.isError, true);
    const refusal = result.structuredContent ?? JSON.parse(result.content[0].text);
    assert.equal(refusal.code, 'WORKFLOW_PLAN_CHANGED');
    assert.equal(refusal.submitted, false);
    assert.equal((await call('find_submission', { idempotencyKey: input.idempotencyKey })).found, false);
  };
  await verifyChanged({ ...reviewed, params: { ...args.params, width: 43 } });
  await verifyChanged({ ...reviewed, front: false });
  await verifyChanged({ ...reviewed, managedBatch: true, startPaused: true });
  await verifyChanged({ ...reviewed, outputNodes: ['4'], params: { '1.width': 42, '1.height': 25 } });
  objectInfo.EmptyImage.input.required.width = ['INT', { min: 24 }];
  await verifyChanged(reviewed);
  objectInfo.EmptyImage.input.required.width = ['INT'];
  await call('connect', { url: other.base, autoDetect: false });
  await verifyChanged(reviewed);
  await call('connect', { url: m.base, autoDetect: false });
  await verifyChanged(reviewed);
  assert.equal(m.posts.length + other.posts.length, 0);

  const refreshed = (await call('validate_workflow', { ...args, includePlan: true })).executionPlan.planRevision;
  objectInfo.UnusedNode = { input: { required: {} }, output: [] };
  const accepted = await call('run_workflow', { ...reviewed, params: { height: 25, width: 42 }, expectedPlanRevision: refreshed });
  assert.equal(accepted.submitted, true);
  assert.equal(m.posts.length, 1);
  assert.equal(m.posts[0].front, true);
  assert.deepEqual(m.posts[0].prompt[1].inputs, { width: 42, height: 25, batch_size: 1, color: 0 });

  const replay = await call('run_workflow', reviewed);
  assert.equal(replay.replayed, true, 'a changed proof must not block finding the same durable intent');
  assert.equal(replay.job.id, accepted.job.id);
  assert.equal(m.posts.length, 1);
});

test('Studio forwards a reviewed staging plan and does not use a proof for a different scheduling choice', { timeout: 15000 }, async t => {
  const { m, raw, call } = await fixture(t);
  const { workflow } = await call('import_workflow', { workflowJson: graph, name: 'Reviewed staging' });
  const request = { workflowId: workflow.id, batchCount: 2, managedBatch: true, startPaused: true };
  const { validation } = await call('ui_workflow_action', { action: 'validate', ...request, includePlan: true });
  const args = { ...request, action: 'run', expectedPlanRevision: validation.executionPlan.planRevision, idempotencyKey: 'staged-exactly' };
  const refused = await raw('ui_workflow_action', { ...args, startPaused: false });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /WORKFLOW_PLAN_CHANGED/);
  assert.equal((await call('find_submission', { idempotencyKey: args.idempotencyKey })).found, false);
  const staged = await call('ui_workflow_action', args);
  assert.equal(staged.staged, true);
  assert.equal(staged.batch.paused, true);
  assert.deepEqual(staged.batch.entries.map(entry => entry.status), ['staged', 'staged']);
  assert.equal(m.posts.length, 0);
});

test('MCP explicitly rejects execution plans for restored or directly keyed old workflows', { timeout: 15000 }, async t => {
  const { m, call, raw } = await fixture(t);
  const { sessionKey } = await call('open_session', {});
  await call('connect', { sessionKey, url: m.base });
  const { workflow } = await call('import_workflow', { sessionKey, name: 'old color graph', graph });
  await call('restore_legacy', { sessionKey, confirm: true });
  for (const args of [{ workflowId: workflow.id }, { sessionKey, workflowId: workflow.id }]) {
    const result = await raw('validate_workflow', { ...args, includePlan: true });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /旧工作区不提供执行计划/);
    assert.equal((await call('validate_workflow', { ...args, includePlan: false })).valid, true);
  }
  assert.equal(m.posts.length, 0);
});

test('native preflight and run reject competing aliases but preserve explicit row precedence', { timeout: 15000 }, async t => {
  const { m, raw, call } = await fixture(t);
  const { workflow } = await call('import_workflow', { name: 'Round 23 alias targets', autoValidate: false, workflowJson: graph });
  const request = { workflowId: workflow.id, expectedWorkflowUpdatedAt: workflow.updatedAt, outputNodes: ['2'] };
  for (const params of [{ width: 96, '1.width': 128 }, { '1.width': 128, width: 96 }]) {
    const planned = await call('validate_workflow', { ...request, params, includePlan: true });
    assert.equal(planned.valid, false);
    assert.match(JSON.stringify(planned.issues), /INVALID_OVERRIDE.*1\.width/);
    const refused = await raw('run_workflow', { ...request, params, mode: 'async' });
    assert.equal(refused.isError, true);
    assert.match(JSON.stringify(refused), /INVALID_OVERRIDE.*1\.width/);
  }
  assert.equal(m.posts.length, 0);
  assert.equal(m.uploads.length, 0);
  assert.equal((await call('list_jobs', {})).total, 0);
  const identical = await call('validate_workflow', { ...request, params: { width: 128, '1.width': 128 }, includePlan: true });
  assert.equal(identical.valid, true);
  const layered = { ...request, params: { width: 96 }, paramOverrides: [{ '1.width': 192 }] };
  assert.equal((await call('validate_workflow', { ...layered, includePlan: true })).valid, true);
  await call('run_workflow', { ...layered, mode: 'async' });
  assert.equal(m.posts.length, 1);
  assert.equal(m.posts[0].prompt[1].inputs.width, 192);
  assert.deepEqual(m.posts[0].partial_execution_targets, ['2']);
});

test('compiled MCP rejects duplicate cabled input names without saving or executing a lossy canvas', { timeout: 15000 }, async t => {
  const { m, raw, call } = await fixture(t);
  const imageSource = id => ({ id, type: 'EmptyImage', widgets_values: [64, 64, 1, 0], outputs: [{ name: 'IMAGE', links: [id] }] });
  const canvas = {
    nodes: [imageSource(1), imageSource(2), { id: 3, type: 'SaveImage', widgets_values: ['named-cables'],
      inputs: [{ name: 'images', link: 1 }, { name: 'images', link: 2 }] }],
    links: [[1, 1, 0, 3, 0, 'IMAGE'], [2, 2, 0, 3, 1, 'IMAGE']],
  };
  const rejected = await raw('import_workflow', { name: 'ambiguous named cables', workflowJson: canvas, autoValidate: false });
  assert.equal(rejected.isError, true);
  assert.match(JSON.stringify(rejected), /linked sockets do not identify distinct executable input names/);
  assert.equal((await call('list_workflows', {})).total, 0);
  const planned = await call('validate_workflow', { workflowJson: canvas, includePlan: true });
  assert.equal(planned.valid, false);
  assert.match(JSON.stringify(planned.issues), /linked sockets do not identify distinct executable input names/);
  assert.equal((await raw('run_workflow', { workflowJson: canvas, mode: 'async' })).isError, true);
  assert.equal(m.posts.length, 0);

  const corrected = structuredClone(canvas);
  corrected.nodes[2].inputs.pop();
  corrected.nodes[1].outputs[0].links = [];
  corrected.links.pop();
  const { workflow } = await call('import_workflow', { name: 'unique named cable', workflowJson: corrected, autoValidate: false });
  await call('run_workflow', { workflowId: workflow.id, outputNodes: ['3'], mode: 'async' });
  assert.equal(m.posts.length, 1);
  assert.deepEqual(Object.keys(m.posts[0].prompt), ['1', '3']);
  assert.deepEqual(m.posts[0].prompt[3].inputs.images, ['1', 0]);
});
