import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PluginStore } from '../src/store/store.ts';
import { descriptor, mock, snooze } from './scoped/engine/mock.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const entry = process.env.AGY_R23_RUNTIME_ENTRY ?? path.join(process.env.AGY_BUNDLE_DIR ?? repo, 'dist/mcp-server.mjs');
const graph = {
  '1':{class_type:'EmptyImage',inputs:{width:64,height:64,batch_size:1,color:0}},
  '2':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'safe-fixture'}},
};
const objectInfo = {
  EmptyImage:{output:['IMAGE'],input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},python_module:'nodes'},
  SaveImage:{output_node:true,output:[],input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},python_module:'nodes'},
};
const owner = { 'antigravity.google/root_conversation_id':'round23-runtime-owner' };
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve=r; });
  return {promise,resolve};
}

async function fixture(t, options = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(),'agy-runtime-r23-'));
  const dir = path.join(home,'data');
  const device = await mock({ objectInfo, ...options });
  const env = {...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'legacy'),
    AGY_COMFYUI_DATA_DIR:dir,AGY_COMFYUI_PLUGIN_DATA:path.join(home,'plugin'),
    AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_NATIVE_HOST:'1'};
  let c;
  const open = async () => {
    c = new Client({name:'native-terminal-readback',version:'1'});
    await c.connect(new StdioClientTransport({command:process.execPath,cwd:repo,
      args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],env,stderr:'pipe'}));
  };
  t.after(async () => { await c?.close(); await device.stop(); await rm(home,{recursive:true,force:true}); });
  await open();
  const raw = (name, arguments_, _meta = owner) => c.callTool(
    { name:'comfyui_'+name, arguments:arguments_, _meta },undefined,{timeout:8000});
  const payload = r => r.structuredContent ?? JSON.parse(r.content[0].text);
  const call = async (name, args) => {
    const r = await raw(name,args);
    assert.ok(!r.isError,r.content?.[0]?.text);
    return payload(r);
  };
  await call('connect',{url:device.base});
  const run = async idempotencyKey => (await call('run_workflow',{workflowJson:graph,mode:'async',idempotencyKey})).job;
  const restart = async () => { await c.close(); await open(); };
  const read = async (id,reconcile=false) => (await call('get_job',{jobId:id,reconcile})).job;
  const historyReads = pid => device.requests.filter(row => row === 'GET /history/'+pid).length;
  return {device,call,raw,payload,run,restart,read,dir,historyReads};
}

for (const [outcome,event] of [['failed','execution_error'],['canceled','execution_interrupted']]) {
  test(`native ${outcome}: explicit exact terminal output readback survives restart without altering outcome`, async t => {
    const {device,raw,payload,run,restart,read,dir,historyReads} = await fixture(t);
    const job = await run(outcome),id=job.id,pid=job.promptId;
    const earlier = descriptor('earlier-output.png');
    device.event(pid,'executed',{node:'2',output:{images:[earlier],text:['seen in WS']}});
    device.event(pid,event,{node_id:'2',exception_type:'FixtureError',exception_message:'terminal reason'});
    const original = payload(await raw('wait_job',{jobId:id,timeoutSec:2})).job;
    assert.equal(original.status,outcome);
    assert.deepEqual(original.outputs,[]);
    assert.equal(original.textOutputs[0].text,'seen in WS');
    await restart();
    const audit = new PluginStore(dir);
    const saved = audit.getJob(id);
    const wakeups = audit.listPendingWakeups();
    const revision = saved.revision;
    const count = historyReads(pid);
    assert.deepEqual((await read(id)).outputs,[]);
    const foreign = await raw('get_job',{jobId:id,reconcile:true},{...owner,
      'antigravity.google/root_conversation_id':'round23-unrelated'});
    assert.equal(foreign.isError,true);
    assert.equal(historyReads(pid),count,'ordinary and unauthorized requests never fetch history');
    assert.deepEqual((await read(id,true)).outputs,[]);
    device.finish(pid,{notify:false,status:'error',outputs:{}});
    const row=device.history.get(pid),data=row.prompt[3];
    const marker=data.agy_job_id;
    assert.equal(marker,id);
    row.status.messages=[[event,{prompt_id:pid}]];
    assert.deepEqual((await read(id,true)).outputs,[],'missing WS-observed media node is not final output evidence');
    row.outputs={2:{images:[earlier,
      {...descriptor('input.png'),type:'input'},{...descriptor('preview.png'),type:'temp'}],
      text:['seen in WS']},3:{text:['late device text']}};
    delete data.agy_job_id;
    assert.deepEqual((await read(id,true)).outputs,[],'an exact prompt and client alone do not authorize enrichment');
    data.agy_job_id=marker;
    row.status.messages=[[event,{prompt_id:'other-prompt'}]];
    assert.deepEqual((await read(id,true)).outputs,[],'terminal payload contradicts the exact history key');
    row.status={status_str:'success',completed:true,messages:[['execution_success',{prompt_id:pid}]]};
    assert.deepEqual((await read(id,true)).outputs,[],'a terminal outcome conflict cannot add outputs');
    row.status={status_str:'error',completed:false,messages:[[event,{prompt_id:pid}]]};
    const recovered=await read(id,true);
    assert.deepEqual(recovered.outputs.map(o=>o.filename),[earlier.filename]);
    assert.equal(original.pendingTerminalOutputs,true);
    assert.equal(recovered.pendingTerminalOutputs,undefined);
    assert.equal(recovered.outputs[0].localPath,undefined,'explicit readback does not download or archive device media');
    assert.equal(recovered.status,original.status);
    assert.deepEqual(recovered.error,original.error);
    assert.deepEqual(recovered.progress,original.progress);
    assert.deepEqual(recovered.textOutputs.map(n=>n.text),['seen in WS','late device text']);
    assert.equal(device.requests.some(row=>row==='GET /view'),false);
    audit.syncIfModifiedExternally();
    assert.ok(audit.getJob(id).revision>revision);
    assert.deepEqual(audit.listPendingWakeups(),wakeups,'readback does not enqueue another terminal notification');
    assert.equal(audit.getAsset(recovered.outputs[0].id)?.jobId,id);
    await restart();
    const historyAfter=historyReads(pid);
    assert.deepEqual((await read(id,true)).outputs,recovered.outputs);
    assert.equal(historyReads(pid),historyAfter,'an accepted snapshot is durable and needs no further history reads');
    assert.equal(device.wirePrompts.length,1);
  });
}

test('native history does not finalize an active job on contradictory terminal evidence', async t => {
  const {device,run,read}=await fixture(t);
  const job=await run('contradiction'),id=job.id,pid=job.promptId;
  device.finish(pid,{notify:false,status:'error',outputs:{}});
  const row=device.history.get(pid);
  row.status.messages=[['execution_interrupted',{prompt_id:'other-job'}]];
  assert.equal((await read(id,true)).status,'queued');
  row.status.messages=[['execution_error',{prompt_id:pid,exception_message:'actual error'}],
    ['execution_success',{prompt_id:pid}]];
  assert.equal((await read(id,true)).status,'queued');
  row.status.messages.pop();
  assert.equal((await read(id,true)).status,'failed');
  assert.equal(device.wirePrompts.length,1);
});

test('a native local prompt rejection is not represented as a device execution with missing outputs',async t=>{
  const {device,raw,payload,read,historyReads}=await fixture(t,{badPrompt:true});
  const rejected=await raw('run_workflow',{workflowJson:graph,mode:'async',idempotencyKey:'rejected'});
  assert.equal(rejected.isError,true);
  const job=payload(rejected).job;
  assert.equal(job.status,'failed');
  const count=historyReads(job.promptId);
  assert.deepEqual((await read(job.id,true)).outputs,[]);
  assert.equal(historyReads(job.promptId),count);
  assert.equal(device.wirePrompts.length,1);
});

test('terminal readbacks coalesce; a device switch discards a late exact snapshot',{timeout:8000},async t=>{
  const release=deferred(), reached=deferred();
  let hold=false;
  t.after(()=>release.resolve());
  const {device,call,raw,run,read,historyReads}=await fixture(t,{async onHistory(){
    if(!hold)return;
    reached.resolve();
    await release.promise;
  }});
  const other=await mock({objectInfo});
  t.after(()=>other.stop());
  const job=await run('switch'),id=job.id,pid=job.promptId;
  const earlier=descriptor('old-device.png');
  device.event(pid,'execution_error',{exception_type:'FixtureError',exception_message:'terminal reason'});
  await raw('wait_job',{jobId:id,timeoutSec:2});
  device.finish(pid,{notify:false,status:'error',outputs:{2:{images:[earlier]}}});
  hold=true;
  const before=historyReads(pid);
  const first=read(id,true);
  assert.equal(await Promise.race([reached.promise.then(()=>true),first.then(()=>false)]),true,
    'an unresolved terminal output should read the specific device history');
  const second=read(id,true);
  // Keep both call requests outstanding while the actual HTTP route is blocked.
  await snooze(80);
  assert.equal(historyReads(pid),before+1);
  await call('connect',{url:other.base});
  release.resolve();
  assert.deepEqual((await first).outputs,[]);
  assert.deepEqual((await second).outputs,[]);
  assert.equal((await read(id)).pendingTerminalOutputs,true);
  await call('connect',{url:device.base});
  assert.deepEqual((await read(id,true)).outputs.map(o=>o.filename),[earlier.filename]);
  assert.equal(device.wirePrompts.length,1);
  assert.equal(other.wirePrompts.length,0);
});
