import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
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
const data=r=>r.structuredContent??JSON.parse(r.content[0]?.text);

async function setup(t,opts={}){
  const home=await mkdtemp(join(tmpdir(),'agy-fresh21-batch-admission-'));
  const device=await mock({objectInfo,...opts});
  const client=new Client({name:'fresh21 batch admission stdio',version:'1'});
  t.after(async()=>{
    await client.close().catch(()=>{});
    await device.stop();
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});
  });
  const entry=process.env.AGY_FRESH21_MCP_ENTRY??join(root,'dist/mcp-server.mjs');
  const transport=new StdioClientTransport({command:process.execPath,cwd:root,
    args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],stderr:'pipe',
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:join(home,'legacy'),
      AGY_COMFYUI_DATA_DIR:join(home,'active'),AGY_COMFYUI_NATIVE_HOST:'',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}});
  transport.stderr?.resume();
  await client.connect(transport);
  const raw=(name,args={})=>client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:7000});
  const call=async(name,args)=>{
    const r=await raw(name,args);
    assert.equal(!!r.isError,false,r.content[0]?.text);
    return data(r);
  };
  await call('connect',{url:device.base,autoDetect:false});
  return {device,call,raw};
}

for(const rejectedIndex of [0,1]){
  test('native immediate batch stops on explicit device rejection at index '+rejectedIndex,{timeout:15000},async t=>{
    const {device,call,raw}=await setup(t,{onSubmit(s,id,_request,_req,res){
      if(s.posts.length!==rejectedIndex+1)return;
      s.queue.delete(id);
      res.writeHead(400,{'content-type':'application/json'});
      res.end(JSON.stringify({error:{message:'fixture rejected this prompt'},node_errors:{}}));
    }});
    const args={workflowJson:graph,mode:'async',batchCount:3,idempotencyKey:'reviewed-batch'};
    const stopped=await call('run_workflow',args);
    assert.equal(device.wirePrompts.length,rejectedIndex+1,'never send a later entry after a rejection');
    assert.equal(stopped.code,'BATCH_DISPATCH_INTERRUPTED');
    assert.equal(stopped.stopReason,'prompt_rejected');
    assert.equal(stopped.failedBatchIndex,rejectedIndex);
    assert.equal(stopped.remainingUnattempted,2-rejectedIndex);
    assert.equal(stopped.submitted,rejectedIndex>0);
    assert.equal(stopped.pendingConfirmation,false);
    assert.equal(stopped.jobs[rejectedIndex].submissionStatus,'rejected');
    assert.equal(stopped.jobIds.length,3);
    const found=await call('find_submission',{idempotencyKey:args.idempotencyKey});
    assert.deepEqual(found.jobIds,stopped.jobIds);
    assert.deepEqual(found.entries.map(x=>x.submissionStatus),[
      ...Array(rejectedIndex).fill('accepted'),'rejected',...Array(2-rejectedIndex).fill('reservation_only')]);
    const replay=data(await raw('run_workflow',args));
    assert.equal(replay.replayed,true);
    assert.deepEqual(replay.jobIds,stopped.jobIds);
    assert.equal(device.wirePrompts.length,rejectedIndex+1);
  });
}

test('linked legacy batch proves every derived key is free of native reservations before dispatch',{timeout:18000},async t=>{
  const {device,call,raw}=await setup(t);
  const batchKey='legacy-batch',nativeKey=batchKey+':1';
  const {job}=await call('run_workflow',{workflowJson:graph,mode:'async',idempotencyKey:nativeKey});
  const {sessionKey}=await call('open_session');
  await call('connect',{sessionKey,url:device.base});
  const {workflow}=await call('import_workflow',{sessionKey,name:'Legacy batch proof',graph});
  await call('restore_legacy',{sessionKey,confirm:true});
  const before=device.wirePrompts.length;
  const refused=await raw('ui_workflow_action',{action:'run',workflowId:'legacy:'+workflow.id,batchCount:3,idempotencyKey:batchKey});
  assert.equal(device.wirePrompts.length,before,'all keys are checked before the first legacy POST');
  assert.equal(refused.isError,true);
  assert.equal(data(refused).code,'SUBMISSION_KEY_OTHER_SCOPE');
  assert.equal(data(refused).submitted,false);
  assert.equal(data(refused).conflictingIndex,1);
  assert.equal((await call('find_submission',{idempotencyKey:batchKey})).found,false);
  const recovered=await call('find_submission',{idempotencyKey:nativeKey});
  assert.deepEqual(recovered.jobIds,[job.id]);
  assert.equal(recovered.ambiguous,undefined);
});
