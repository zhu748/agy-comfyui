import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { ComfySidecarDaemon } from '../dist/sidecar.mjs';
import { mock } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'agy-fresh27-sidecar-discovery-'));
  const lockDir = path.join(root, 'locks');
  await mkdir(lockDir);
  // Isolate the discovery candidate in this process, independent of developer
  // environment variables. Other default loopback endpoints aren't asserted on.
  const keys = ['COMFYUI_URL', 'COMFY_URL', 'COMFY_PORT_LOCK_DIR'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  process.env.COMFY_PORT_LOCK_DIR = lockDir;
  t.after(async () => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(root, { recursive: true, force: true });
  });
  const probes = [];
  const slow = http.createServer((req, res) => {
    probes.push(req.url);
    // Return headers without a complete body. This exercises cancellation
    // through the body reader rather than relying on refused connections.
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"system":');
  });
  slow.listen(0, '127.0.0.1');
  await once(slow, 'listening');
  t.after(async () => {
    const closed = new Promise(resolve => slow.close(resolve));
    slow.closeAllConnections();
    await closed;
  });
  const oldUrl = 'http://127.0.0.1:' + slow.address().port;
  const dataDir = path.join(root, 'shared');
  const seed = new ComfySidecarDaemon({ dataDir });
  seed.store.updateSettings({ comfyUrl: oldUrl, autoDetect: true, notifyMode: 'none' });
  return { dataDir, oldUrl, slow, probes };
}

test('sidecar startup respects an already persisted peer device and disabled autodetection',
  { timeout: 5000 }, async t => {
    let daemon, device;
    // Stop the writer before fixture cleanup deletes its data directory.
    t.after(async () => { await daemon?.stop(); await device?.stop(); });
    const f = await fixture(t);
    device = await mock({});
    daemon = new ComfySidecarDaemon({ dataDir: f.dataDir, reconcileIntervalMs: 30_000 });
    const writer = new daemon.store.constructor(f.dataDir);
    writer.updateSettings({ autoDetect: false, comfyUrl: device.base });
    await daemon.start();
    await daemon.ws.ready();
    assert.equal(daemon.client.getBaseUrl(), device.base);
    assert.deepEqual(f.probes, [], 'no startup probe to the deselected device');
    assert.equal(device.posts.length, 0);
  });

test('stopping a sidecar aborts in-flight startup discovery without reopening its socket',
  { timeout: 5000 }, async t => {
    let daemon;
    t.after(async () => { await daemon?.stop(); });
    const f = await fixture(t);
    daemon = new ComfySidecarDaemon({ dataDir: f.dataDir });
    const firstRequest = once(f.slow, 'request');
    const startup = daemon.start();
    await firstRequest;
    await daemon.stop();
    const controller = new AbortController();
    try {
      assert.equal(await Promise.race([
        startup.then(() => 'startup settled'),
        delay(700, 'startup still blocked', { signal: controller.signal }),
      ]), 'startup settled');
    } finally {
      controller.abort();
    }
    assert.equal(daemon.client.getBaseUrl(), f.oldUrl);
    assert.equal(daemon.ws.getStatus().connected, false);
    assert.equal(daemon.ws.getStatus().reconnecting, false);
  });
