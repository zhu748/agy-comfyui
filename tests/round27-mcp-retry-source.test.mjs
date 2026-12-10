import assert from 'node:assert/strict';
import {mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createComfyMcpRuntime} from '../src/mcp/server.ts';
import {mock,until} from './scoped/engine/mock.mjs';

const graph=JSON.parse(await readFile(new URL('../examples/01-local-smoke.api.json',import.meta.url),'utf8'));
const objectInfo={
  EmptyImage:{python_module:'nodes',input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE']},
  SaveImage:{python_module:'nodes',input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true},
};

async function fixture(t) {
  const home=await mkdtemp(join(tmpdir(),'agy-r27-retry-'));
  const runtime=createComfyMcpRuntime({dataDir:home});
  const device=await mock({objectInfo});
  const client=new Client({name:'r27-mcp-retry',version:'1'});
  const [cw,sw]=InMemoryTransport.createLinkedPair();
  t.after(async()=>{await client.close().catch(()=>{});await runtime.shutdown();await device.stop();await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});});
  await runtime.server.connect(sw);
  await client.connect(cw);
  const raw=(name,args)=>client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:7000});
  const ok=async(name,args)=>{
    const r=await raw(name,args);
    assert.equal(!!r.isError,false,r.content[0]?.text);
    return r.structuredContent;
  };
  const refused=async(name,args,code)=>{
    const r=await raw(name,args);
    assert.equal(r.isError,true,r.content[0]?.text);
    assert.equal(r.structuredContent.code,code);
    assert.equal(r.structuredContent.submitted,false);
    return r.structuredContent;
  };
  await ok('connect',{url:device.base,autoDetect:false});
  await until(()=>runtime.ws.getStatus().connected);
  const source=(id,fields={})=>{
    const row={id,promptId:id+'-prompt',mode:'async',status:'completed',createdAt:new Date().toISOString(),
      workflowName:'prior output',progress:{label:'completed',percent:100,isDeterminate:true},outputs:[],
      promptGraph:structuredClone(graph),...fields};
    runtime.store.reserveNewJob(row);
    runtime.store.load();
    return runtime.store.getJob(id);
  };
  async function replaceSource(id,apply){
    // A cooperating writer can leave a different archive snapshot while preflight is awaiting IO.
    const file=runtime.store.paths.storeFile,tmp=file+'.r27-test';
    const saved=JSON.parse(await readFile(file,'utf8'));
    apply(saved.jobs[id]);
    await writeFile(tmp,JSON.stringify(saved));
    await rename(tmp,file);
  }
  return {runtime,device,source,replaceSource,ok,refused};
}

test('a configured or caller-pinned URL never authorizes retry of an inherited device guess',async t=>{
  const f=await fixture(t);
  const row=f.source('legacy-no-original-device');
  assert.equal(row.comfyUrl,f.device.base);
  assert.equal(row.comfyEndpointInferred,true);
  const params={jobId:row.id,expectedComfyUrl:f.device.base,idempotencyKey:'unproven-source'};
  const before=f.device.requests.length;
  await f.refused('retry_job',params,'RETRY_SOURCE_DEVICE_UNVERIFIED');
  await f.refused('ui_job_action',{action:'retry',...params},'RETRY_SOURCE_DEVICE_UNVERIFIED');
  assert.equal((await f.ok('find_submission',{idempotencyKey:params.idempotencyKey})).found,false);
  assert.equal(f.device.requests.length,before);
  assert.equal(f.device.posts.length,0);
  await assert.rejects(f.runtime.jobManager.retryJob(row.id),/original ComfyUI endpoint/);
});

test('native retry rejects a changed source before reservation; enrichment alone does not stale its exact graph',async t=>{
  const f=await fixture(t);
  const row=f.source('confirmed-original-source',{comfyUrl:f.device.base});
  const args={jobId:row.id,expectedComfyUrl:f.device.base,idempotencyKey:'changed-during-validation'};
  const real=f.runtime.client.getObjectInfo.bind(f.runtime.client);
  f.runtime.client.getObjectInfo=async (...a)=>{
    const info=await real(...a);
    await f.replaceSource(row.id,saved=>{saved.promptGraph['1'].inputs.width=321;});
    return info;
  };
  await f.refused('retry_job',args,'RETRY_SOURCE_CHANGED');
  assert.equal((await f.ok('find_submission',{idempotencyKey:args.idempotencyKey})).found,false);
  assert.equal(f.device.posts.length,0);

  f.runtime.client.getObjectInfo=async (...a)=>{
    const info=await real(...a);
    await f.replaceSource(row.id,saved=>{saved.pendingTerminalOutputs=true;saved.revision+=1;});
    return info;
  };
  const key='verified-explicit-retry';
  const result=await f.ok('retry_job',{...args,idempotencyKey:key});
  assert.equal(result.job.requeuedFromJobId,row.id);
  assert.equal(f.device.posts.length,1);
  assert.equal(f.device.posts[0].prompt['1'].inputs.width,321);
  const replay=await f.ok('ui_job_action',{action:'retry',...args,idempotencyKey:key});
  assert.equal(replay.replayed,true);
  assert.equal(replay.job.id,result.job.id);
  assert.equal(f.device.posts.length,1);
});

test('the manager verifies the exact archived graph it will copy, after reservation too',async t=>{
  const f=await fixture(t);
  const row=f.source('source-replaced-after-reservation',{comfyUrl:f.device.base});
  const real=f.runtime.jobManager.retryJob.bind(f.runtime.jobManager);
  f.runtime.jobManager.retryJob=async (...a)=>{
    await f.replaceSource(row.id,saved=>{saved.promptGraph['1'].inputs.width=333;});
    return real(...a);
  };
  const key='reserved-but-no-prompt';
  const stopped=await f.refused('retry_job',{jobId:row.id,idempotencyKey:key},'RETRY_SOURCE_CHANGED');
  assert.equal(stopped.reservationRetained,true);
  assert.equal(stopped.pendingConfirmation,false);
  const lookup=await f.ok('find_submission',{idempotencyKey:key});
  assert.deepEqual(lookup.jobIds,stopped.jobIds);
  assert.equal(lookup.job,undefined);
  assert.equal((await f.ok('retry_job',{jobId:row.id,idempotencyKey:key})).replayed,true);
  assert.equal(f.device.posts.length,0);
});

test('a late archive replacement at the network send boundary never emits a prompt',async t=>{
  const f=await fixture(t);
  const row=f.source('source-replaced-before-send',{comfyUrl:f.device.base});
  const real=f.runtime.client.queuePrompt.bind(f.runtime.client);
  f.runtime.client.queuePrompt=async (...a)=>{
    await f.replaceSource(row.id,saved=>{saved.promptGraph['1'].inputs.width=356;});
    return real(...a);
  };
  const key='last-check-before-network';
  const stopped=await f.refused('ui_job_action',{action:'retry',jobId:row.id,idempotencyKey:key},'RETRY_SOURCE_CHANGED');
  assert.equal(stopped.reservationRetained,true);
  assert.equal((await f.ok('find_submission',{idempotencyKey:key})).job,undefined);
  assert.equal(f.device.wirePrompts.length,0,'observer must see no prompt request at all');
});
