import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComfySidecarDaemon } from '../dist/sidecar.mjs';
import { mock, until } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';

test('a peer terminal write wakes the sidecar without scanning old ineligible rows a maintenance interval at a time',
  { timeout: 8000 }, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agy-fresh26-notice-backlog-'));
    const device = await mock();
    const daemon = new ComfySidecarDaemon({ dataDir: dir, reconcileIntervalMs: 30_000 });
    const writer = new daemon.store.constructor(dir);
    t.after(async () => {
      await daemon.stop();
      await device.stop();
      await rm(dir, { recursive: true, force: true });
    });
    const attempted = [];
    // Watch just the scheduler boundary: no AgentAPI, even a local stub, is contacted in this test.
    daemon.handleTerminalJob = async job => {
      attempted.push(job.id);
      return { dispatched: false };
    };
    const makeJob = (id, plan) => ({
      id, promptId: 'prompt-' + id, status: 'queued', comfyUrl: device.base,
      clientId: 'peer-client', workflowName: id, conversationId: 'notice-fixture',
      outputs: [], createdAt: new Date().toISOString(), mode: 'async',
      progress: { percent: 0, isDeterminate: false, label: 'queued' },
      ...(plan ? { noticePlan: plan } : {}),
    });
    const finish = job => writer.finishJob({ ...job, status: 'completed' });
    const plan = epoch => ({ mode: 'sidecar_send_message', epoch, bindingTag: 'test-binding' });

    writer.updateSettings({ comfyUrl: device.base, autoDetect: false, notifyMode: 'sidecar_send_message' });
    const previousEpoch = writer.getNotificationEpoch();
    writer.updateSettings({ notifyMode: 'none' });
    writer.updateSettings({ notifyMode: 'sidecar_send_message' });
    const currentEpoch = writer.getNotificationEpoch();
    assert.notEqual(previousEpoch, currentEpoch);

    // Position 70 is not in the first, second or third batch reached by the two
    // earlier wake sources (startup and the first fs.watch wake).
    for (let i = 0; i < 70; i++) {
      const historical = makeJob('old-' + i, i % 2 ? undefined : plan(previousEpoch));
      writer.reserveNewJob(historical);
      finish(historical);
    }
    const fresh = makeJob('fresh-relevant-job', plan(currentEpoch));
    writer.reserveNewJob(fresh);
    await daemon.start();
    await daemon.ws.ready();
    // Startup must ignore obsolete and hook-only rows. A separate store (the
    // stdio writer in production) triggers the watcher's atomic rename path.
    const atStartup = [...attempted];
    finish(fresh);
    await until(() => attempted.includes(fresh.id), 1800);
    assert.deepEqual(atStartup, []);
    assert.deepEqual(attempted, [fresh.id]);
    assert.equal(writer.listPendingWakeups().length, 71, 'passive hook evidence stays untouched');
    assert.equal(device.posts.length, 0);
  });
