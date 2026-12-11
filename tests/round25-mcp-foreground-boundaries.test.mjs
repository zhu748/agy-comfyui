import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createComfyMcpRuntime } from '../src/mcp/server.ts';
import { mock, until } from './scoped/engine/mock.mjs';

const graph=JSON.parse(await readFile(new URL('../examples/01-local-smoke.api.json',import.meta.url),'utf8'));
const objectInfo={
  EmptyImage:{python_module:'nodes',input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE']},
  SaveImage:{python_module:'nodes',input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true},
};

async function fixture(t) {
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-r25-mcp-cancel-'));
  const runtime=createComfyMcpRuntime({dataDir:home});
  let queueProbe,historyProbe;
  const device=await mock({objectInfo,onQueueSnapshot:q=>queueProbe?.(q),onHistory:id=>historyProbe?.(id)});
  const client=new Client({name:'round25-cancel-boundaries',version:'1'});
  const [clientWire,serverWire]=InMemoryTransport.createLinkedPair();
  t.after(async()=>{await client.close().catch(()=>{});await runtime.shutdown();await device.stop();await rm(home,{recursive:true,force:true});});
  await runtime.server.connect(serverWire);
  await client.connect(clientWire);
  const call=(name,args,opts)=>client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:8000,...opts});
  const ok=async(name,args,opts)=>{
    const r=await call(name,args,opts);
    assert.ok(!r.isError,r.content[0]?.text);
    return r.structuredContent??JSON.parse(r.content[0].text);
  };
  await ok('connect',{url:device.base,autoDetect:false});
  await until(()=>runtime.ws.getStatus().connected);
  const {workflow}=await ok('import_workflow',{name:'Round25 cancellation target',workflowJson:graph,autoValidate:false});
  const submit=async()=> (await ok('run_workflow',{workflowId:workflow.id,mode:'async'})).job;
  function afterCancellation() {
    const received=Promise.withResolvers();
    const dispatch=serverWire.onmessage;
    serverWire.onmessage=(message,extra)=>{
      dispatch?.(message,extra);
      if(message.method==='notifications/cancelled')received.resolve();
    };
    return received.promise;
  }
  function afterCancelHandler() {
    const finished=Promise.withResolvers();
    const original=runtime.jobManager.cancelJobWithReceipt.bind(runtime.jobManager);
    runtime.jobManager.cancelJobWithReceipt=async (...args)=>{
      try {
        const result=await original(...args);
        finished.resolve(result);
        return result;
      } catch (error) {finished.reject(error);throw error;}
    };
    return finished.promise;
  }
  return {runtime,device,call,ok,submit,workflow,afterCancellation,afterCancelHandler,
    setQueueProbe:cb=>{ queueProbe=cb; },setHistoryProbe:cb=>{ historyProbe=cb; }};
}

for (const [tool,args] of [
  ['cancel_job',id=>({jobId:id})],
  ['ui_job_action',id=>({action:'cancel',jobId:id})],
]) {
  test(tool+' on an abandoned native MCP call leaves the exact pending job unchanged',{timeout:12000},async t=>{
    const f=await fixture(t),job=await f.submit();
    const reached=Promise.withResolvers(),release=Promise.withResolvers();
    let blocked=false;
    f.setQueueProbe(async q=>{
      if(!blocked&&q.queue_pending.some(row=>row[1]===job.promptId)){
        blocked=true;reached.resolve();await release.promise;
      }
    });
    const ctl=new AbortController(),cancelled=f.afterCancellation(),finished=f.afterCancelHandler();
    const pending=f.call(tool,args(job.id),{signal:ctl.signal});
    void pending.catch(()=>{});
    try {
      await reached.promise;
      ctl.abort(new Error('original MCP caller withdrew'));
      await cancelled;
      await assert.rejects(pending);
    } finally {release.resolve();f.setQueueProbe(undefined);}
    // An independent request using the same exact ID still works. Only this
    // deliberate positive control is allowed to dispatch a delete.
    assert.equal((await finished).receipt.requestStatus,'not_sent');
    const verified=await f.ok('get_job',{jobId:job.id});
    assert.equal(verified.job.status,'queued');
    assert.deepEqual(f.device.cancelRoutes,[]);
    const done=await f.ok('cancel_job',{jobId:job.id});
    assert.equal(done.job.status,'canceled');
    assert.deepEqual(f.device.cancelRoutes,[{route:'/queue',body:{delete:[job.promptId]}}]);
    assert.equal(f.device.posts.length,1);
  });
}

test('aborting after the first pending delete ACK allows readback but no running-job follow-up write',{timeout:12000},async t=>{
  const f=await fixture(t),job=await f.submit();
  // Capture the pending identity, then have it start before the delete reaches
  // the device. The fixture preserves the running item on the pending route.
  let moved=false;
  f.setQueueProbe(async q=>{
    if(!moved&&q.queue_pending.some(row=>row[1]===job.promptId)){
      moved=true;f.device.queue.get(job.promptId).state='running';
    }
  });
  const reached=Promise.withResolvers(),release=Promise.withResolvers();
  f.setHistoryProbe(async id=>{
    if(id===job.promptId&&f.device.cancelRoutes.length){reached.resolve();await release.promise;}
  });
  const ctl=new AbortController(),cancelled=f.afterCancellation(),finished=f.afterCancelHandler();
  const pending=f.call('cancel_job',{jobId:job.id},{signal:ctl.signal});
  void pending.catch(()=>{});
  try {
    await reached.promise;
    assert.deepEqual(f.device.cancelRoutes,[{route:'/queue',body:{delete:[job.promptId]}}]);
    ctl.abort();await cancelled;await assert.rejects(pending);
  } finally {release.resolve();f.setQueueProbe(undefined);f.setHistoryProbe(undefined);}
  // Await completion of the abandoned remote handler as well as its local SDK
  // promise. Observing cancellation on the client is not an upstream result.
  const {receipt}=await finished;
  assert.equal(receipt.requestStatus,'acknowledged');
  assert.equal(receipt.verificationStatus,'still_active');
  assert.ok(f.device.queue.has(job.promptId));
  assert.equal(f.device.cancelRoutes.length,1);
  assert.equal(f.device.posts.length,1);
});

test('native foreground wait preserves the original submission and distinguishes deadline from unavailable monitoring',{timeout:12000},async t=>{
  const f=await fixture(t);
  const run={workflowId:f.workflow.id,mode:'sync'};
  const originalWait=f.runtime.jobManager.waitForJob.bind(f.runtime.jobManager);
  f.runtime.jobManager.waitForJob=async ()=>{throw Error('injected monitor failure');};
  const args={...run,idempotencyKey:'monitor-unavailable'};
  const unavailable=await f.call('run_workflow',args);
  assert.equal(unavailable.isError,true);
  const details=JSON.parse(unavailable.content[0].text);
  assert.equal(details.code,'JOB_WAIT_UNAVAILABLE');
  assert.equal(details.timedOut,false);
  assert.equal(details.job.status,'queued');
  f.runtime.jobManager.waitForJob=originalWait;
  const first=await f.ok('run_workflow',{...run,waitTimeoutSec:0.05,idempotencyKey:'wait-ended'});
  assert.equal(first.timedOut,true);
  assert.equal(first.mode,'sync_timed_out_still_running');
  assert.equal(first.job.status,'queued');
  const wait=await f.ok('wait_job',{jobId:first.job.id,timeoutSec:0.05});
  assert.equal(wait.timedOut,true);
  assert.equal(wait.job.id,first.job.id);
  assert.notEqual(details.job.id,first.job.id);
  const original=await f.ok('find_submission',{idempotencyKey:args.idempotencyKey});
  assert.deepEqual(original.jobIds,[details.job.id]);
  const replay=await f.ok('run_workflow',args);
  assert.equal(replay.replayed,true);
  assert.deepEqual(replay.jobIds,[details.job.id]);
  assert.equal(f.device.posts.length,2);
});

test('confirmed foreground completion is returned even if optional wake bookkeeping fails',{timeout:12000},async t=>{
  const f=await fixture(t),pending=await f.submit();
  f.device.finish(pending.promptId,{outputs:{}});
  await until(()=>f.runtime.store.getJob(pending.id)?.status==='completed');
  const rename=fs.renameSync;
  let attempted=false;
  t.mock.method(fs,'renameSync',(from,to)=>{
    if(!attempted&&to===f.runtime.store.paths.storeFile){
      attempted=true;
      throw Object.assign(Error('injected completion acknowledgment write failure'),{code:'EIO'});
    }
    return rename(from,to);
  });
  const done=await f.ok('wait_job',{jobId:pending.id,timeoutSec:1});
  assert.equal(attempted,true);
  assert.equal(done.timedOut,false);
  assert.equal(done.job.status,'completed');
  assert.equal(done.job.id,pending.id);
  assert.notEqual(f.runtime.store.getJob(pending.id).notifiedAgent,true);
  assert.deepEqual(f.runtime.store.listPendingWakeups().map(wakeup=>wakeup.jobId),[pending.id]);
  assert.equal(f.device.posts.length,1);
});
