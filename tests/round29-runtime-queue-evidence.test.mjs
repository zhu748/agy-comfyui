import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ComfyClient } from '../src/comfyui/client.ts';
import { JobManager } from '../src/jobs/job-manager.ts';
import { Broker } from '../src/scoped/service/broker.ts';
import { PluginStore } from '../src/store/store.ts';
import { mock } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';
const graph = JSON.parse(await readFile(new URL('../examples/01-local-smoke.api.json', import.meta.url)));
const objectInfo = {
  EmptyImage: { input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
    output: ['IMAGE'], output_node: false, python_module: 'nodes' },
  SaveImage: { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    output: [], output_node: true, python_module: 'nodes' },
};
const json = { 'content-type': 'application/json' };

async function fixture(t, native, flags, nativeJobFields) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r29-queue-evidence-'));
  const opts = { objectInfo, ...flags };
  const device = await mock(opts);
  const local = new ComfyClient(device.base);
  let owner, peer, job, cancel, read, retry, clear;
  t.after(async () => {
    await Promise.allSettled([peer?.close(), owner?.close()]);
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  if (native) {
    const store = new PluginStore(home);
    await local.getSystemStats();
    const ack = await local.queuePrompt(graph, { clientId: 'r29-native', extraData: { agy_job_id: 'r29-job' } });
    job = {
      id: 'r29-job', promptId: ack.prompt_id, clientId: 'r29-native', comfyUrl: device.base,
      workflowName: 'native', mode: 'async', status: 'queued', outputs: [],
      createdAt: new Date().toISOString(), progress: { label: 'queued', isDeterminate: false, percent: null },
      ...nativeJobFields,
    };
    store.reserveNewJob(job);
    const jobs = new JobManager(store, local, new EventEmitter());
    cancel = () => jobs.cancelJobWithReceipt(job.id);
    clear = () => jobs.clearPendingQueueWithReceipt();
    read = () => store.getJob(job.id);
  } else {
    owner = new Broker(home);
    peer = new Broker(home);
    const { sessionKey } = await owner.call('open_session', {});
    const call = (method, args) => peer.call(method, { sessionKey, ...args });
    await call('connect', { url: device.base });
    const { workflow } = await call('import_workflow', { name: 'scoped cancellation reply fixture', graph });
    ({ job } = await call('run_workflow', { workflowId: workflow.id, idempotencyKey: 'r29-queue-evidence' }));
    cancel = () => call('cancel_job', { jobId: job.id });
    read = async () => (await call('get_job', { jobId: job.id })).job;
    retry = () => call('retry_job', { jobId: job.id, idempotencyKey: 'r29-not-proven' });
  }
  return { opts, device, job, cancel, read, retry, clear };
}

for (const { title, status, headers = json, body, legacy = false, invalidRead } of [
  {title:'targeted cancel accepts only a complete response', status:202, body:'{"cancelled":true}'},
  {title:'targeted cancel rejects a partial response', status:206, headers:{ ...json, 'content-range':'bytes 0-17/21' }, body:'{"cancelled":true}'},
  {title:'targeted cancel rejects a contradictory response', status:200, body:'{"cancelled":true,"error":"cancel failed"}'},
  {title:'targeted cancel rejects another prompt in the response', status:200, body:'{"cancelled":true,"prompt_id":"other"}'},
  {title:'legacy delete does not accept a JSON proxy error', status:200, body:'{"error":"proxy refused"}', legacy:true},
  {title:'legacy delete does not accept an HTML response', status:200, headers:{'content-type':'text/html'}, body:'{}', legacy:true},
  {title:'legacy delete does not accept a deferred response', status:202, body:'', legacy:true},
  {title:'pending cancel needs a complete history readback', status:202, body:'{}', legacy:true, invalidRead:'history'},
  {title:'pending cancel needs a complete queue readback', status:206, body:'{"queue_running":[],"queue_pending":[]}', legacy:true, invalidRead:'queue'},
]) for (const native of [false, true]) {
  test((native ? 'native ' : 'scoped ') + title, { timeout: 12000 }, async t => {
    const f = await fixture(t, native, { noTargetCancel: legacy });
    // Simulate a proxy whose response contradicts or obscures an upstream
    // mutation. The test device actually removes the row; later absence alone
    // must not let the agent incorrectly infer a verified cancellation.
    const reply = res => res.writeHead(status, headers).end(body);
    if (native && !legacy) f.device.queue.get(f.job.promptId).state = 'running';
    if (!invalidRead) f.opts.onCancelReply = (_route, _req, res) => {
      f.device.queue.delete(f.job.promptId);
      reply(res);
    };
    else if (invalidRead === 'history') f.opts.onHistory = (_pid, _req, res) => reply(res);
    else f.opts.onQueueSnapshot = (_q, _req, res) => {
      if (f.device.cancelRoutes.length) reply(res);
    };
    if (native) {
      const { receipt } = await f.cancel();
      assert.equal(receipt.requestStatus, invalidRead ? 'acknowledged' : 'unconfirmed');
      assert.notEqual(receipt.verificationStatus, 'confirmed');
      assert.equal((await f.read()).status, 'queued');
    } else {
      if (!invalidRead) await assert.rejects(f.cancel, /did not confirm.*no cancellation was retried/i);
      else assert.notEqual((await f.cancel()).job.status, 'cancelled');
      const job = await f.read();
      assert.notEqual(job.status, 'cancelled');
      if (!invalidRead) assert.equal(job.cancelRequested, undefined);
      await assert.rejects(f.retry, /仅对已失败或取消的工作流重试/);
    }
    assert.equal(f.device.queue.has(f.job.promptId), false);
    assert.equal(f.device.cancelRoutes.length, 1);
    assert.equal(f.device.cancelRoutes[0].route, legacy ? '/queue' : '/api/jobs/' + f.job.promptId + '/cancel');
    assert.equal(f.device.posts.length, 1);
    assert.ok(!f.device.requests.includes('POST /interrupt'));
  });
}

test('native cancellation with a broken acknowledgment uses exact interruption history once', async t => {
  const f = await fixture(t, true, {});
  const pid = f.job.promptId;
  f.device.queue.get(pid).state = 'running';
  f.opts.onCancelReply = (_route, _req, res) => {
    f.device.finish(pid, {status:'error',notify:false,outputs:{}});
    f.device.history.get(pid).status.messages = [['execution_interrupted', {prompt_id:pid}]];
    res.writeHead(202,json).end('{"cancelled":true}');
  };
  const { job, receipt } = await f.cancel();
  assert.equal(receipt.requestStatus,'unconfirmed');
  assert.equal(receipt.verificationStatus,'confirmed');
  assert.equal(receipt.reason,'target_terminal');
  assert.equal(job.status,'canceled');
  assert.equal(f.device.requests.filter(r=>r==='GET /history/'+pid).length,1);
  assert.equal(f.device.cancelRoutes.length,1);
});

for (const [status, body] of [[200, ''], [204, ''], [200, '{}']]) {
  test('scoped legacy exact delete recognizes a compatible complete acknowledgment ' + status + ' ' + body, async t => {
    const f = await fixture(t, false, { noTargetCancel: true,
      onCancelReply: (_route, _req, res) => res.writeHead(status).end(body),
    });
    assert.equal((await f.cancel()).job.status, 'cancelled');
    assert.deepEqual(f.device.cancelRoutes, [{ route:'/queue', body:{delete:[f.job.promptId]} }]);
    assert.equal(f.device.posts.length, 1);
    assert.ok(!f.device.requests.includes('POST /interrupt'));
  });
}

for (const action of ['cancel', 'clear']) {
  test('native ' + action + ' cannot seal a legacy stale pending record with an observed start', async t => {
    const startedAt = new Date().toISOString();
    const f = await fixture(t, true, {}, { startedAt });
    // A legacy readback already downgraded the local record; the proxy serves
    // the wrong pending row during preflight and omits it during readback.
    f.opts.onCancelReply = (_route, _req, res) => {
      f.device.queue.delete(f.job.promptId);
      res.writeHead(200).end();
    };
    const { receipt } = await f[action]();
    assert.equal(receipt.requestStatus, 'acknowledged');
    assert.equal(receipt.verificationStatus, 'inconclusive');
    assert.equal(receipt.reason, 'target_not_verified');
    const rec = await f.read();
    assert.equal(rec.status, 'queued', 'incomplete readback cannot seal a job as canceled');
    assert.equal(rec.startedAt, startedAt);
    assert.deepEqual(f.device.cancelRoutes.map(x => x.route), ['/queue']);
    assert.equal(f.device.posts.length, 1);
  });
}
