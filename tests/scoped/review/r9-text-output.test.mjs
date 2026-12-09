import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { executable, publishedTool } from '../integrated-map.mjs';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { JobEngine } from '../../../src/scoped/engine/index.ts';
import { Store } from '../../../src/scoped/engine/store.ts';
import { mock, until } from '../engine/mock.mjs';

const graph = JSON.parse(await readFile(new URL('../../../examples/01-local-smoke.api.json', import.meta.url)));
const bundle = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../../../', import.meta.url));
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
async function setup(t, beforeOpen) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r9-scoped-text-'));
  const legacy = path.join(home, 'legacy');
  const device = await mock({ objectInfo });
  let owner = new Broker(legacy);
  const client = new Broker(legacy);
  t.after(async () => {
    await Promise.allSettled([client.close(), owner.close()]);
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await owner.call('open_session', {});
  const studio = path.join(legacy, 'studios', sessionKey);
  async function restart() {
    await owner.close();
    owner = new Broker(legacy);
    await owner.call('ping', {});
  }
  if (beforeOpen) {
    await owner.call('connect', { sessionKey, url: device.base });
    await owner.close();
    await beforeOpen({ studio, sessionKey, device });
    await restart();
  }
  const call = (method, args = {}) => client.call(method, { sessionKey, ...args });
  await call('connect', { url: device.base });
  const { workflow } = await call('import_workflow', { name: 'R9 text-output smoke template', graph });
  const run = async idempotencyKey => (await call('run_workflow', { workflowId: workflow.id, idempotencyKey })).job;
  const view = (jobId, textView = {}) => call('get_job', { jobId, textView });
  return { home, legacy, device, client, sessionKey, studio, call, run, view, restart };
}

test('owned scoped executed/history yields bounded, explicit, local-only text; receipts and ordinary jobs stay text-free', { timeout: 12000 }, async t => {
  const f = await setup(t);
  await writeFile(path.join(f.studio, 'operator.json'), JSON.stringify({
    binding: 'existing-session', bindingId: 'a'.repeat(32), conversation: 'r9-text-fixture',
  }));
  await f.call('update_settings', { notificationMode: 'existing-session' });
  const job = await f.run('owned-text');
  const marker = 'R9 text fixture: line after Unicode';
  const nodeId = '2:preview.caption';
  const lines = ['A😀B', marker];
  f.device.event(job.promptId, 'executed', { node: nodeId, output: { text: lines } });
  const partial = await until(async () => {
    const r = await f.view(job.id);
    return r.textView.state === 'available' ? r : false;
  });
  assert.equal(partial.textView.catalogEvidence, 'retained_partial');
  assert.ok(!JSON.stringify(partial).includes(marker));

  const overflow = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [
    'caption:' + i, { text: i === 0 ? 'x'.repeat(8191) + '😀extra' : 'captured line ' + i },
  ]));
  // The normal history fallback works without an executed push for these
  // other nodes and still preserves the one verified WS observation.
  f.device.finish(job.promptId, { outputs: { [nodeId]: { text: lines }, ...overflow } });
  assert.equal((await f.call('wait_job', { jobId: job.id, timeoutMs: 3000 })).job.status, 'succeeded');
  const requests = [...f.device.requests];
  const list = await f.view(job.id, { kind: 'catalog', limit: 1 });
  assert.equal(list.textView.total, 20);
  assert.equal(list.textView.retentionStatus, 'known_evictions');
  assert.equal(list.textView.catalogEvidence, 'authoritative_terminal_history');
  assert.equal(list.textView.items[0].nodeId, nodeId);
  assert.ok(!JSON.stringify(list).includes(marker));
  const second = await f.view(job.id, { offset: list.textView.nextOffset, limit: 1, revision: list.textView.revision });
  assert.equal(second.textView.items[0].storedUnits, 8191);
  assert.equal(second.textView.items[0].completeness, 'truncated');

  const first = await f.view(job.id, { nodeId, limit: 2 });
  assert.equal(first.textView.text, 'A');
  const tail = await f.view(job.id, { kind: 'chunk', nodeId, offset: first.textView.nextOffset, revision: first.textView.revision });
  assert.equal(tail.textView.text, '😀B\n' + marker);
  assert.equal((await f.view(job.id, { nodeId, offset: 1 })).code, 'JOB_TEXT_REVISION_REQUIRED');
  assert.equal((await f.view(job.id, { nodeId, offset: 2, revision: first.textView.revision })).code, 'JOB_TEXT_INVALID_OFFSET');
  assert.equal((await f.view(job.id, { nodeId, revision: '0'.repeat(64) })).code, 'JOB_TEXT_REVISION_MISMATCH');
  assert.deepEqual(f.device.requests, requests, 'text directory and chunks do not access the device');

  const ordinary = await f.call('get_job', { jobId: job.id });
  assert.equal(ordinary.textView, undefined);
  assert.ok(!JSON.stringify(ordinary).includes(marker));
  const { sessionKey: another } = await f.client.call('open_session', {});
  await assert.rejects(f.client.call('get_job', { sessionKey: another, jobId: job.id, textView: {} }), /not found/i);
  const { notice } = await f.client.call('internal_take_notice', {}, AbortSignal.timeout(2000));
  assert.equal(notice.jobId, job.id);
  const receipt = await f.client.call('read_completion', { receipt: notice.receipt });
  assert.ok(!JSON.stringify({ notice, receipt }).includes(marker));
  assert.equal(receipt.job.id, job.id);
  assert.equal(f.device.posts.length, 1);

  let archiveReads = 0;
  const readText = Store.prototype.readText;
  Store.prototype.readText = function (id) { archiveReads++; return readText.call(this, id); };
  try {
    await f.restart();
    assert.equal((await f.call('snapshot')).jobTotal, 1);
    assert.equal(archiveReads, 0, 'cold workspace snapshots never read archived generated text');
    assert.equal((await f.view(job.id, { nodeId, revision: first.textView.revision })).textView.text, lines.join('\n'));
    assert.equal(archiveReads, 1);
  } finally {
    Store.prototype.readText = readText;
  }
  assert.deepEqual(f.device.requests, requests, 'archived text readback does not refresh device history');
});

test('untracked archives and unverified older history remain unknown, not empty, while exact terminal no-text history is empty', { timeout: 10000 }, async t => {
  const oldId = '00000000-0000-4000-8000-000000000505';
  const f = await setup(t, async ({ studio, sessionKey, device }) => {
    const store = await Store.open(path.join(studio, 'engine'), sessionKey);
    const stamp = 100;
    await store.initial({
      job: {
        id: oldId, promptId: oldId, scope: sessionKey, label: 'Old archive fixture',
        createdAt: stamp, updatedAt: stamp, finishedAt: stamp, status: 'succeeded',
        cachedNodes: [], outputs: [], hasPreview: false,
      },
      graph, signature: 'old archived no text state', server: device.base,
    });
  });
  const old = await f.view(oldId);
  assert.equal(old.textView.state, 'unknown');
  assert.equal(old.textView.total, 0);
  const noText = await f.run('known-empty');
  f.device.finish(noText.promptId);
  await f.call('wait_job', { jobId: noText.id, timeoutMs: 3000 });
  const empty = await f.view(noText.id);
  assert.equal(empty.textView.state, 'empty');
  assert.equal(empty.textView.catalogEvidence, 'authoritative_terminal_history');

  const missing = await f.run('old-omits-marker');
  f.device.finish(missing.promptId, { notify: false, outputs: { 2: { text: ['not attributable without marker'] } } });
  delete f.device.history.get(missing.promptId).prompt[3].agy_comfyui_job_id;
  f.device.event(missing.promptId, 'execution_success');
  await f.call('wait_job', { jobId: missing.id, timeoutMs: 3000 });
  const weak = await f.view(missing.id);
  assert.equal(weak.textView.state, 'unknown');
  assert.equal(weak.textView.catalogEvidence, 'unknown');
  assert.equal(weak.textView.total, 0);
  const absent = await f.view(missing.id, { nodeId: '2' });
  assert.equal(absent.code, 'JOB_TEXT_NODE_UNAVAILABLE');
  assert.equal(absent.reason, 'unknown');
  assert.equal(f.device.posts.length, 2);
});

test('WebSocket loss recovers each prompt’s terminal text under its own scoped job ID', { timeout: 10000 }, async t => {
  const f = await setup(t);
  const first = await f.run('one-prompt'), second = await f.run('other-prompt');
  const connection = (await f.call('snapshot')).connection;
  f.device.sockets.get(connection.clientId).terminate();
  f.device.finish(first.promptId, { notify: false, outputs: { 2: { text: ['one fixture result'] } } });
  f.device.finish(second.promptId, { notify: false, outputs: { 2: { text: ['other fixture result'] } } });
  const wait = job => f.call('wait_job', { jobId: job.id, timeoutMs: 4000 });
  const done = await Promise.all([wait(first), wait(second)]);
  assert.deepEqual(done.map(r => r.job.status), ['succeeded', 'succeeded']);
  assert.deepEqual(await Promise.all([first, second].map(async job => (await f.view(job.id, { nodeId: '2' })).textView.text)),
    ['one fixture result', 'other fixture result']);
  assert.ok(f.device.requests.includes('GET /history/' + first.promptId));
  assert.ok(f.device.requests.includes('GET /history/' + second.promptId));
  assert.equal(f.device.posts.length, 2);
});

test('a failed terminal text write releases its memory and reports only retained evidence', { timeout: 10000 }, async t => {
  const f = await setup(t);
  const job = await f.run('text-write-failure');
  const store = await Store.open(path.join(f.studio, 'engine'), f.sessionKey);
  const archive = path.join(store.dir, job.id + '.text.json'), previous = archive + '.previous';
  f.device.event(job.promptId, 'executed', { node: '2', output: { text: ['older partial fixture'] } });
  await until(async () => {
    const body = await store.readText(job.id);
    return body?.evidence === 'retained_partial';
  });
  // A directory in place of the target file makes the ordinary atomic rename
  // fail without changing permissions or intercepting runtime filesystem APIs.
  await rename(archive, previous);
  await mkdir(archive);
  f.device.finish(job.promptId, { outputs: { 2: { text: ['newer terminal fixture'] } } });
  assert.equal((await f.call('wait_job', { jobId: job.id, timeoutMs: 3000 })).job.status, 'succeeded');
  const afterFailure = await until(async () => {
    const r = await f.view(job.id);
    return r.textView.state === 'unknown' ? r : false;
  });
  assert.equal(afterFailure.status, 'succeeded');
  assert.equal(afterFailure.textView.catalogEvidence, 'unknown');
  assert.equal(afterFailure.textView.total, 0);
  await rmdir(archive);
  await rename(previous, archive);
  const recovered = await f.view(job.id);
  assert.equal(recovered.textView.catalogEvidence, 'retained_partial');
  const chunk = await f.view(job.id, { nodeId: '2' });
  assert.equal(chunk.textView.text, 'older partial fixture');
  assert.equal(chunk.status, 'succeeded');
  assert.equal(f.device.posts.length, 1);
});

test('concurrent engine shutdown waits for the same pending terminal text flush', { timeout: 8000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r9-text-shutdown-'));
  const device = await mock({ objectInfo });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const engine = await JobEngine.open({ baseUrl: device.base, dataDir: home });
  t.after(async () => {
    release.resolve();
    await engine.close();
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  const save = engine.store.save.bind(engine.store);
  engine.store.save = async record => {
    if (record.job.status === 'succeeded' && record.localText) {
      entered.resolve();
      await release.promise;
    }
    return save(record);
  };
  const job = await engine.run({ scope: 'test', workflow: graph });
  device.finish(job.promptId, { outputs: { 2: { text: ['completed fixture'] } } });
  await entered.promise;
  const first = engine.close(), second = engine.close();
  try {
    assert.equal(first, second, 'every caller receives the same close barrier');
    let resolved = false;
    void second.then(() => { resolved = true; });
    await Promise.resolve();
    assert.equal(resolved, false);
  } finally {
    release.resolve();
    await Promise.all([first, second]);
  }
  assert.equal((await engine.store.readText(job.id)).entries[0].text, 'completed fixture');
});

test('published MCP stdio reads text in explicit and linked scoped modes but not via receipt or another connection', { timeout: 15000 }, async t => {
  const f = await setup(t);
  const job = await f.run('stdio-bridge');
  const body = 'stdio scoped text fixture';
  f.device.finish(job.promptId, { outputs: { 2: { text: [body] } } });
  await f.call('wait_job', { jobId: job.id, timeoutMs: 3000 });
  const { receipt } = await f.call('create_receipt', { jobId: job.id });
  const clients = [];
  t.after(async () => Promise.allSettled(clients.map(client => client.close())));
  async function stdio() {
    const client = new Client({ name: 'scoped-r9-stdio-fixture', version: '1' });
    clients.push(client);
    const transport = new StdioClientTransport({
      command: process.execPath, args: [executable(bundle, 'server')], stderr: 'pipe',
      env: {
        HOME: f.home, USERPROFILE: f.home, LOCALAPPDATA: f.home, XDG_DATA_HOME: f.home,
        ...Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'TMP', 'TEMP', 'TMPDIR']
          .filter(k => process.env[k]).map(k => [k, process.env[k]])),
        AGY_COMFY_HOME: f.legacy, AGY_COMFYUI_PLUGIN_DATA: path.join(f.home, 'native'),
        AGY_COMFYUI_NATIVE_HOST: '', AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_PREFLIGHT: '1',
      },
    });
    let stderr = '';
    transport.stderr?.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
    try {
      await client.connect(transport);
    } catch (e) {
      throw Error('MCP fixture did not start: ' + stderr, { cause: e });
    }
    return client;
  }
  const shell = await stdio(), outsider = await stdio();
  const requests = [...f.device.requests];
  const raw = (client, key, args) => client.callTool({ name: publishedTool(key), arguments: args });
  const exact = { jobId: job.id, textView: { kind: 'chunk', nodeId: '2' } };
  const direct = await raw(shell, 'get_job', { sessionKey: f.sessionKey, ...exact });
  assert.equal(direct.isError, undefined);
  assert.equal(direct.structuredContent.textView.text, body);
  assert.equal(direct.structuredContent.job, undefined);
  assert.notEqual((await raw(shell, 'restore_legacy', { sessionKey: f.sessionKey, confirm: true })).isError, true);
  const linked = await raw(shell, 'get_job', exact);
  assert.notEqual(linked.isError, true);
  assert.equal(linked.structuredContent.textView.text, body);
  const invalid = await raw(shell, 'get_job', { ...exact, textView: { ...exact.textView, offset: 1 } });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.structuredContent.code, 'JOB_TEXT_REVISION_REQUIRED');
  assert.equal((await raw(outsider, 'get_job', exact)).isError, true);
  const exposed = await raw(outsider, 'read_completion', { receipt });
  assert.notEqual(exposed.isError, true);
  assert.ok(!JSON.stringify(exposed).includes(body));
  assert.equal((await raw(outsider, 'read_completion', { receipt, textView: exact.textView })).isError, true);
  assert.deepEqual(f.device.requests, requests);
});
