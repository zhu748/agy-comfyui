import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock} from './scoped/engine/mock.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const graph=JSON.parse(await readFile(join(root,'examples/01-local-smoke.api.json'),'utf8'));
const objectInfo={
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};
const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);
async function fixture(t){
  const home=await mkdtemp(join(tmpdir(),'agy-r31-submission-'));
  const device=await mock({objectInfo});
  const legacy=join(home,'legacy');
  const transportEnv={...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:legacy,
    AGY_COMFYUI_DATA_DIR:join(home,'native'),AGY_COMFYUI_NATIVE_HOST:'1',
    AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'};
  const clients=[];
  t.after(async()=>{
    await Promise.allSettled(clients.map(c=>c.close()));
    await device.stop();
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});
  });
  async function start(){
    const c=new Client({name:'r31-published-stdio',version:'1'});clients.push(c);
    const entry=process.env.AGY_MCP_LOOKUP_TEST_ENTRY??join(root,'dist/mcp-server.mjs');
    await c.connect(new StdioClientTransport({command:process.execPath,cwd:root,
      args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],stderr:'pipe',env:transportEnv}));
    const raw=(name,args={},owner='fixture-owner')=>c.callTool({name:'comfyui_'+name,arguments:args,
      _meta:{'antigravity.google/root_conversation_id':owner}},undefined,{timeout:5000});
    const call=async(name,args={},owner)=>{
      const r=await raw(name,args,owner);
      assert.equal(!!r.isError,false,r.content[0]?.text);
      return unpack(r);
    };
    return {c,raw,call};
  }
  return {start,device,legacy};
}

test('stdio recovery keeps native IDs but never reports a full miss during linked archive failure', {timeout:16000},async t=>{
  const {start,device,legacy}=await fixture(t);
  const old=await start();
  const {sessionKey}=await old.call('open_session');
  await old.c.close();

  const {raw,call,c}=await start();
  await call('connect',{url:device.base,autoDetect:false});
  const initial={workflowJson:graph,mode:'async',idempotencyKey:'native-before-link'};
  const original=(await call('run_workflow',initial)).job;
  const staged=await call('run_workflow',{...initial,idempotencyKey:'native-staged-before-link',batchCount:2,managedBatch:true,startPaused:true});
  assert.equal(device.wirePrompts.length,1);
  await call('restore_legacy',{sessionKey,confirm:true});

  const file=join(legacy,'studios',sessionKey,'state.json');
  const healthy=await readFile(file);
  await writeFile(file,'{'); // Addressed workspace cannot be read by the new coordinator.
  const expected={idempotencyKey:initial.idempotencyKey};
  const partial=await call('find_submission',expected);
  assert.equal(partial.found,true);
  assert.equal(partial.legacyLookup,'unavailable');
  assert.deepEqual(partial.jobIds,[original.id]);
  assert.equal(partial.job.id,original.id);
  assert.equal(partial.submitted,true);
  assert.equal(partial.pendingConfirmation,false,'old archive outage must not change native acknowledgement');
  assert.match(partial.nextStep,/不要再次提交/);
  const batch=await call('find_submission',{idempotencyKey:'native-staged-before-link'});
  assert.equal(batch.batch.id,staged.batch.id);
  assert.deepEqual(batch.jobIds,staged.jobIds);
  assert.equal(batch.legacyLookup,'unavailable');

  const absent={idempotencyKey:'no-record'};
  const unavailable=await raw('find_submission',absent);
  assert.equal(unavailable.isError,true);
  assert.equal(unpack(unavailable).code,'SUBMISSION_LOOKUP_INCOMPLETE');
  assert.equal(unpack(unavailable).legacyLookup,'unavailable');
  assert.equal(unpack(unavailable).found,undefined);
  assert.deepEqual(await call('find_submission',expected,'other-owner'),{found:false,jobIds:[]});
  assert.equal((await raw('run_workflow',initial)).isError,true,'the cross-namespace write fence must remain intact');
  assert.equal(device.wirePrompts.length,1,'lookups and gated replay never dispatch');

  await writeFile(file,healthy);
  assert.equal((await call('find_submission',expected)).legacyLookup,undefined);
  assert.deepEqual(await call('find_submission',absent),{found:false,jobIds:[]});
  const manifest=(await c.listTools()).tools.find(x=>x.name==='comfyui_find_submission');
  assert.match(manifest.description,/legacyLookup:unavailable/);
});

test('restored Studio refuses a completed job retry instead of silently submitting an ordinary run', {timeout:16000},async t=>{
  const {start,device}=await fixture(t);
  const {call,raw}=await start();
  const {sessionKey}=await call('open_session');
  await call('connect',{sessionKey,url:device.base});
  const {workflow}=await call('import_workflow',{sessionKey,name:'Original exact retry workflow',graph});
  await call('restore_legacy',{sessionKey,confirm:true});
  const run=key=>call('run_workflow',{workflowId:workflow.id,mode:'async',idempotencyKey:key});
  const success=(await run('legacy-success')).job;
  device.finish(success.promptId,{outputs:{}});
  assert.equal((await call('wait_job',{jobId:success.id,timeoutSec:4})).job.status,'completed');

  const idempotencyKey='completed-retry-intent';
  const attempts=await Promise.all(['ui_job_action','ui_job_action','retry_job'].map(name=>
    raw(name,{jobId:success.id,idempotencyKey,...(name==='ui_job_action'?{action:'retry'}:{})})));
  assert.ok(attempts.every(r=>r.isError===true));
  const expectCompletedRefusal=response=>{
    assert.equal(response.isError,true);
    const result=unpack(response);
    assert.equal(result.code,'LEGACY_COMPLETED_RETRY_UNSUPPORTED');
    assert.equal(result.jobId,success.id);
    assert.equal(result.submitted,false);
    assert.equal(result.pendingConfirmation,false);
  };
  for(const response of attempts.slice(0,2)){
    const result=unpack(response);
    if(result.code==='SUBMISSION_KEY_IN_FLIGHT')assert.equal(result.submitted,false);
    else expectCompletedRefusal(response);
  }
  // Once contention ends the readback still names the precise blocked action.
  expectCompletedRefusal(await raw('ui_job_action',{action:'retry',jobId:success.id,idempotencyKey}));
  assert.deepEqual(await call('find_submission',{idempotencyKey}),{found:false,jobIds:[]});
  assert.equal(device.wirePrompts.length,1);

  const failure=(await run('legacy-failure')).job;
  device.finish(failure.promptId,{outputs:{},status:'error'});
  assert.equal((await call('wait_job',{jobId:failure.id,timeoutSec:4})).job.status,'failed');
  const rerun={jobId:failure.id,idempotencyKey:'failed-retry-intent'};
  const exact=(await call('ui_job_action',{...rerun,action:'retry'})).job;
  assert.notEqual(exact.id,failure.id);
  assert.equal((await call('retry_job',rerun)).job.id,exact.id);
  assert.equal((await call('find_submission',{idempotencyKey:rerun.idempotencyKey})).job.id,exact.id);
  assert.equal(device.wirePrompts.length,3,'failed retry still works, replay does not submit again');
});
