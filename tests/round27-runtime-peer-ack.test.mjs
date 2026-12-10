import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PluginStore } from '../src/store/store.ts';

process.env.AGY_COMFYUI_NO_POINTER = '1';
const issues = [{nodeId:'2', code:'fixture', message:'server omitted an invalid output'}];

function setup(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-r27-peer-ack-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const progress = { percent: null, isDeterminate: false, label: 'queued' };
  const job = {
    id: 'job_fixture', promptId: 'preassigned', pendingPromptAck: true, clientId: 'client',
    comfyUrl: 'http://127.0.0.1:8188', studioScope: 'same-scope', status: 'queued',
    createdAt: new Date().toISOString(), progress, workflowName: 'peer fixture', mode: 'async', outputs: [],
  };
  const reader = new PluginStore(dir);
  reader.reserveNewJob(job);
  const writer = new PluginStore(dir);
  return { reader, writer, job, reopen: () => new PluginStore(dir).getJob(job.id) };
}

test('a stale progress writer cannot erase peer acknowledgement and validation issues for the same prompt', t => {
  const { reader, writer, job, reopen } = setup(t);
  writer.acknowledgePrompt(job, job.promptId, issues);
  const progress = { ...job.progress, label: 'verified live progress fixture' };
  assert.equal(reader.saveJob({ ...job, status: 'running', progress }), true);
  const onDisk = reopen();
  assert.equal(onDisk.status, 'running');
  assert.deepEqual(onDisk.progress, progress);
  assert.equal(onDisk.submissionStatus, 'accepted');
  assert.deepEqual(onDisk.submissionIssues, issues);
  assert.equal(onDisk.pendingPromptAck, undefined);
});

test('obsolete progress for the provisional prompt is not merged into its acknowledged replacement', t => {
  const { reader, writer, job, reopen } = setup(t);
  writer.acknowledgePrompt(job, 'confirmed-id', issues);
  assert.equal(reader.saveJob({ ...job, status: 'running', progress: { ...job.progress, percent: 47 } }), false);
  const onDisk = reopen();
  assert.equal(onDisk.promptId, 'confirmed-id');
  assert.equal(onDisk.status, 'queued');
  assert.equal(onDisk.progress.percent, null);
  assert.deepEqual(onDisk.submissionIssues, issues);
});

test('an acknowledgement beats an old draft about missing acknowledgement and survives a later terminal write', t => {
  const { reader, writer, job, reopen } = setup(t);
  writer.acknowledgePrompt(job, job.promptId, issues);
  assert.equal(reader.saveJob({ ...job, status: 'unresolved', pendingAckSearchStoppedAt: new Date().toISOString() }), false);
  assert.equal(reopen().status, 'queued');
  reader.finishJob({ ...job, pendingPromptAck: undefined, status: 'completed', completedAt: new Date().toISOString() });
  const onDisk = reopen();
  assert.equal(onDisk.status, 'completed');
  assert.equal(onDisk.submissionStatus, 'accepted');
  assert.deepEqual(onDisk.submissionIssues, issues);
});
