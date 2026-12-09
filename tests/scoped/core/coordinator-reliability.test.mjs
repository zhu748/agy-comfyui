import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { Runtime } from '../../../src/scoped/service/runtime.ts';
import { invokeScopedAgentApi } from '../../../src/scoped/service/watcher.ts';
import { mock, snooze, until } from '../engine/mock.mjs';

const graph = JSON.parse(await readFile(new URL('../../../examples/01-local-smoke.api.json', import.meta.url)));
const objectInfo = {
  EmptyImage: {
    input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
    output: ['IMAGE'], output_node: false, python_module: 'nodes',
  },
  SaveImage: {
    input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    output: [], output_node: true, python_module: 'nodes',
  },
};

async function stateWriteFailure(home, sessionKey, work) {
  const state = join(home, 'studios', sessionKey, 'state.json');
  const original = state + '.fixture-original';
  await rename(state, original);
  await mkdir(state);
  try {
    return await work();
  } finally {
    await rmdir(state);
    await rename(original, state);
  }
}

test('the local owner reports upstream ComfyUI disconnection without retrying the broker call', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'agy-owner-upstream-'));
  const options = {}, m = await mock(options), broker = new Broker(home);
  t.after(async () => {
    await broker.close();
    await m.stop();
    await rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await broker.call('open_session', {});
  await broker.call('connect', { sessionKey, url: m.base });
  options.failStats = true;
  const before = m.requests.filter(p => p === 'GET /system_stats').length;
  await assert.rejects(broker.call('system_info', { sessionKey }), e => {
    assert.ok(['UND_ERR_SOCKET', 'ECONNRESET'].includes(e.cause?.code));
    return true;
  });
  assert.equal(m.requests.filter(p => p === 'GET /system_stats').length - before, 1);
  options.failStats = false;
  const stats = await broker.call('system_info', { sessionKey });
  assert.equal(stats.system.system.os, 'mock');
});

test('a malformed descriptor is replaced only through writer election, and close is idempotent', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'agy-malformed-owner-'));
  const first = new Broker(home), replacement = new Broker(home);
  t.after(async () => {
    await Promise.allSettled([first.close(), replacement.close()]);
    await rm(home, { recursive: true, force: true });
  });
  const descriptor = join(home, 'broker-v1.json');
  await writeFile(descriptor, '{incomplete');
  assert.equal((await first.call('ping', {})).ok, true);
  await writeFile(descriptor, '{incomplete again');
  await Promise.all([first.close(), first.close()]);
  assert.equal((await replacement.call('ping', {})).ok, true);
  assert.match(JSON.parse(await readFile(descriptor, 'utf8')).token, /^[a-f0-9]{64}$/);
});

test('a concurrent studio creation cannot overrun the durable quota', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'agy-studio-quota-')), runtime = new Runtime(home);
  t.after(async () => {
    await runtime.close();
    await rm(home, { recursive: true, force: true });
  });
  const dir = join(home, 'studios');
  await mkdir(dir);
  await Promise.all(Array.from({ length: 255 }, (_, i) => mkdir(join(dir, i.toString(16).padStart(32, '0')))));
  const result = await Promise.allSettled([runtime.dispatch('open_session', {}), runtime.dispatch('open_session', {})]);
  assert.equal(result.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(result.find(r => r.status === 'rejected').reason.message, /上限/);
});

test('both endpoint settings paths roll back the running connection when the state cannot be saved', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'agy-settings-rollback-'));
  const primary = await mock(), other = await mock(), runtime = new Runtime(home);
  t.after(async () => {
    await runtime.close();
    await primary.stop();
    await other.stop();
    await rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await runtime.dispatch('open_session', {});
  const dispatch = (method, args = {}) => runtime.dispatch(method, { sessionKey, ...args });
  await dispatch('connect', { url: primary.base });
  await stateWriteFailure(home, sessionKey, async () => {
    for (const [method, args] of [
      ['connect', { url: other.base }],
      ['update_settings', { baseUrl: other.base, waitTimeoutMs: 1234 }],
    ]) {
      await assert.rejects(dispatch(method, args));
      const current = await dispatch('snapshot');
      assert.equal(current.settings.baseUrl, primary.base);
      assert.equal(current.connection.baseUrl, primary.base);
      assert.equal(current.settings.waitTimeoutMs, 45000);
    }
  });
  const saved = JSON.parse(await readFile(join(home, 'studios', sessionKey, 'state.json'), 'utf8'));
  assert.equal(saved.settings.baseUrl, primary.base);
  assert.equal(primary.posts.length + other.posts.length, 0);
});

test('invalid operator records and failed claim writes cannot starve healthy studio notifications', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'agy-notice-isolation-'));
  const m = await mock({ objectInfo }), runtime = new Runtime(home);
  t.after(async () => {
    await runtime.close();
    await m.stop();
    await rm(home, { recursive: true, force: true });
  });
  async function finish(label) {
    const { sessionKey } = await runtime.dispatch('open_session', {});
    await writeFile(join(home, 'studios', sessionKey, 'operator.json'), JSON.stringify({
      binding: 'existing-session', bindingId: 'a'.repeat(32), conversation: label,
    }));
    const run = (method, args) => runtime.dispatch(method, { sessionKey, ...args });
    await run('connect', { url: m.base });
    await run('update_settings', { notificationMode: 'existing-session' });
    const { workflow } = await run('import_workflow', { name: label, graph });
    const { job } = await run('run_workflow', { workflowId: workflow.id, idempotencyKey: 'notice' });
    m.finish(job.promptId);
    assert.equal((await run('wait_job', { jobId: job.id })).job.status, 'succeeded');
    return { sessionKey, job };
  }
  const malformed = await finish('invalid-operator-fixture');
  await writeFile(join(home, 'studios', malformed.sessionKey, 'operator.json'), 'null');
  await assert.rejects(runtime.dispatch('get_settings', { sessionKey: malformed.sessionKey }), /授权记录格式/);
  const first = await finish('first-fixture');
  const second = await finish('second-fixture');
  await stateWriteFailure(home, first.sessionKey, async () => {
    const claimed = await runtime.dispatch('internal_take_notice', {});
    assert.equal(claimed.notice.jobId, second.job.id);
  });
  const recovered = await runtime.dispatch('internal_take_notice', {});
  assert.equal(recovered.notice.jobId, first.job.id);
});

test('the scoped watcher deadline returns even when its fixture ignores SIGTERM', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-watcher-deadline-'));
  const ready = join(dir, 'child.pid'), originalPath = process.env.PATH ?? '';
  let cleanupMayBeNeeded = true;
  t.after(async () => {
    process.env.PATH = originalPath;
    if (cleanupMayBeNeeded) {
      const pid = Number(await readFile(ready, 'utf8').catch(() => '0'));
      if (pid > 0) try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, 'agentapi'), '#!/usr/bin/env node\n' +
    "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);\n",
    { mode: 0o700 });
  process.env.PATH = [dir, dirname(process.execPath), originalPath].join(delimiter);
  const dispatch = invokeScopedAgentApi([ready], new AbortController().signal, 650);
  await until(() => access(ready).then(() => true, () => false), 500);
  assert.equal(await Promise.race([dispatch, snooze(1100).then(() => 'still running')]), 'timeout-or-interrupted');
  cleanupMayBeNeeded = false;
});
