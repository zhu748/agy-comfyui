import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ComfyClient, ComfyQueueMutationError } from '../src/comfyui/client.ts';
import { probeComfyEndpoint } from '../src/comfyui/discovery.ts';
import { createComfyMcpRuntime } from '../src/mcp/server.ts';
import { StudioContexts } from '../src/merged/context.ts';
import { PluginStore } from '../src/store/store.ts';
import { mock } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

test('explicit MCP job read confirms native queue stage and rank without overwriting newer or terminal evidence', { timeout: 10000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-r25-readback-'));
  const data = path.join(root, 'native');
  const legacy = path.join(root, 'legacy');
  const owner = {'antigravity.google/root_conversation_id':'r25-native-job-owner'};
  const environment = process.env.AGY_COMFY_HOME, hostMode = process.env.AGY_COMFYUI_NATIVE_HOST;
  process.env.AGY_COMFY_HOME = legacy;
  process.env.AGY_COMFYUI_NATIVE_HOST = '1';
  t.after(() => {
    if (environment === undefined) delete process.env.AGY_COMFY_HOME;
    else process.env.AGY_COMFY_HOME = environment;
    if (hostMode === undefined) delete process.env.AGY_COMFYUI_NATIVE_HOST;
    else process.env.AGY_COMFYUI_NATIVE_HOST = hostMode;
  });
  const scope = (await new StudioContexts(legacy, { nativeHost: true }).resolve({ _meta: owner })).contextId;
  const id = 'r25-native-job', pid = 'prompt-r25-native', clientId = 'client-r25';
  const ownRow = (priority, info = { client_id: clientId, agy_job_id: id }) => [priority, pid, {}, info];
  const unrelated = [4, 'z-other-prompt'];
  const pending = rows => ({ queue_running: [], queue_pending: rows });
  const running = rows => ({ queue_running: rows, queue_pending: [] });
  let latest = pending([ownRow(5), unrelated]);
  let gate;
  const backend = await mock({
    async onQueueSnapshot(response) {
      const view = latest;
      if (gate) { gate.requested.resolve(); await gate.release.promise; }
      Object.assign(response, view);
    },
  });
  const peer = new PluginStore(data);
  peer.updateSettings({ comfyUrl: backend.base, autoDetect: false });
  peer.reserveNewJob({
    id, promptId: pid, clientId, studioScope: scope, comfyUrl: backend.base,
    workflowName: 'Readback fixture', status: 'queued', mode: 'async', outputs: [],
    createdAt: new Date().toISOString(), progress: { label: 'waiting', percent: null, isDeterminate: false },
  });
  const runtime = createComfyMcpRuntime({ dataDir: data });
  const client = new Client({ name:'round25 readback fixture', version:'1' });
  const [local, server] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    gate?.release.resolve();
    await client.close();
    await runtime.shutdown();
    await backend.stop();
    await rm(root, { recursive:true, force:true });
  });
  await runtime.server.connect(server);
  await client.connect(local);
  let readback;
  const get = async (reconcile = true, jobId = id) => {
    const reply = await client.callTool({ name:'comfyui_get_job', arguments:{jobId,reconcile}, _meta:owner });
    assert.equal(reply.isError ?? false, false, reply.content[0]?.text);
    const body=reply.structuredContent ?? JSON.parse(reply.content[0].text);
    readback=body.readback;
    return body.job;
  };
  const pathToHistory = `GET /history/${pid}`;
  assert.equal((await get(false)).progress.queuePosition, undefined);
  assert.deepEqual(backend.requests, []);
  assert.equal((await get()).progress.queuePosition, 2);
  assert.deepEqual(backend.requests.splice(0), [pathToHistory, 'GET /queue']);
  latest = pending([[null, unrelated[1]], ownRow(5)]);
  assert.equal((await get()).progress.queuePosition, undefined, 'legacy malformed priority cannot retain a verified rank');
  latest = running([ownRow(5, { client_id:'different-client', agy_job_id:id })]);
  assert.equal((await get()).status, 'queued', 'explicit marker conflict is not the same job');
  latest = { queue_running: [ownRow(5)], queue_pending: [ownRow(6)] };
  assert.equal((await get()).status, 'queued', 'duplicate target is not a unique queue observation');
  latest = pending([]);
  assert.equal((await get()).status, 'queued', 'missing from both sources is not a terminal outcome');

  latest = running([ownRow(5)]);
  let job = await get();
  assert.equal(job.status, 'running');
  assert.equal(job.progress.queuePosition, 0);

  latest = pending([ownRow(5)]);
  gate = { requested: deferred(), release: deferred() };
  const updating = get();
  await gate.requested.promise;
  peer.syncIfModifiedExternally();
  const previous = peer.getJob(id);
  peer.saveJob({...previous,progress:{...previous.progress,label:'new peer progress', queuePosition:0, step:2, maxSteps:3,
    percent:67, isDeterminate:true, currentNodeId:'sample'}});
  gate.release.resolve();
  job = await updating;
  gate = undefined;
  assert.equal(job.status, 'running');
  assert.equal(job.progress.percent, 67, 'late queue response cannot rewind a newer live revision');
  assert.equal(readback.reason,'queue_snapshot_superseded');
  job = await get();
  assert.equal(readback.reason,'stale_pending_after_start');
  assert.equal(job.status, 'running');
  assert.equal(job.progress.queuePosition, 0);
  assert.equal(job.progress.step, 2);
  assert.equal(job.progress.percent, 67, 'a repeated stale pending row is not fresh proof that the running sampler restarted');

  const older = { ...previous, id:'older-job', promptId:'older-prompt', comfyUrl:undefined, status:'queued' };
  peer.reserveNewJob(older);
  latest = running([[1,older.promptId]]);
  assert.equal((await get(true,older.id)).status, 'queued', 'a legacy inferred URL cannot identify a bare current queue row');

  backend.history.set(pid, {
    prompt: ownRow(5), status: { completed:true, status_str:'success' }, outputs:{'2':{text:['terminal evidence']}},
  });
  backend.requests.length = 0;
  job = await get();
  assert.equal(job.status, 'completed');
  assert.deepEqual(backend.requests, [pathToHistory], 'terminal history wins without a second device read');
  assert.equal((await get()).status, 'completed');
  assert.deepEqual(backend.requests, [pathToHistory], 'normal terminal reads do not poll');
  assert.equal(backend.posts.length, 0, 'readback never sends a generation');
});

async function mounted(t, options = {}) {
  const requests = [];
  const device = createServer(async (req, res) => {
    const { url, method } = req;
    requests.push(`${method} ${url}`);
    if (method === 'GET' && url === '/mount/api/system_stats' && !options.queueOnly)
      return res.writeHead(200, { 'content-type':'application/json' }).end(JSON.stringify({system:{comfyui_version:'fixture'},devices:[]}));
    if (method === 'GET' && url === '/mount/api/queue')
      return res.writeHead(200, { 'content-type':'application/json' }).end('{"queue_pending":[],"queue_running":[]}');
    if (method === 'POST' && url === '/mount/api/prompt') {
      const parts = [];
      for await (const part of req) parts.push(part);
      const payload = JSON.parse(Buffer.concat(parts));
      return res.writeHead(options.reject ? 405 : 200, { 'content-type':'application/json' })
        .end(JSON.stringify({ prompt_id:payload.prompt_id, number:42 }));
    }
    if (method === 'POST' && url === '/mount/api/queue')
      return res.writeHead(200, { 'content-type':'application/xhtml+xml; charset=utf-8' }).end('<html />');
    const status = options.unauthorized ? 401 : 405;
    return res.writeHead(status).end();
  });
  await new Promise(resolve => device.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { device.close(resolve); device.closeAllConnections(); }));
  return { endpoint:`http://127.0.0.1:${device.address().port}/mount`, requests };
}

for (const queueOnly of [false,true]) {
  test(`mounted client negotiates read-only around HTTP 405 and dispatches only once (queueOnly=${queueOnly})`, async t => {
    const { endpoint, requests } = await mounted(t, { queueOnly, reject:queueOnly });
    assert.equal((await probeComfyEndpoint(endpoint)).reachable, true);
    requests.length = 0;
    const client = new ComfyClient(endpoint);
    const send = client.queuePrompt({}, { promptId:'single-prompt',clientId:'owner' });
    if (queueOnly) await assert.rejects(send, e => e.status === 405);
    else assert.equal((await send).prompt_id, 'single-prompt');
    assert.deepEqual(requests, [
      'GET /mount/system_stats','GET /mount/api/system_stats',
      ...(queueOnly ? ['GET /mount/queue','GET /mount/api/queue'] : []),
      'POST /mount/api/prompt',
    ]);
    if (!queueOnly)
      await assert.rejects(client.clearPendingQueue(), e => e instanceof ComfyQueueMutationError &&
        e.requestStatus === 'unconfirmed', 'XHTML proxy pages are not empty queue ACKs');
  });
}

test('an authorization-related root response does not cause mount fallback or send a write', async t => {
  const { endpoint, requests } = await mounted(t, { unauthorized:true });
  const client = new ComfyClient(endpoint);
  await assert.rejects(client.queuePrompt({}, { promptId:'never-post',clientId:'owner' }), e => e.status === 401);
  assert.deepEqual(requests, ['GET /mount/system_stats','GET /mount/queue']);
});
