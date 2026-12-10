import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { descriptor, mock, snooze } from './scoped/engine/mock.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const graph = JSON.parse(await readFile(join(root,'examples/01-local-smoke.api.json'),'utf8'));
const objectInfo = {
  EmptyImage: { python_module:'nodes', input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}}, output:['IMAGE'] },
  SaveImage: { python_module:'nodes', input:{required:{images:['IMAGE'],filename_prefix:['STRING']}}, output:[], output_node:true },
};

async function setup(t,deviceOptions={}) {
  const home=await mkdtemp(join(tmpdir(),'agy-fresh22-job-readback-'));
  const device=await mock({objectInfo,...deviceOptions});
  const client=new Client({name:'reviewed native readback',version:'1'});
  t.after(async()=>{
    await client.close().catch(()=>{});
    await device.stop();
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});
  });
  const transport=new StdioClientTransport({
    command:process.execPath, cwd:root,
    args:[process.env.AGY_FRESH22_MCP_ENTRY??join(root,'dist/mcp-server.mjs')],
    stderr:'pipe',
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:join(home,'legacy'),
      AGY_COMFYUI_DATA_DIR:join(home,'active'),AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'},
  });
  transport.stderr?.resume();
  await client.connect(transport);
  const call=async(name,args={},opts={},owner='readback-owner')=>{
    const r=await client.callTool({name:'comfyui_'+name,arguments:args,
      _meta:{'antigravity.google/root_conversation_id':owner}},undefined,{timeout:7000,...opts});
    assert.equal(!!r.isError,false,r.content[0]?.text);
    return r.structuredContent??JSON.parse(r.content[0]?.text);
  };
  const connect=url=>call('connect',{url,autoDetect:false});
  await connect(device.base);
  const submit=async key=>(await call('run_workflow',{workflowJson:graph,mode:'async',idempotencyKey:key})).job;
  return {device,connect,submit,call,client};
}

test('get_job distinguishes local data, an observed queue stage, missing prompt evidence, and read failure', {timeout:15000}, async t=>{
  let offline=false;
  const {device,submit,call,client}=await setup(t,{onHistory(){if(offline)throw Error('fixture offline');}});
  const {jobId:id,promptId}=await submit('evidence').then(j=>({jobId:j.id,promptId:j.promptId}));
  const observed = (source,observedStatus)=>({status:'observed',source,endpoint:device.base,observedStatus});
  const current = await call('get_job',{jobId:id});
  assert.equal(current.readback,undefined,'default read does not promise device evidence');
  const tool=(await client.listTools()).tools.find(x=>x.name==='comfyui_get_job');
  assert.match(tool.description,/readback.status/);
  const earlyRead=await call('get_job',{jobId:id,reconcile:true});
  assert.deepEqual(earlyRead.readback,observed('device_queue','queued'));
  // No WS event: a fresh queue snapshot can still identify this exact job as running.
  device.queue.get(promptId).state='running';
  const running=await call('get_job',{jobId:id,reconcile:true});
  assert.equal(running.job.status,'running');
  assert.deepEqual(running.readback,observed('device_queue','running'));
  device.queue.delete(promptId);
  const missing=await call('get_job',{jobId:id,reconcile:true});
  assert.equal(missing.job.status,'running','absence is not cancellation or terminal history');
  assert.deepEqual(missing.readback,{status:'inconclusive',reason:'prompt_not_observed',endpoint:device.base});
  offline=true;
  const failed=await call('get_job',{jobId:id,reconcile:true});
  assert.deepEqual(failed.readback,{status:'unavailable',reason:'device_read_failed',endpoint:device.base});
  assert.equal(failed.job.status,'running');
  const textOnly=await call('get_job',{jobId:id,textView:{kind:'catalog'}});
  assert.equal(textOnly.readback,undefined);
  assert.equal(device.posts.length,1,'the read tools never replay a generation');
  assert.deepEqual(device.cancelRoutes,[]);
});

test('get_job rechecks late terminal outputs on the original device only', {timeout:15000}, async t=>{
  const {device,connect,submit,call}=await setup(t);
  const other=await mock({objectInfo});
  t.after(()=>other.stop());
  const {id,promptId}=await submit('late');
  device.finish(promptId,{notify:false,status:'error',outputs:{2:{images:null}}});
  const first=await call('get_job',{jobId:id,reconcile:true});
  assert.deepEqual(first.readback,{status:'observed',source:'device_history',endpoint:device.base,observedStatus:'failed'});
  assert.equal(first.job.status,'failed');
  assert.equal(first.job.pendingTerminalOutputs,true);
  const still=await call('get_job',{jobId:id,reconcile:true});
  assert.deepEqual(still.readback,{status:'inconclusive',reason:'terminal_outputs_not_verified',endpoint:device.base});
  const before=device.requests.length;
  await connect(other.base);
  const wrong=await call('get_job',{jobId:id,reconcile:true});
  assert.deepEqual(wrong.readback,{status:'not_checked',reason:'original_device_not_selected',endpoint:other.base});
  assert.equal(device.requests.length,before);
  assert.ok(!other.requests.some(r=>r.includes('/history/')));
  await connect(device.base);
  device.history.get(promptId).outputs[2].images=[descriptor('original-partial.png')];
  const recovered=await call('get_job',{jobId:id,reconcile:true});
  assert.equal(recovered.job.status,'failed','late outputs never turn the job into a success');
  assert.equal(recovered.job.pendingTerminalOutputs,undefined);
  assert.deepEqual(recovered.job.outputs.map(row=>row.filename),['original-partial.png']);
  assert.deepEqual(recovered.readback,{status:'observed',source:'device_history',endpoint:device.base,observedStatus:'failed'});
  const final=await call('get_job',{jobId:id,reconcile:true});
  assert.deepEqual(final.readback,{status:'not_checked',reason:'archived_terminal',endpoint:device.base});
  assert.equal(device.posts.length,1);
  assert.equal(other.posts.length,0);
});

test('stdio cancellation releases the exact HTTP probe without committing its unseen history', {timeout:15000}, async t=>{
  const reached=Promise.withResolvers(), closed=Promise.withResolvers(), release=Promise.withResolvers();
  let blocked=false;
  const {device,submit,call}=await setup(t,{async onHistory(_id,_req,res){
    if(blocked)return;
    blocked=true;
    res.once('close',closed.resolve);
    reached.resolve();
    await release.promise;
  }});
  const {id,promptId}=await submit('canceled-read');
  device.finish(promptId,{notify:false,outputs:{}});
  const ctl=new AbortController();
  const waiting=call('get_job',{jobId:id,reconcile:true},{signal:ctl.signal});
  void waiting.catch(()=>{});
  try{
    await reached.promise;
    ctl.abort(new Error('agent withdrew its read'));
    await assert.rejects(waiting,/withdrew/);
    const timeout=AbortSignal.timeout(2000);
    await Promise.race([closed.promise,new Promise((_,reject)=>{
      timeout.addEventListener('abort',()=>reject(Error('device HTTP probe did not close on withdrawal')),{once:true});
    })]);
  }finally{release.resolve();}
  assert.equal((await call('get_job',{jobId:id})).job.status,'queued');
  const done=await call('get_job',{jobId:id,reconcile:true});
  assert.equal(done.readback.source,'device_history');
  assert.equal(done.job.status,'completed');
  assert.equal(device.posts.length,1);
});

test('terminal readback coalesces identical device probes and aborts only for its last departing reader', {timeout:15000}, async t=>{
  const { createComfyMcpRuntime }=await import('../src/mcp/server.ts');
  const { InMemoryTransport }=await import('@modelcontextprotocol/sdk/inMemory.js');
  const home=await mkdtemp(join(tmpdir(),'agy-fresh22-terminal-read-'));
  let held;
  const device=await mock({objectInfo,async onHistory(_id,_req,res){
    const gate=held;
    if(!gate)return;
    gate.calls++;
    res.once('close',gate.closed.resolve);
    gate.reached.resolve();
    await gate.release.promise;
  }});
  const runtime=createComfyMcpRuntime({dataDir:home});
  const client=new Client({name:'reviewed shared readback',version:'1'});
  const [wire,serverWire]=InMemoryTransport.createLinkedPair();
  t.after(async()=>{
    held?.release.resolve();
    await client.close().catch(()=>{});
    await runtime.shutdown();
    await device.stop();
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});
  });
  await runtime.server.connect(serverWire);
  await client.connect(wire);
  const call=async(name,args={},opts={})=>{
    const r=await client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:8000,...opts});
    assert.equal(!!r.isError,false,r.content[0]?.text);
    return r.structuredContent??JSON.parse(r.content[0]?.text);
  };
  await call('connect',{url:device.base,autoDetect:false});
  const {job}=await call('run_workflow',{workflowJson:graph,idempotencyKey:'shared',mode:'async'});
  device.finish(job.promptId,{notify:false,status:'error',outputs:{2:{images:null}}});
  assert.equal((await call('get_job',{jobId:job.id,reconcile:true})).job.pendingTerminalOutputs,true);
  const original=runtime.jobManager.reconcileJobReadback.bind(runtime.jobManager);
  let readers=0;
  const joined=Promise.withResolvers();
  runtime.jobManager.reconcileJobReadback=(...args)=>{
    const answer=original(...args);
    if(++readers===2)joined.resolve();
    return answer;
  };
  const hold=()=>({calls:0,reached:Promise.withResolvers(),closed:Promise.withResolvers(),release:Promise.withResolvers()});
  held=hold();
  const ctl=new AbortController();
  const read=params=>call('get_job',{jobId:job.id,reconcile:true},params);
  const first=read({signal:ctl.signal});
  void first.catch(()=>{});
  const second=read();
  await Promise.all([held.reached.promise,joined.promise]);
  ctl.abort();
  await assert.rejects(first);
  assert.equal(held.calls,1);
  held.release.resolve();
  assert.equal((await second).readback.reason,'terminal_outputs_not_verified','one caller cannot abort its peer');
  assert.equal(held.calls,1);
  // Without a surviving peer, the HTTP connection must close before the
  // fixture releases history. Any later intentional recheck gets a fresh read.
  held=hold();
  const lone=new AbortController();
  const pending=read({signal:lone.signal});
  void pending.catch(()=>{});
  await held.reached.promise;
  lone.abort();
  await assert.rejects(pending);
  try{
    const timeout=AbortSignal.timeout(2000);
    await Promise.race([held.closed.promise,new Promise((_,reject)=>{
      timeout.addEventListener('abort',()=>reject(Error('last reader did not release shared HTTP probe')),{once:true});
    })]);
  }finally{held.release.resolve();}
  held=undefined;
  device.history.get(job.promptId).outputs[2].images=[descriptor('shared-partial.png')];
  const fresh=await read();
  assert.equal(fresh.readback.status,'observed');
  assert.equal(fresh.job.outputs[0].filename,'shared-partial.png');
  assert.equal(device.posts.length,1);
});

test('native get_job never promotes a queue snapshot superseded by newer socket evidence', {timeout:15000}, async t=>{
  let gate;
  const {device,submit,call}=await setup(t,{async onQueueSnapshot(queue){
    const current=gate;
    if (!current || !queue[current.field].some(row=>row[1]===current.promptId)) return;
    current.reached.resolve();
    await current.release.promise;
  }});
  const waitForLocal=async(id,status)=>{
    for(let i=0;i<50;i++){
      if ((await call('get_job',{jobId:id})).job.status===status) return;
      await snooze(20);
    }
    assert.fail('Local job did not reach '+status);
  };
  for (const field of ['queue_pending','queue_running']) {
    const {id,promptId}=await submit('stale-'+field);
    // In one case the stale snapshot would be a no-op over the old local
    // row; in the other it would try to change that row to running.
    if (field==='queue_running') device.queue.get(promptId).state='running';
    const current={field,promptId,reached:Promise.withResolvers(),release:Promise.withResolvers()};
    gate=current;
    let reading;
    try{
      reading=call('get_job',{jobId:id,reconcile:true});
      void reading.catch(()=>{});
      await current.reached.promise;
      device.finish(promptId,{notify:false,status:'error',outputs:{}});
      device.event(promptId,'execution_error',{exception_message:'newer socket evidence'});
      await waitForLocal(id,'failed');
    }finally{
      gate=undefined;
      current.release.resolve();
    }
    const answer=await reading;
    assert.equal(answer.job.status,'failed');
    assert.deepEqual(answer.readback,{status:'inconclusive',reason:'queue_snapshot_superseded',endpoint:device.base});
  }
  assert.equal(device.posts.length,2,'the read never replays either original submission');
  assert.deepEqual(device.cancelRoutes,[]);
});
