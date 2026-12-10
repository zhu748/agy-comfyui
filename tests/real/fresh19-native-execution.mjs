/**
 * Optional real native sidecar test using an isolated, stock CPU ComfyUI.
 * node tests/real/fresh19-native-execution.mjs http://127.0.0.1:PORT /path/to/bundle
 */
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [raw, bundle] = process.argv.slice(2);
if (!raw || !bundle) throw Error('Pass an isolated 127.0.0.1 CPU ComfyUI endpoint and bundle root.');
const endpoint = new URL(raw);
assert.equal(endpoint.protocol, 'http:');
assert.equal(endpoint.hostname, '127.0.0.1');
assert.equal(endpoint.pathname + endpoint.search + endpoint.hash, '/');
assert.equal(endpoint.username + endpoint.password, '');
const read = async route => {
  const response = await fetch(new URL(route, endpoint), { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.ok(response.ok, route + ' HTTP ' + response.status);
  return response;
};
const stats = await (await read('/system_stats')).json();
assert.ok(stats.devices.some(device => device.type === 'cpu'));
assert.deepEqual(await (await read('/queue')).json(), { queue_running: [], queue_pending: [] });
assert.deepEqual(await (await read('/history')).json(), {}, 'use a fresh stock ComfyUI instance with isolated input/output directories');
const temp = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh19-native-real-'));
process.env.AGY_COMFYUI_NO_POINTER = '1';
let daemon;
try {
  const { ComfySidecarDaemon } = await import(pathToFileURL(path.resolve(bundle, 'dist', 'sidecar.mjs')));
  daemon = new ComfySidecarDaemon({ dataDir: temp });
  daemon.store.updateSettings({ autoDetect: false, notifyMode: 'none', comfyUrl: endpoint.origin });
  await daemon.start();
  await daemon.ws.ready();
  if (process.env.AGY_TEST_NATIVE_RECONNECT === '1') {
    const sid = daemon.ws.getClientId();
    for (let i = 0; i < 4; i++) {
      const status = once(daemon.ws, 'status', {signal:AbortSignal.timeout(6000)});
      daemon.ws.reconnectNow();
      daemon.ws.reconnectNow();
      assert.equal((await status)[0].sid, sid);
    }
    console.log('Verified four native reconnects with stable clientId; checking actual event routing next.');
  }
  const exactFailures = [], exactStarts = [];
  daemon.ws.on('execution_error', data => exactFailures.push(data));
  daemon.ws.on('execution_start', data => exactStarts.push(data.promptId));

  const token = randomUUID().replaceAll('-', '');
  const studioScope = 'fresh19-real-' + token;
  const prefix = 'fresh19-native/' + token;
  const submit = classNode => daemon.jobManager.submitWorkflow({
    prompt: {
      1: classNode,
      2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: prefix } },
    },
    studioScope, mode: 'async', workflowName: 'Fresh 19 real native CPU evidence', noticePlan: null,
  });

  // This isolated input has a valid filename and server receipt but isn't an
  // image. Real LoadImage passes existence validation, then fails to decode.
  const invalid = await daemon.client.uploadMedia(Buffer.from('not an image'), token + '.png', { studioScope });
  const [expectedGood, expectedBad] = await Promise.all([
    submit({ class_type: 'EmptyImage', inputs: { width: 64, height: 48, batch_size: 1, color: 0x1269aa } }),
    submit({ class_type: 'LoadImage', inputs: { image: invalid.name } }),
  ]);
  const [good, bad] = await Promise.all([expectedGood, expectedBad].map(async job => {
    assert.equal(job.submissionStatus, 'accepted');
    return daemon.jobManager.waitForJob(job.id, { timeoutMs: 20000 });
  }));
  assert.equal(good.status, 'completed');
  assert.equal(bad.status, 'failed');
  assert.equal(bad.error.nodeId, '1');
  assert.equal(bad.error.nodeType, 'LoadImage');
  assert.equal(bad.outputs.length, 0);
  assert.deepEqual(exactFailures.map(failure => failure.promptId), [bad.promptId]);
  assert.deepEqual(exactStarts.sort(), [good.promptId, bad.promptId].sort());

  const hist = await (await read('/history')).json();
  assert.deepEqual(Object.keys(hist).sort(), [good.promptId, bad.promptId].sort(), 'no replay');
  for (const job of [good, bad]) {
    assert.equal(hist[job.promptId].prompt[3].agy_job_id, job.id);
    assert.equal(hist[job.promptId].prompt[3].client_id, daemon.ws.getClientId());
  }
  assert.ok(hist[bad.promptId].status.messages.some(([event, data]) => event === 'execution_error' && data.prompt_id === bad.promptId));
  assert.equal(good.outputs.length, 1);
  const [{ filename, subfolder, type, localPath }] = good.outputs;
  const bytes = Buffer.from(await (await read('/view?' + new URLSearchParams({ filename, subfolder, type }))).arrayBuffer());
  assert.deepEqual(await readFile(localPath), bytes);
  assert.equal(bytes.readUInt32BE(16), 64);
  assert.equal(bytes.readUInt32BE(20), 48);
  assert.deepEqual(await (await read('/queue')).json(), { queue_running: [], queue_pending: [] });
  console.log(`PASS real ComfyUI ${stats.system.comfyui_version} CPU: two concurrent native submissions; 64×48 byte-matching output and independently bound LoadImage runtime failure; exactly two histories; empty queue; no notifications.`);
} finally {
  daemon?.stop();
  await rm(temp, { recursive: true, force: true });
}
