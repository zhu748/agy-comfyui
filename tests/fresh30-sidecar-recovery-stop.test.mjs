import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComfySidecarDaemon } from '../dist/sidecar.mjs';
import { descriptor, mock, PNG, until } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';

const prompt = JSON.parse(await readFile(new URL('../examples/01-local-smoke.api.json', import.meta.url)));
const objectInfo = {
  EmptyImage: { input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
    output: ['IMAGE'], python_module: 'nodes' },
  SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    output: [], output_node: true, python_module: 'nodes' },
};

for (const stalledRoute of ['queue', 'history']) {
  test('sidecar stop aborts in-flight ' + stalledRoute + ' recovery and restart reads original terminal media',
    { timeout: 9000 }, async t => {
      let hold = false;
      let promptId;
      let entered = 0;
      let disconnected = 0;
      const blocked = new Set();
      const partial = (_value, _req, res) => {
        if (!hold) return;
        entered++;
        blocked.add(res);
        res.on('close', () => { blocked.delete(res); disconnected++; });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{');
        return new Promise(resolve => res.once('close', resolve));
      };
      const device = await mock({ objectInfo,
        ...(stalledRoute === 'queue' ? { onQueueSnapshot: partial } : {
          onHistory: (id, req, res) => id === promptId && partial(id, req, res),
        }),
      });
      const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agy-r30-sidecar-stop-'));
      const daemon = new ComfySidecarDaemon({ dataDir, reconcileIntervalMs: 30_000 });
      t.after(async () => {
        await daemon.stop();
        await device.stop();
        await rm(dataDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 70 });
      });
      daemon.store.updateSettings({ comfyUrl: device.base, autoDetect: false, notifyMode: 'none' });
      await daemon.start();
      const job = await daemon.jobManager.submitWorkflow({ prompt, mode: 'async', noticePlan: null });
      assert.equal(job.submissionStatus, 'accepted');
      promptId = job.promptId;
      await daemon.stop();

      // Start/stop the same object and endpoint, so URL identity alone cannot
      // fence the previous recovery. Hold an incomplete upstream body.
      device.finish(promptId, { notify: false, outputs: { 2: { images: [descriptor('after-restart.png')] } } });
      hold = true;
      await daemon.start();
      await until(() => entered > 0);
      await daemon.stop();
      try {
        await until(() => disconnected > 0 && blocked.size === 0, 1600);
      } catch {
        assert.fail(stalledRoute + ' recovery socket remained open after sidecar stop');
      }
      assert.ok(['queued', 'running'].includes(daemon.store.getJob(job.id).status));
      assert.equal(daemon.ws.getStatus().connected, false);

      hold = false;
      await daemon.start();
      const archived = await until(() => {
        const row = daemon.store.getJob(job.id);
        return row.status === 'completed' && row;
      }, 3000);
      assert.equal(archived.outputs[0].filename, 'after-restart.png');
      assert.deepEqual(await readFile(archived.outputs[0].localPath), PNG);
      assert.equal(device.posts.length, 1, 'read-only recovery never replays the accepted POST');
    });
}
