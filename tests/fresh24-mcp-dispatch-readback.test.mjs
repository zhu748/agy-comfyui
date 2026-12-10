import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PluginStore } from '../src/store/store.ts';
import { descriptor, mock } from './scoped/engine/mock.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const graph = JSON.parse(await readFile(join(root, 'examples/01-local-smoke.api.json'), 'utf8'));
const objectInfo = {
  EmptyImage: { python_module: 'nodes', input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } }, output: ['IMAGE'] },
  SaveImage: { python_module: 'nodes', input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } }, output: [], output_node: true },
};
const unpack = r => r.structuredContent ?? JSON.parse(r.content[0].text);

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'agy-fresh24-mcp-'));
  const dataDir = join(home, 'native'), device = await mock({ objectInfo });
  const client = new Client({ name: 'fresh24-dispatch-readback', version: '1' });
  t.after(async () => {
    await client.close().catch(() => {});
    await device.stop();
    await rm(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
  });
  const transport = new StdioClientTransport({
    command: process.execPath, cwd: root,
    args: [process.env.AGY_FRESH24_MCP_ENTRY ?? join(root, 'dist/mcp-server.mjs')], stderr: 'pipe',
    env: { ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: join(home, 'legacy'),
      AGY_COMFYUI_DATA_DIR: dataDir, AGY_COMFYUI_NATIVE_HOST: '1',
      AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_PREFLIGHT: '1' },
  });
  transport.stderr?.resume();
  await client.connect(transport);
  const raw = (name, args = {}) => client.callTool({ name: 'comfyui_' + name, arguments: args,
    _meta: { 'antigravity.google/root_conversation_id': 'fresh24-dispatch-owner' } }, undefined, { timeout: 8000 });
  const call = async (...args) => {
    const r = await raw(...args);
    assert.equal(!!r.isError, false, r.content[0]?.text);
    return unpack(r);
  };
  await call('connect', { url: device.base, autoDetect: false });
  return { call, raw, dataDir, device };
}

test('Studio does not drop raw graph or validation-only fields and dispatch a different saved workflow', { timeout: 18000 }, async t => {
  const { call, raw, device } = await setup(t);
  const { workflow: native } = await call('import_workflow', { name: 'Native Studio source', workflowJson: graph });
  const { sessionKey } = await call('open_session');
  await call('connect', { sessionKey, url: device.base });
  const { workflow: legacy } = await call('import_workflow', { sessionKey, name: 'Legacy Studio source', graph });
  await call('restore_legacy', { sessionKey, confirm: true });
  const nativeId = native.id, legacyId = 'legacy:' + legacy.id;
  // The raw graph is valid JSON but deliberately not executable. It must not be
  // dropped while an unrelated saved workflow is sent to /prompt.
  const jsonText = JSON.stringify({ 1: { class_type: 'MissingNewGraph', inputs: {} } });
  for (const [name, args] of [
    ['ui_workflow_action', { action: 'run', workflowId: nativeId, jsonText }],
    ['ui_workflow_action', { action: 'run', workflowId: legacyId, jsonText }],
    ['ui_workflow_action', { action: 'run', workflowId: nativeId, includePlan: true }],
    ['ui_workflow_action', { action: 'validate', workflowId: legacyId, jsonText }],
    ['run_workflow', { workflowId: legacyId, workflowJson: '', mode: 'async' }],
  ]) {
    const idempotencyKey = 'misrouted-' + device.wirePrompts.length;
    const runs = name === 'run_workflow' || args.action === 'run';
    const r = await raw(name, { ...args, ...(runs ? { idempotencyKey } : {}) });
    assert.equal(r.isError, true, name + ': ' + r.content[0]?.text);
    assert.equal(unpack(r).submitted, false);
    assert.equal(device.wirePrompts.length, 0, name + ' must not send the saved graph');
    assert.deepEqual(await call('find_submission', { idempotencyKey }), { found: false, jobIds: [] });
  }
  const ok = await call('ui_workflow_action', { action: 'run', workflowId: nativeId, idempotencyKey: 'correct-native' });
  assert.equal(ok.job.workflowId, nativeId);
  const old = await call('ui_workflow_action', { action: 'run', workflowId: legacyId, idempotencyKey: 'correct-legacy' });
  assert.equal(old.job.id.length, 36);
  assert.equal(device.wirePrompts.length, 2);
});

test('native batch replay preserves reservation positions after the first job was pruned', { timeout: 16000 }, async t => {
  const { call, dataDir, device } = await setup(t);
  const idempotencyKey = 'two-item-retention';
  const args = { workflowJson: graph, mode: 'async', batchCount: 2, idempotencyKey };
  const initial = await call('run_workflow', args);
  const jobIds = initial.jobs.map(j => j.id);
  device.finish(initial.jobs[0].promptId, { outputs: {} });
  device.finish(initial.jobs[1].promptId, { outputs: { 2: { images: [descriptor('retained-second.png')] } } });
  for (const jobId of jobIds)
    assert.equal((await call('wait_job', { jobId, timeoutSec: 5 })).job.status, 'completed');
  const prior = process.env.AGY_COMFYUI_NO_POINTER;
  process.env.AGY_COMFYUI_NO_POINTER = '1';
  try { new PluginStore(dataDir).pruneOldJobs(0); }
  finally {
    if (prior === undefined) delete process.env.AGY_COMFYUI_NO_POINTER;
    else process.env.AGY_COMFYUI_NO_POINTER = prior;
  }
  const replay = await call('run_workflow', args);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.jobIds, jobIds);
  assert.equal(replay.job, undefined, 'do not rename the second entry as the primary job');
  assert.equal(replay.pendingConfirmation, true);
  assert.equal(replay.submitted, true, 'one known accepted entry is not a full-batch acknowledgment');
  assert.equal(replay.entryEvidence, 'local_records_only');
  assert.deepEqual(replay.entries, [
    { index: 0, jobId: jobIds[0], submissionStatus: 'reservation_only' },
    { index: 1, jobId: jobIds[1], submissionStatus: 'accepted', lastRecordedStatus: 'completed', terminal: true, archiveIndexOnly: true },
  ]);
  const lookup = await call('find_submission', { idempotencyKey });
  assert.deepEqual(lookup.entries, replay.entries);
  assert.equal(lookup.job.id, jobIds[1]);
  assert.equal(lookup.jobIndex, 1);
  assert.equal(device.wirePrompts.length, 2);
});
