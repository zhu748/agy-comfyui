import assert from 'node:assert/strict';
import {mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock} from './scoped/engine/mock.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const graph=JSON.parse(await readFile(join(root,'examples/01-local-smoke.api.json'),'utf8'));
const objectInfo={
  EmptyImage:{python_module:'nodes',input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE']},
  SaveImage:{python_module:'nodes',input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true},
};
const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);

async function fixture(t){
  const home=await mkdtemp(join(tmpdir(),'agy-fresh20-retry-proof-'));
  const dir=join(home,'native'), clients=[];
  const device=await mock({objectInfo});
  t.after(async()=>{
    await Promise.allSettled(clients.map(c=>c.close()));
    await device.stop();
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});
  });
  async function start(){
    const client=new Client({name:'fresh20 retry proof stdio',version:'1'});
    clients.push(client);
    const entry=process.env.AGY_FRESH20_MCP_ENTRY??join(root,'dist/mcp-server.mjs');
    const transport=new StdioClientTransport({command:process.execPath,cwd:root,
      args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],stderr:'pipe',env:{...process.env,HOME:home,USERPROFILE:home,
        AGY_COMFY_HOME:join(home,'legacy'),AGY_COMFYUI_DATA_DIR:dir,AGY_COMFYUI_NATIVE_HOST:'1',
        AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}});
    transport.stderr?.resume();
    await client.connect(transport);
    const raw=(name,args={},owner='fresh20-primary')=>client.callTool({name:'comfyui_'+name,
      arguments:args,_meta:{'antigravity.google/root_conversation_id':owner}},undefined,{timeout:6500});
    const call=async(...args)=>{
      const result=await raw(...args);
      assert.equal(!!result.isError,false,result.content[0]?.text);
      return unpack(result);
    };
    return {client,raw,call};
  }
  async function edit(jobId,change){
    const file=join(dir,'store.json'), temp=file+'.fresh20';
    const state=JSON.parse(await readFile(file,'utf8'));
    change(state.jobs[jobId]);
    await writeFile(temp,JSON.stringify(state));
    await rename(temp,file);
  }
  return {device,start,edit};
}

test('published retry pin refuses a replaced archived graph before touching ComfyUI and preserves exact-key replay',{timeout:22000},async t=>{
  const {device,start,edit}=await fixture(t);
  const first=await start();
  await first.call('connect',{url:device.base,autoDetect:false});
  const {job}=await first.call('run_workflow',{workflowJson:graph,mode:'async',idempotencyKey:'original'});
  device.finish(job.promptId,{outputs:{}});
  assert.equal((await first.call('wait_job',{jobId:job.id,timeoutSec:5})).job.status,'completed');

  const listing=(await first.client.listTools()).tools;
  const inspect=await first.call('get_job',{jobId:job.id});
  assert.match(inspect.retrySourceRevision,/^[a-f0-9]{64}$/);
  assert.ok(listing.find(x=>x.name==='comfyui_retry_job').inputSchema.properties.expectedRetrySourceRevision);
  assert.equal(inspect.job.promptGraph,undefined,'inspection must not echo the graph');
  const nativeText=await first.raw('get_job',{jobId:job.id,textView:{kind:'catalog'}});
  if(!nativeText.isError)assert.equal(unpack(nativeText).retrySourceRevision,undefined);

  // History-only metadata must not invalidate a proof for the same archived execution.
  await edit(job.id,row=>{row.revision=(row.revision||0)+1;row.pendingTerminalOutputs=true;});
  assert.equal((await first.call('get_job',{jobId:job.id})).retrySourceRevision,inspect.retrySourceRevision);

  // A cooperating process can replace an archived row between inspection and retry.
  await edit(job.id,row=>{row.promptGraph['1'].inputs.width=321;});
  const count=device.requests.length;
  const key='exact-retry';
  const pinned={jobId:job.id,expectedComfyUrl:device.base,expectedRetrySourceRevision:inspect.retrySourceRevision,idempotencyKey:key};
  const stale=await first.raw('retry_job',pinned);
  assert.equal(stale.isError,true);
  assert.equal(unpack(stale).code,'RETRY_SOURCE_CHANGED');
  assert.equal(unpack(stale).submitted,false);
  assert.equal(unpack(stale).pendingConfirmation,false);
  assert.equal((await first.call('find_submission',{idempotencyKey:key})).found,false);
  assert.equal(device.requests.length,count,'stale consent must stop before /object_info or /prompt');
  assert.equal(device.wirePrompts.length,1);

  const readAgain=await first.call('get_job',{jobId:job.id});
  assert.notEqual(readAgain.retrySourceRevision,inspect.retrySourceRevision);
  // Trusted host ownership and the reviewed proof survive a new stdio process.
  const second=await start();
  await second.call('connect',{url:device.base,autoDetect:false});
  assert.equal((await second.call('get_job',{jobId:job.id})).retrySourceRevision,readAgain.retrySourceRevision);
  const wrongOwner=await second.raw('retry_job',{...pinned,expectedRetrySourceRevision:readAgain.retrySourceRevision},'fresh20-other');
  assert.equal(wrongOwner.isError,true);
  const args={...pinned,expectedRetrySourceRevision:readAgain.retrySourceRevision};
  const accepted=await second.call('retry_job',args);
  assert.equal(accepted.job.requeuedFromJobId,job.id);
  assert.equal(device.wirePrompts.length,2);
  assert.equal(device.posts.at(-1).prompt['1'].inputs.width,321);
  await edit(job.id,row=>{row.promptGraph['1'].inputs.width=322;});
  const replay=await second.call('retry_job',args);
  assert.equal(replay.replayed,true);
  assert.deepEqual(replay.jobIds,accepted.jobIds);
  assert.equal(device.wirePrompts.length,2);
});

test('restored UI validation never downgrades an execution-plan request or sends it to ComfyUI',{timeout:16000},async t=>{
  const {device,start}=await fixture(t);
  const {call,raw}=await start();
  const {sessionKey}=await call('open_session');
  await call('connect',{sessionKey,url:device.base});
  const {workflow}=await call('import_workflow',{sessionKey,name:'Legacy exact plan target',graph});
  await call('restore_legacy',{sessionKey,confirm:true});
  assert.equal((await call('ui_workflow_action',{action:'validate',workflowId:workflow.id,includePlan:false})).validation.valid,true);
  const before=device.requests.length;
  for (const [tool,args] of [
    ['validate_workflow',{workflowId:workflow.id,includePlan:true}],
    ['ui_workflow_action',{action:'validate',workflowId:'legacy:'+workflow.id,includePlan:true}],
  ]){
    const result=await raw(tool,args);
    assert.equal(result.isError,true,result.content[0]?.text);
    if(result.structuredContent)assert.equal(unpack(result).submitted,false);
    else assert.match(result.content[0].text,/不提供执行计划/);
  }
  assert.equal(device.requests.length,before,'a refused plan must not validate a different contract');
  assert.equal(device.wirePrompts.length,0);
});
