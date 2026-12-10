import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock, until } from './scoped/engine/mock.mjs';

const root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../', import.meta.url));
const graph = JSON.parse(await readFile(path.join(root, 'examples/01-local-smoke.api.json')));
const objectInfo = {
  EmptyImage: { input: { required: { width:['INT'], height:['INT'], batch_size:['INT'], color:['INT'] } }, output:['IMAGE'] },
  SaveImage: { input: { required: { images:['IMAGE'], filename_prefix:['STRING'] } }, output:[], output_node:true },
};
async function setup(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'agy-fresh24-scope-'));
  // The fixture represents an older backend or proxy whose queue is stale
  // even after prompt-specific progress reached the already verified WS.
  const device = await mock({ objectInfo, noTargetCancel: true });
  const client = new Client({ name:'scoped-running-evidence', version:'1' });
  t.after(async () => {
    await client.close(); await device.stop(); await rm(home, { recursive:true, force:true });
  });
  await client.connect(new StdioClientTransport({ command:process.execPath, args:[path.join(root,'dist/mcp-server.mjs')], env:{
    ...process.env, HOME:home, USERPROFILE:home, AGY_COMFY_HOME:path.join(home,'scoped'),
    AGY_COMFYUI_DATA_DIR:path.join(home,'native'), AGY_COMFYUI_PLUGIN_DATA:path.join(home,'plugin'),
    AGY_COMFYUI_NO_POINTER:'1', AGY_COMFYUI_PREFLIGHT:'1', AGY_COMFYUI_NATIVE_HOST:'',
  }}));
  let sessionKey;
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name:'comfyui_'+name, arguments:{ ...(sessionKey && { sessionKey }), ...args } });
    if (result.isError) throw Error(result.content[0].text);
    return result.structuredContent;
  };
  ({ sessionKey } = await call('open_session'));
  await call('connect', { url:device.base });
  const { workflow } = await call('import_workflow', { name:'Scoped running evidence fixture', graph });
  const run = async key => (await call('run_workflow', { workflowId:workflow.id, idempotencyKey:key })).job;
  return { device, call, run };
}

test('scoped reconnect does not demote verified execution evidence to stale pending queue state', async t => {
  const { device, call, run } = await setup(t);
  const job = await run('reconcile');
  // Send progress (not execution_start, which updates the mock queue).
  device.event(job.promptId, 'progress', { node:'1', value:2, max:8 });
  const get = async () => (await call('get_job', { jobId:job.id })).job;
  const running = await until(async () => { const j = await get(); return j.status === 'running' && j; });
  const reads = device.requests.filter(r => r === 'GET /queue').length;
  await call('connect');
  assert.ok(device.requests.filter(r => r === 'GET /queue').length > reads, 'connect must really reconcile');
  const after = await get();
  assert.equal(after.status, 'running');
  assert.equal(after.startedAt, running.startedAt);
  assert.equal(after.nodePercent, 25);
  assert.equal(device.posts.length, 1);
  const stale = device.queue.get(job.promptId);
  device.finish(job.promptId, { notify:false });
  device.queue.set(job.promptId, stale);
  await call('connect');
  assert.equal((await get()).status, 'succeeded', 'exact terminal history can supersede stale pending');
});

test('scoped cancellation never falls back to legacy queue deletion after verified running progress', async t => {
  const { device, call, run } = await setup(t);
  const job = await run('cancel-running');
  device.event(job.promptId, 'progress', { node:'1', value:1, max:8 });
  const get = async () => (await call('get_job', { jobId:job.id })).job;
  await until(async () => (await get()).status === 'running');
  await assert.rejects(call('cancel_job', { jobId:job.id }), /no confirmed per-job interrupt API/i);
  assert.equal(device.requests.filter(r => r === 'POST /api/jobs/' + job.promptId + '/cancel').length, 1);
  assert.deepEqual(device.cancelRoutes, []);
  assert.equal((await get()).cancelRequested, undefined);
  assert.equal((await get()).status, 'running');

  // An independently verified, genuinely pending job still has safe legacy removal.
  const queued = await run('cancel-queued');
  assert.equal((await call('cancel_job', { jobId:queued.id })).job.status, 'cancelled');
  assert.deepEqual(device.cancelRoutes, [{ route:'/queue', body:{ delete:[queued.promptId] } }]);
  assert.equal(device.posts.length, 2);
});
