import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { mock, until } from '../engine/mock.mjs';

const graph = JSON.parse(await readFile(new URL('../../../examples/01-local-smoke.api.json', import.meta.url)));
const nodeCatalog = {
  EmptyImage: {
    input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
    output: ['IMAGE'], output_node: false, python_module: 'nodes',
  },
  SaveImage: {
    input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    output: [], output_node: true, python_module: 'nodes',
  },
};

test('reopened scoped HTTP diagnostics stay on the authorized endpoint without starting WS or enabling a run', { timeout: 12000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r11-http-readiness-'));
  let blocked = false, handshakes = 0;
  const device = await mock({ objectInfo: nodeCatalog, get blockWs() { handshakes++; return blocked; } });
  const other = await mock({ objectInfo: { UnrelatedNode: {} } });
  let owner = new Broker(home);
  const remote = new Broker(home);
  t.after(async () => {
    await Promise.allSettled([remote.close(), owner.close()]);
    await Promise.allSettled([device.stop(), other.stop()]);
    await rm(home, { recursive: true, force: true });
  });

  const { sessionKey } = await owner.call('open_session', {});
  const { sessionKey: otherKey } = await owner.call('open_session', {});
  await owner.call('connect', { sessionKey: otherKey, url: other.base });
  await owner.call('connect', { sessionKey, url: device.base });
  const { workflow } = await owner.call('import_workflow', { sessionKey, name: 'Pinned HTTP readiness', graph });
  const online = await until(async () => {
    const { connection } = await owner.call('snapshot', { sessionKey });
    return connection.queueRemaining === 0 ? connection : false;
  });
  blocked = true;
  device.sockets.get(online.clientId).terminate();
  await until(async () => !(await owner.call('snapshot', { sessionKey })).connection.connected);
  const offline = (await owner.call('system_info', { sessionKey })).connection;
  assert.equal(offline.queueRemaining, undefined, 'do not represent a previous socket count as a live queue');
  await owner.close();
  owner = new Broker(home);
  await owner.call('ping', {}); // ownership alone must not open a progress socket
  const scoped = (method, args = {}) => remote.call(method, { sessionKey, ...args });
  const previous = handshakes;
  const unrelated = [...other.requests];

  const info = await scoped('system_info');
  assert.equal(info.system.system.comfyui_version, 'fixture');
  assert.equal(info.connection.baseUrl, device.base);
  assert.equal(info.connection.ws, 'disconnected');
  assert.equal(info.connection.connected, false);
  const nodes = await scoped('list_nodes', { query: 'save' });
  assert.deepEqual(nodes.nodes, ['SaveImage']);
  assert.equal(nodes.total, 1);
  assert.ok((await scoped('list_nodes', { className: 'EmptyImage' })).nodes.EmptyImage);
  assert.deepEqual((await scoped('list_models', { folder: 'checkpoints' })).models, ['fixture.safetensors']);
  const checked = await scoped('validate_workflow', { workflowId: workflow.id });
  assert.equal(checked.valid, true);
  assert.equal(checked.liveValidated, true);
  assert.ok(checked.warnings.some(w => /HTTP.*WebSocket.*不代表可以提交/.test(w)));
  assert.equal(handshakes, previous, 'read-only HTTP paths must not start WS retries');
  assert.deepEqual(other.requests, unrelated, 'the linked second device is not consulted');
  assert.deepEqual(device.posts, []);

  const request = { workflowId: workflow.id, idempotencyKey: 'after-reconnect' };
  await assert.rejects(scoped('run_workflow', request), /WebSocket unavailable|Comfy WebSocket closed/i);
  assert.equal((await scoped('find_submission', { idempotencyKey: request.idempotencyKey })).found, false);
  assert.deepEqual(device.posts, []);
  assert.ok(handshakes > previous, 'only the explicit action attempts a mandatory progress connection');

  blocked = false;
  await scoped('connect');
  assert.notEqual((await scoped('validate_workflow', { workflowId: workflow.id })).warnings.some(w => /WebSocket/.test(w)), true);
  const { job } = await scoped('run_workflow', request);
  assert.equal(job.status, 'queued');
  assert.equal(device.posts.length, 1);
  assert.deepEqual(other.requests, unrelated);
});
