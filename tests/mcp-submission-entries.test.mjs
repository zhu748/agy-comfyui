import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PluginStore } from '../src/store/store.ts';
import { descriptor, mock } from './scoped/engine/mock.mjs';

const root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('..', import.meta.url));
const catalog = {
  EmptyImage: { input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } }, output: ['IMAGE'], python_module: 'nodes' },
  SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } }, output_node: true, output: [], python_module: 'nodes' },
};
const valueMarker = 'PRIVATE-WORKFLOW-VALUE';
const graph = {
  1: { class_type: 'EmptyImage', inputs: { width: 128, height: 96, batch_size: 1, color: 0 } },
  2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: valueMarker } },
};

async function setup(t, options = {}, release = () => {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-mcp-reservation-'));
  const dataDir = path.join(home, 'native');
  const m = await mock({ objectInfo: catalog, ...options });
  const client = new Client({ name: 'mcp-submission-entries-test', version: '1' });
  t.after(async () => { try { await client.close(); } finally { release(); await m.stop(); await rm(home, { recursive: true, force: true }); } });
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [path.join(root, 'dist/mcp-server.mjs')], stderr: 'pipe', env: {
      ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: path.join(home, 'legacy'),
      AGY_COMFYUI_DATA_DIR: dataDir, AGY_COMFYUI_NATIVE_HOST: '1',
      AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_PREFLIGHT: '1',
    } }));
  const call = async (k, args, owner = 'reservation-owner') => {
    const result = await client.callTool({ name: 'comfyui_' + k, arguments: args,
      _meta: { 'antigravity.google/root_conversation_id': owner } }, undefined, { timeout: 14000 });
    assert.ok(!result.isError, k + ': ' + result.content[0]?.text);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  await call('connect', { url: m.base, autoDetect: false });
  return { m, dataDir, call };
}

test('MCP finds ordered local evidence for all entries of a partly dispatched reservation without touching the device queue', { timeout: 20000 }, async t => {
  const entered = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  const rejectionMarker = 'PRIVATE-REJECTION-DIAGNOSTIC';
  const { m, dataDir, call } = await setup(t, {
    async onSubmit(state, pid, _data, _req, res) {
      if (state.posts.length === 2) {
        entered.resolve();
        await blocked.promise;
        state.queue.delete(pid);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          error: { message: rejectionMarker },
          node_errors: { 2: { errors: [{ type: 'invalid_value', message: rejectionMarker }] } },
        }));
      }
    },
  }, blocked.resolve);

  const idempotencyKey = 'same-four-entry-intent';
  const generation = call('run_workflow', { workflowJson: graph, mode: 'async', batchCount: 4, idempotencyKey });
  void generation.catch(() => {});
  await entered.promise;
  const seen = await call('find_submission', { idempotencyKey });
  assert.equal(seen.found, true);
  assert.equal(seen.submitted, true);
  assert.equal(seen.pendingConfirmation, true);
  assert.equal(seen.entryEvidence, 'local_records_only');
  assert.match(seen.nextStep, /不要自动重跑/);
  const ids = seen.jobIds;
  assert.equal(ids.length, 4);
  assert.equal(seen.job.id, ids[0], 'keeps the old first-known-job summary');
  assert.deepEqual(seen.entries, [
    { index: 0, jobId: ids[0], submissionStatus: 'accepted', lastRecordedStatus: 'queued', terminal: false },
    { index: 1, jobId: ids[1], submissionStatus: 'unconfirmed' },
    { index: 2, jobId: ids[2], submissionStatus: 'reservation_only' },
    { index: 3, jobId: ids[3], submissionStatus: 'reservation_only' },
  ]);
  assert.ok(!JSON.stringify(seen.entries).includes(valueMarker));
  assert.ok(!JSON.stringify(seen.entries).includes(rejectionMarker));
  assert.deepEqual(await call('find_submission', { idempotencyKey }, 'other-studio'), { found: false, jobIds: [] });
  assert.equal(m.wirePrompts.length, 2, 'two lookup calls never dispatch anything');
  // Sample the same reservation again *after* the response. An explicit
  // rejection ends immediate batch dispatch, so item three is never in flight.
  blocked.resolve();
  const stopped = await generation;
  assert.equal(stopped.stopReason, 'prompt_rejected');
  const after = await call('find_submission', { idempotencyKey });
  assert.equal(after.entryEvidence,'local_dispatch_boundary');
  assert.equal(after.failedBatchIndex,1);
  assert.deepEqual(after.entries, [
    seen.entries[0],
    { index: 1, jobId: ids[1], submissionStatus: 'rejected', lastRecordedStatus: 'failed', terminal: true, submissionIssueCount: 1 },
    ...seen.entries.slice(2).map(entry=>({...entry,submissionStatus:'not_attempted'})),
  ]);
  assert.ok(!JSON.stringify(after.entries).includes(rejectionMarker));
  assert.ok(!JSON.stringify(after.entries).includes(valueMarker));

  m.finish(m.posts[0].id, { outputs: { 2: { images: [descriptor('indexed-image.png')] } } });
  assert.equal((await call('wait_job', { jobId: ids[0], timeoutSec: 5 })).job.status, 'completed');
  assert.equal((await call('find_submission', { idempotencyKey })).entries[0].lastRecordedStatus, 'completed');

  // Simulate ordinary retention: the job keeping a real asset has a minimal
  // index; the rejected job with no assets is pruned. Its old reservation
  // must not cause us to report either a known rejection or a never-sent job.
  const oldPointer = process.env.AGY_COMFYUI_NO_POINTER;
  process.env.AGY_COMFYUI_NO_POINTER = '1';
  try { new PluginStore(dataDir).pruneOldJobs(0); }
  finally {
    if (oldPointer === undefined) delete process.env.AGY_COMFYUI_NO_POINTER;
    else process.env.AGY_COMFYUI_NO_POINTER = oldPointer;
  }
  const cached = await call('find_submission', { idempotencyKey });
  assert.deepEqual(cached.entries[0], { index: 0, jobId: ids[0], submissionStatus: 'accepted', lastRecordedStatus: 'completed', terminal: true, archiveIndexOnly: true });
  assert.deepEqual(cached.entries[1], { index: 1, jobId: ids[1], submissionStatus: 'reservation_only' });
  assert.ok(!JSON.stringify(cached.entries).includes('indexed-image.png'));
  assert.equal(m.wirePrompts.length, 2, 'inspection and pruning never dispatch either remaining reserved prompt');
});

test('MCP managed batch lookup keeps its batch envelope without duplicate reservation entries', { timeout: 15000 }, async t => {
  const { m, call } = await setup(t);
  const idempotencyKey = 'staged-four-entry-intent';
  const staged = await call('run_workflow', {
    workflowJson: graph, mode: 'async', managedBatch: true, startPaused: true, batchCount: 2, idempotencyKey,
  });
  const found = await call('find_submission', { idempotencyKey });
  assert.equal(found.batch.id, staged.batch.id);
  assert.equal(found.batch.paused, true);
  assert.deepEqual(found.batch.entries.map(e => e.jobId), found.jobIds);
  assert.equal(found.entries, undefined);
  assert.equal(m.wirePrompts.length, 0);
});
