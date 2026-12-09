import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { executable, publishedTool } from '../integrated-map.mjs';
import { mock } from '../engine/mock.mjs';

const bundle = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../../../', import.meta.url));
const objectInfo = {
  EmptyImage: {
    input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
    output: ['IMAGE'], output_is_list: [false], output_node: false, python_module: 'nodes',
  },
  ImageScale: {
    input: { required: { image: ['IMAGE'], width: ['INT'], height: ['INT'] } },
    output: ['IMAGE'], output_is_list: [false], output_node: false, python_module: 'nodes',
  },
  SaveImage: {
    input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    output: [], output_is_list: [], output_node: true, python_module: 'nodes',
  },
};
const input = { class_type: 'EmptyImage', inputs: { width: 96, height: 96, batch_size: 1, color: 0 } };
const graph = {
  1: input,
  2: { class_type: 'ImageScale', inputs: { image: ['1', 0], width: 96, height: 96 } },
  3: input,
  4: { class_type: 'SaveImage', inputs: { images: ['2', 0], filename_prefix: 'r13-fixture' } },
};
const none = { saved: false, persisted: false, submitted: false, authorizesExecution: false };
const decode = r => r.structuredContent ?? JSON.parse(r.content[0].text);

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r13-edge-route-'));
  const device = await mock({ objectInfo });
  const client = new Client({ name: 'R13 scoped edge-variant routing fixture', version: '1' });
  t.after(async () => {
    await client.close();
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [executable(bundle, 'server')], stderr: 'pipe',
    env: {
      HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_DATA_HOME: home,
      ...Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'TMP', 'TEMP', 'TMPDIR']
        .filter(k => process.env[k]).map(k => [k, process.env[k]])),
      AGY_COMFY_HOME: path.join(home, 'legacy'), AGY_COMFYUI_PLUGIN_DATA: path.join(home, 'native'),
      AGY_COMFYUI_NATIVE_HOST: '1', AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_PREFLIGHT: '1',
    },
  }));
  const owner = 'legitimate-r13-owner', otherOwner = 'different-r13-verified-owner';
  const raw = (key, args, actor = owner) => client.callTool({
    name: publishedTool(key), arguments: args,
    ...(actor === null ? {} : { _meta: { 'antigravity.google/root_conversation_id': actor } }),
  }, undefined, { timeout: 7000 });
  const ok = async (key, args, actor) => {
    const r = await raw(key, args, actor);
    assert.notEqual(r.isError, true, key + ': ' + r.content[0]?.text);
    return decode(r);
  };
  const refused = async (args, code, actor) => {
    const r = await raw('import_workflow', args, actor);
    assert.equal(r.isError, true);
    const body = decode(r);
    assert.equal(body.code, code, r.content[0]?.text);
    for (const [key, value] of Object.entries(none)) assert.equal(body[key], value);
    assert.equal(body.workflow, undefined);
    return body;
  };
  await ok('connect', { url: device.base, autoDetect: false });
  const { sessionKey } = await ok('open_session', {});
  const old = async name => (await ok('import_workflow', { sessionKey, name, graph })).workflow;
  const collision = await old('old collision fixture'), legacyOnly = await old('legacy-only fixture');
  const { workflow: saved } = await ok('import_workflow', { workflowJson: graph, name: collision.id, autoValidate: false });
  assert.equal(collision.id, saved.id, 'native and old records can have one real ID collision');
  await ok('restore_legacy', { sessionKey, confirm: true });
  return { device, raw, ok, refused, sessionKey, saved, legacyOnly, otherOwner };
}

test('variant proofs never dispatch to legacy workspaces and exact native routing remains available under a link', { timeout: 18000 }, async t => {
  const f = await fixture(t);
  const nativeId = 'native:' + f.saved.id;
  const target = { targetNodeId: '2', inputName: 'image' };
  const savedPin = { workflowId: nativeId, expectedWorkflowUpdatedAt: f.saved.updatedAt };
  const base = await f.ok('get_workflow', { ...savedPin, connectionView: target });
  const previewArgs = { ...savedPin, connectionView: {
    ...target, proposedSource: { nodeId: '3', slot: 0 }, expectedRevision: base.connectionView.revision,
  } };
  const preview = await f.ok('get_workflow', previewArgs);
  assert.equal(preview.edgePreview.saveAsNew.status, 'eligible');
  const proof = preview.edgePreview.saveAsNew.proof;
  assert.ok(typeof proof === 'string' && proof.length > 0);
  const anonymousPreview = await f.ok('get_workflow', { ...previewArgs, workflowId: f.saved.id }, null);
  assert.equal(anonymousPreview.edgePreview.saveAsNew.status, 'owner_required');
  assert.equal(anonymousPreview.edgePreview.saveAsNew.proof, undefined);
  const edgeVariant = {
    sourceWorkflowId: nativeId, expectedSourceUpdatedAt: f.saved.updatedAt,
    ...target, sourceNodeId: '3', sourceSlot: 0, expectedConnectionRevision: base.connectionView.revision,
    proof, destinationWorkflowId: 'r13-verified-variant', destinationName: 'R13 verified variant', confirm: true,
  };
  const cut = [...f.device.requests];
  for (const legacyPreview of [
    { sessionKey: f.sessionKey, id: f.saved.id, connectionView: previewArgs.connectionView },
    { workflowId: 'legacy:' + f.saved.id, connectionView: previewArgs.connectionView },
  ]) {
    const r = await f.raw('get_workflow', legacyPreview);
    assert.equal(r.isError, true);
    assert.equal(decode(r).code, 'WORKFLOW_OPTION_UNSUPPORTED');
    assert.equal(decode(r).edgePreview, undefined);
  }
  await f.refused({ sessionKey: f.sessionKey, edgeVariant }, 'WORKFLOW_EDGE_VARIANT_LEGACY_UNSUPPORTED');
  await f.refused({ edgeVariant: { ...edgeVariant, sourceWorkflowId: f.legacyOnly.id } }, 'WORKFLOW_EDGE_VARIANT_LEGACY_UNSUPPORTED');
  await f.refused({ edgeVariant: { ...edgeVariant, sourceWorkflowId: 'legacy:' + f.saved.id } }, 'WORKFLOW_EDGE_VARIANT_LEGACY_UNSUPPORTED');
  await f.refused({ edgeVariant: { ...edgeVariant, destinationWorkflowId: f.legacyOnly.id } }, 'WORKFLOW_EDGE_VARIANT_LEGACY_UNSUPPORTED');
  await f.refused({ edgeVariant: { ...edgeVariant, sourceWorkflowId: f.saved.id } }, 'WORKFLOW_EDGE_VARIANT_AMBIGUOUS_SOURCE');
  await f.refused({ edgeVariant, workflowJson: graph, overwrite: true }, 'WORKFLOW_EDGE_VARIANT_INVALID_REQUEST');
  await f.refused({ edgeVariant }, 'WORKFLOW_EDGE_VARIANT_OWNER_REQUIRED', null);
  assert.deepEqual(f.device.requests, cut, 'router refusal occurs without device reads or writes');

  const outsider = await f.raw('import_workflow', { edgeVariant }, f.otherOwner);
  assert.equal(outsider.isError, true, 'an authorized different owner cannot use the original proof');
  assert.equal(decode(outsider).code, 'WORKFLOW_EDGE_VARIANT_PROOF_INVALID');
  assert.equal(decode(outsider).saved, false);
  assert.deepEqual(f.device.requests, cut, 'an owner mismatch is rejected before device access');
  const saved = await f.ok('import_workflow', { edgeVariant });
  assert.equal(saved.saved, true);
  assert.equal(saved.workflow.id, edgeVariant.destinationWorkflowId);
  assert.equal(saved.submitted, false);
  assert.equal(saved.authorizesExecution, false);
  const copy = await f.ok('get_workflow', {
    workflowId: edgeVariant.destinationWorkflowId, includePromptGraph: true, liveChoices: false,
  });
  const original = await f.ok('get_workflow', { workflowId: nativeId, includePromptGraph: true, liveChoices: false });
  assert.deepEqual(copy.apiPrompt['2'].inputs.image, ['3', 0]);
  assert.deepEqual(original.apiPrompt['2'].inputs.image, ['1', 0]);
  const legacy = await f.ok('list_workflows', { sessionKey: f.sessionKey });
  assert.equal(legacy.total, 2, 'native variant does not change the linked old store');
  assert.deepEqual(f.device.posts, []);
  assert.deepEqual(f.device.uploads, []);
});
