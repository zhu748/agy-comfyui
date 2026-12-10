import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ComfyClient } from '../src/comfyui/client.ts';
import { JobManager } from '../src/jobs/job-manager.ts';
import { JobEngine } from '../src/scoped/engine/index.ts';
import { PluginStore } from '../src/store/store.ts';
import { descriptor, graph, mock, snooze, until } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';
const scope = 'fresh16-selection';
function latch() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}
async function dataDir() {
  return mkdtemp(path.join(os.tmpdir(), 'agy-fresh16-selection-'));
}

test('legacy websocket success readback cannot finish a job after leaving its selected device', { timeout: 6000 }, async t => {
  const entered = latch(), blocked = latch();
  let useLatch = true;
  const a = await mock({ onHistory: async () => {
    if (useLatch) {
      useLatch = false;
      entered.release();
      await blocked.promise;
    }
  } });
  const b = await mock(), dir = await dataDir();
  const engine = await JobEngine.open({ dataDir: dir, projectId: scope, baseUrl: a.base, requestTimeoutMs: 500 });
  t.after(async () => {
    blocked.release();
    await engine.close();
    await Promise.all([a.stop(), b.stop()]);
    await rm(dir, { recursive: true, force: true });
  });
  const j = await engine.run({ scope, workflow: graph });
  a.event(j.promptId, 'execution_start');
  await until(() => engine.status(scope, j.id) === 'running');
  a.event(j.promptId, 'execution_success');
  await entered.promise;
  engine.restoreEndpoint(b.base);
  await engine.connect();
  blocked.release();
  // Beyond the old 1.5-second fallback window, A's stale hint still cannot
  // promote this job while B is active. No history request goes to B.
  await snooze(1550);
  assert.equal(engine.status(scope, j.id), 'running');
  assert.equal(b.requests.includes('GET /history/' + j.promptId), false);

  const proof = descriptor('fresh-selected-output.png');
  a.finish(j.promptId, { notify: false, outputs: { 7: { images: [proof] } } });
  engine.restoreEndpoint(a.base);
  await engine.connect();
  await engine.reconcile(scope);
  assert.deepEqual(engine.get(scope, j.id).outputs.map(x => x.filename), [proof.filename]);
  assert.equal(engine.status(scope, j.id), 'succeeded');
  assert.equal(a.posts.length, 1);
  assert.equal(b.posts.length, 0);
});

test('legacy cancel abandons old queue evidence after A→B→A and can separately verify a fresh request', { timeout: 6000 }, async t => {
  const entered = latch(), blocked = latch();
  let shouldBlock = false;
  const a = await mock({ onQueueSnapshot: async () => {
    if (!shouldBlock) return;
    shouldBlock = false;
    entered.release();
    await blocked.promise;
  } });
  const b = await mock(), dir = await dataDir();
  const engine = await JobEngine.open({ dataDir: dir, projectId: scope, baseUrl: a.base, requestTimeoutMs: 600 });
  t.after(async () => {
    blocked.release();
    await engine.close();
    await Promise.all([a.stop(), b.stop()]);
    await rm(dir, { recursive: true, force: true });
  });
  const j = await engine.run({ scope, workflow: graph });
  shouldBlock = true;
  const cancel = engine.cancel(scope, j.id).then(job => ({ job }), error => ({ error }));
  await entered.promise;
  engine.restoreEndpoint(b.base);
  engine.restoreEndpoint(a.base);
  blocked.release();
  assert.match((await cancel).error?.message ?? '', /identity changed before cancellation/);
  assert.equal(a.cancelRoutes.length, 0);
  assert.equal(b.cancelRoutes.length, 0);
  const fresh = await engine.cancel(scope, j.id);
  assert.equal(fresh.status, 'cancelled');
  assert.deepEqual(a.cancelRoutes.map(x => x.id), [j.promptId]);
  assert.equal(a.posts.length, 1);
});

for (const action of ['clearPendingQueueWithReceipt', 'interruptActiveWithReceipt']) {
  test(`native ${action} cannot dispatch when MCP abandons device preflight`, { timeout: 5000 }, async t => {
    const entered = latch(), blocked = latch(), dir = await dataDir();
    const a = await mock({ onQueueSnapshot: async q => {
      q[action === 'clearPendingQueueWithReceipt' ? 'queue_pending' : 'queue_running'].push([1, 'device-prompt']);
      entered.release();
      await blocked.promise;
    } });
    t.after(async () => { blocked.release(); await a.stop(); await rm(dir, { recursive: true, force: true }); });
    const jobs = new JobManager(new PluginStore(dir), new ComfyClient(a.base), new EventEmitter());
    const caller = new AbortController();
    const pending = jobs[action](caller.signal);
    await entered.promise;
    caller.abort();
    blocked.release();
    const { receipt } = await pending;
    assert.equal(receipt.requestStatus, 'not_sent');
    assert.equal(receipt.verificationStatus, 'not_checked');
    assert.equal(receipt.reason, 'request_aborted');
    assert.deepEqual(a.requests, ['GET /queue']);
  });
}

test('native external attachment does not reserve a prompt ID from malformed history', async t => {
  const a = await mock(), dir = await dataDir();
  t.after(async () => { await a.stop(); await rm(dir, { recursive: true, force: true }); });
  const pid = 'valid-shape-prompt', store = new PluginStore(dir);
  const jobs = new JobManager(store, new ComfyClient(a.base), new EventEmitter());
  for (const malformed of [true, ['not-a-record'], { prompt: 'not-a-tuple' }, { prompt: [1, 'different-prompt'] }]) {
    a.history.set(pid, malformed);
    await assert.rejects(jobs.attachExternalJob(pid, scope), /invalid history record|设备未能证实/);
    assert.equal(store.getJobByPromptId(pid, a.base), undefined);
  }
  a.history.set(pid, { prompt: [1, pid, {}, { client_id: 'fixture' }], status: { completed: true }, outputs: {} });
  const proven = await jobs.attachExternalJob(pid, scope);
  assert.equal(proven.promptId, pid);
  assert.equal(proven.status, 'completed');
  assert.equal(a.requests.some(request => request.startsWith('POST ')), false);
});

test('native whole-device cancellation stops mount negotiation promptly before any mutation', { timeout: 5000 }, async t => {
  const entered = latch(), blocked = latch(), dir = await dataDir();
  const a = await mock({
    onQueueSnapshot: q => q.queue_pending.push([1, 'device-prompt']),
    onStats: async () => { entered.release(); await blocked.promise; },
  });
  t.after(async () => { blocked.release(); await a.stop(); await rm(dir, { recursive: true, force: true }); });
  const jobs = new JobManager(new PluginStore(dir), new ComfyClient(a.base), new EventEmitter());
  const caller = new AbortController();
  const pending = jobs.clearPendingQueueWithReceipt(caller.signal);
  await entered.promise;
  caller.abort();
  const { receipt } = await pending;
  assert.equal(receipt.requestStatus, 'not_sent');
  assert.equal(receipt.reason, 'request_aborted');
  assert.deepEqual(a.requests, ['GET /queue', 'GET /system_stats']);
});
