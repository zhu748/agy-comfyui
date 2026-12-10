import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock,PNG} from './scoped/engine/mock.mjs';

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
  const clients=[];
  t.after(async()=>{
    await Promise.allSettled(clients.map(client=>client.close()));
    await device.stop();
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});
  });
  const open = async (owner='fresh21-batch-admission') => {
    const client=new Client({name:'fresh21 batch admission stdio',version:'1'});
    clients.push(client);
    const entry=process.env.AGY_FRESH21_MCP_ENTRY??join(root,'dist/mcp-server.mjs');
    const transport=new StdioClientTransport({command:process.execPath,cwd:root,
      args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],stderr:'pipe',
      env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:join(home,'legacy'),
        AGY_COMFYUI_DATA_DIR:join(home,'active'),AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}});
    transport.stderr?.resume();
    await client.connect(transport);
    const raw=(name,args={})=>client.callTool({name:'comfyui_'+name,arguments:args,
      _meta:{'antigravity.google/root_conversation_id':owner}},undefined,{timeout:7000});
    const call=async(name,args)=>{
      const r=await raw(name,args);
      assert.equal(!!r.isError,false,r.content[0]?.text);
      return data(r);
    };
    return {call,raw};
  };
  const {call,raw}=await open();
  await call('connect',{url:device.base,autoDetect:false});
  return {device,call,raw,open,home};
}

for(const rejectedIndex of [0,1,2]){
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
    assert.equal(stopped.entryEvidence,'this_dispatch');
    assert.deepEqual(stopped.entries.map(x=>x.submissionStatus),[
      ...Array(rejectedIndex).fill('accepted'),'rejected',...Array(2-rejectedIndex).fill('not_attempted')]);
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

test('Studio native immediate batch reports a lost final acknowledgment separately from accepted entries',{timeout:18000},async t=>{
  const {device,call,raw}=await setup(t,{onSubmit(s,id,_body,req){
    if(s.posts.length!==2)return;
    s.queue.delete(id);
    req.socket.destroy();
  }});
  const {workflow}=await call('import_workflow',{workflowJson:graph,name:'Lost final acknowledgment'});
  const args={action:'run',workflowId:workflow.id,batchCount:2,idempotencyKey:'lost-final-ack'};
  const stopped=await call('ui_workflow_action',args);
  assert.equal(stopped.code,'BATCH_DISPATCH_INTERRUPTED');
  assert.equal(stopped.stopReason,'prompt_unconfirmed');
  assert.equal(stopped.failedBatchIndex,1);
  assert.equal(stopped.remainingUnattempted,0);
  assert.equal(stopped.submitted,true);
  assert.equal(stopped.pendingConfirmation,true);
  assert.equal(stopped.jobs[1].submissionStatus,'unconfirmed');
  assert.equal(stopped.jobIds.length,2);
  const found=await call('find_submission',{idempotencyKey:args.idempotencyKey});
  assert.deepEqual(found.jobIds,stopped.jobIds);
  assert.deepEqual(found.entries.map(x=>x.submissionStatus),['accepted','unconfirmed']);
  const replay=data(await raw('ui_workflow_action',args));
  assert.equal(replay.replayed,true);
  assert.deepEqual(replay.jobIds,stopped.jobIds);
  assert.equal(device.wirePrompts.length,2,'recovering either entry never resubmits');
});

test('native batch stops at a deferred prompt reply and recovers the original identity without another POST',{timeout:15000},async t=>{
  const {device,call}=await setup(t,{onSubmit(s,id,_body,_req,res){
    if(s.posts.length!==2)return;
    s.queue.delete(id);
    res.writeHead(202,{'content-type':'application/json'}).end(JSON.stringify({prompt_id:'proxy-ticket',number:2}));
  }});
  const args={workflowJson:graph,mode:'async',batchCount:3,idempotencyKey:'deferred-ack'};
  const result=await call('run_workflow',args);
  assert.equal(result.code,'BATCH_DISPATCH_INTERRUPTED');
  assert.equal(result.pendingConfirmation,true);
  assert.deepEqual(result.entries.map(row=>row.submissionStatus),['accepted','unconfirmed','not_attempted']);
  assert.equal(device.posts.length,2);
  const original=device.posts[1].id;
  assert.equal(result.jobs[1].promptId,original);
  assert.deepEqual((await call('find_submission',{idempotencyKey:args.idempotencyKey})).entries.map(row=>row.submissionStatus),
    ['accepted','unconfirmed','reservation_only']);
  device.finish(original,{notify:false,outputs:{2:{images:[{filename:'recovered.png',type:'output',subfolder:''}]}}});
  const checked=await call('get_job',{jobId:result.jobIds[1],reconcile:true});
  assert.equal(checked.job.status,'completed');
  assert.equal(checked.job.promptId,original);
  assert.equal(checked.job.outputs[0].filename,'recovered.png');
  const replay=await call('run_workflow',args);
  assert.equal(replay.replayed,true);
  assert.equal(device.posts.length,2);
});

test('a deferred upload cannot advance a native Load Area run or register an input receipt',{timeout:15000},async t=>{
  const {device,call,raw,home}=await setup(t,{
    objectInfo:{...objectInfo,LoadImage:{python_module:'nodes',input:{required:{image:[['listed.png']]}},output:['IMAGE','MASK']}},
    onUpload(name,_req,res){
      res.writeHead(202,{'content-type':'application/json'}).end(JSON.stringify({name,type:'input',subfolder:''}));
    },
  });
  const rejected=await raw('upload_media',{filename:'queued.png',base64:PNG.toString('base64')});
  assert.equal(rejected.isError,true);
  assert.match(rejected.content[0].text,/complete upload acknowledgment/);
  const workflowJson={1:{class_type:'LoadImage',inputs:{image:'queued.png'}},2:graph[2]};
  const validation=await call('validate_workflow',{workflowJson,includePlan:true});
  assert.equal(validation.valid,false);
  assert.equal(validation.executionPlan.planRevision,undefined);
  const file=join(home,'active','tmp','queued.png');
  await writeFile(file,PNG);
  const idempotencyKey='deferred-load-area';
  const run=await raw('run_workflow',{workflowJson,loadArea:{image_1:file},mode:'async',idempotencyKey});
  assert.equal(run.isError,true);
  assert.equal(data(run).mediaUploadAttempted,true);
  assert.equal(data(run).reservationRetained,true);
  assert.equal((await call('find_submission',{idempotencyKey})).found,true);
  assert.equal(device.uploads.length,2);
  assert.equal(device.posts.length,0);
});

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

for(const peers of [false,true]){
  test('linked native/legacy intent contention is refused '+
    (peers?'across MCP processes':'in one MCP process'),{timeout:20000},async t=>{
    let hit,unblock,blockNative=false;
    const catalogEntered=new Promise(resolve=>hit=resolve),catalogRelease=new Promise(resolve=>unblock=resolve);
    const {device:native,call,raw,open}=await setup(t,{async onObjectInfo(){
      if(blockNative){hit();await catalogRelease;}
    }});
    const legacy=await mock({objectInfo});
    t.after(()=>legacy.stop());
    const {sessionKey}=await call('open_session');
    await call('connect',{sessionKey,url:legacy.base});
    const {workflow}=await call('import_workflow',{sessionKey,name:'Linked race',graph});
    await call('restore_legacy',{sessionKey,confirm:true});
    const other=peers?await open():{raw,call};
    if(peers)await other.call('restore_legacy',{sessionKey,confirm:true});
    const idempotencyKey='one-user-intent';
    blockNative=true;
    const first=raw('run_workflow',{workflowJson:graph,mode:'async',idempotencyKey});
    try{
      await catalogEntered;
      const args={workflowId:'legacy:'+workflow.id,mode:'async'};
      const competing=await other.raw('run_workflow',{...args,idempotencyKey});
      assert.equal(competing.isError,true);
      assert.equal(data(competing).code,'SUBMISSION_KEY_IN_FLIGHT');
      assert.equal(data(competing).submitted,false);
      assert.equal(legacy.wirePrompts.length,0);
      await other.call('run_workflow',{...args,idempotencyKey:'unrelated-intent'});
      await other.call('run_workflow',args); // Independent unkeyed request still works.
      assert.equal(legacy.wirePrompts.length,2);
    }finally{
      unblock();
      await first.catch(()=>{});
    }
    const submitted=data(await first);
    assert.equal(submitted.submitted,true);
    const lookup=await call('find_submission',{idempotencyKey});
    assert.equal(lookup.ambiguous,undefined);
    assert.deepEqual(lookup.jobIds,[submitted.job.id]);
    const after=await other.raw('run_workflow',{workflowId:'legacy:'+workflow.id,mode:'async',idempotencyKey});
    assert.equal(after.isError,true);
    assert.equal(data(after).code,'SUBMISSION_KEY_OTHER_SCOPE','released lease leaves durable ownership in the original engine');
    assert.equal(legacy.wirePrompts.length,2);
    assert.equal(native.wirePrompts.length,1);
  });
}
