import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock, descriptor, until } from './scoped/engine/mock.mjs';

const root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../', import.meta.url));
const graph = JSON.parse(await readFile(path.join(root, 'examples/01-local-smoke.api.json')));
const objectInfo = {
  EmptyImage: { input: { required: { width:['INT'], height:['INT'], batch_size:['INT'], color:['INT'] } },
    output:['IMAGE'], python_module:'nodes' },
  SaveImage: { input: { required: { images:['IMAGE'], filename_prefix:['STRING'] } },
    output:[], output_node:true, python_module:'nodes' },
};
async function setup(t, options={}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agy-21-scoped-'));
  let clients = [];
  const device = await mock({objectInfo,...options});
  const env = {...process.env, HOME:dir, USERPROFILE:dir, AGY_COMFY_HOME:path.join(dir,'compat'),
    AGY_COMFYUI_DATA_DIR:path.join(dir,'native'), AGY_COMFYUI_PLUGIN_DATA:path.join(dir,'plugin'),
    AGY_COMFYUI_NO_POINTER:'1', AGY_COMFYUI_PREFLIGHT:'1', AGY_COMFYUI_NATIVE_HOST:''};
  let key, c;
  const closeClients = async () => { for (const c of clients.reverse()) await c.close(); clients = []; };
  t.after(async () => { await closeClients(); await device.stop(); await rm(dir,{recursive:true,force:true}); });
  async function start() {
    c = new Client({name:'scoped-receipts',version:'1'});
    await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'dist/mcp-server.mjs')],env,stderr:'pipe'}));
    clients.push(c);
  }
  const call = async (k, args={}) => {
    const r = await c.callTool({name:'comfyui_'+k,arguments:{...(key ? {sessionKey:key} : {}),...args}});
    if(r.isError) throw Error(r.content[0].text);
    return r.structuredContent;
  };
  await start(); key = (await call('open_session')).sessionKey;
  await call('connect',{url:device.base});
  const wf = (await call('import_workflow',{name:'Stock card',graph})).workflow;
  await start(); // new client goes through the other process's elected coordinator
  const run = async key => (await call('run_workflow',{workflowId:wf.id,idempotencyKey:key})).job;
  return {call,device,run,restart:async()=>{await closeClients();await start();}};
}

test('scoped retry identity binds exact parent, including concurrent and restarted public stdio callers', async t => {
  const {device,run,call,restart}=await setup(t);
  const [a,b]=await Promise.all([run('original-a'),run('original-b')]);
  for(const j of [a,b]){
    device.event(j.promptId,'execution_error',{node_id:'2',exception_type:'FixtureFailure'});
    assert.equal((await call('wait_job',{jobId:j.id,timeoutMs:1500})).job.status,'failed');
  }
  const retry=(j,key)=>call('retry_job',{jobId:j.id,idempotencyKey:key});
  await assert.rejects(retry(a,'original-a'),/幂等/);
  assert.equal(device.posts.length,2,'ordinary receipt is not a retry');
  const raced=await Promise.allSettled([retry(a,'one-retry'),retry(b,'one-retry')]);
  assert.equal(raced.filter(r=>r.status==='fulfilled').length,1);
  const i=raced.findIndex(r=>r.status==='fulfilled'), j=raced[i].value.job, source=[a,b][i];
  assert.equal(j.retryOfJobId,source.id);
  assert.notEqual(j.id,source.id);
  assert.equal(device.posts.length,3);
  assert.ok(!JSON.stringify(device.posts[2]).includes(source.id),'parent identity stays local');
  device.finish(j.promptId);
  assert.equal((await call('wait_job',{jobId:j.id,timeoutMs:1500})).job.status,'succeeded');
  await restart();
  const requests=device.requests.length;
  assert.equal((await retry(source,'one-retry')).job.id,j.id);
  await assert.rejects(retry([a,b][1-i],'one-retry'),/幂等/);
  await assert.rejects(run('one-retry'),/幂等/);
  assert.equal((await call('find_submission',{idempotencyKey:'one-retry'})).job.retryOfJobId,source.id);
  assert.equal(device.requests.length,requests,'reading the committed receipt does not contact the device');
});

test('scoped stdio attributes official progress_state only to verified prompt/node; malformed node events cannot create media', async t=>{
  const {device,run,call}=await setup(t);
  const j=await run('progress'), pid=j.promptId;
  const get=async()=>(await call('get_job',{jobId:j.id})).job;
  const row=(id,value=1,extra={})=>({node_id:id,prompt_id:pid,state:'running',value,max:8,...extra});
  device.event(pid,'progress_state',{nodes:{1:row('1'),2:row('2')}});
  device.event(pid,'progress_state',{nodes:{1:row('2'),2:row('2',2,{prompt_id:'another'})}});
  device.event(pid,'executed',{output:{images:[descriptor('unattributed.png')]}});
  // A valid current-node event follows on the same WS, acting as an ordering barrier.
  device.event(pid,'execution_cached',{nodes:['ordered-event']});
  await until(async()=>(await get()).cachedNodes.includes('ordered-event'));
  assert.equal((await get()).step,undefined); assert.deepEqual((await get()).outputs,[]);
  device.event(pid,'progress_state',{nodes:{1:row('1',3),2:row('2',8,{state:'finished'})}});
  await until(async()=>(await get()).step===3);
  assert.equal((await get()).nodePercent,38);
  device.event(pid,'progress',{value:7,max:8}); // cannot borrow node 1's identity
  device.event(pid,'progress_state',{nodes:{2:row('2',8,{state:'finished'}),1:row('1',8,{state:'finished'})}});
  device.event(pid,'execution_cached',{nodes:['still-running']});
  await until(async()=>(await get()).cachedNodes.includes('still-running'));
  assert.equal((await get()).step,3); assert.equal((await get()).status,'running');
  device.event(pid,'executed',{node:2,output:{images:[descriptor('correct.png')]}});
  await until(async()=>(await get()).outputs.length===1);
  assert.equal((await get()).outputs[0].nodeId,'2');
  assert.equal(device.posts.length,1);
});

test('scoped model inventory reports the full count and can page beyond 20,000 without returning oversized names', async t=>{
  const rows=Array.from({length:20004},(_,i)=>'model-'+i+'.safetensors');
  rows[20000]='x'.repeat(17000);
  const {device,call}=await setup(t,{checkpoints:rows});
  const page=await call('list_models',{folder:'checkpoints',offset:19999,limit:3});
  assert.equal(page.total,20004);
  assert.deepEqual(page.models,[rows[19999],rows[20001]]);
  assert.equal(page.omittedCount,1);
  const final=await call('list_models',{folder:'checkpoints',offset:page.nextOffset,limit:3});
  assert.deepEqual(final.models,rows.slice(20002));
  assert.equal(final.nextOffset,undefined);
  assert.equal(device.posts.length,0);
});
