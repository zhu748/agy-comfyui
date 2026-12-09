import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock, PNG } from './scoped/engine/mock.mjs';

const root=process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('..',import.meta.url));
const catalog={
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output_node:true,output:[],python_module:'nodes'},
};
const graph={
  1:{class_type:'EmptyImage',inputs:{width:128,height:96,batch_size:1,color:0}},
  2:{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'pinned-example'}},
};
const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);

async function fixture(t, options={}, release=()=>{}) {
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-r7-revision-'));
  const device=await mock({objectInfo:catalog,...options});
  const clients=[];
  t.after(async()=>{
    release();
    await Promise.allSettled(clients.map(c=>c.close()));
    await device.stop();
    await rm(home,{recursive:true,force:true});
  });
  const open=async()=>{
    const client=new Client({name:'mcp-workflow-revision-r7',version:'1'});
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command:process.execPath,args:[path.join(root,'dist/mcp-server.mjs')],stderr:'pipe',env:{
        ...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'legacy'),AGY_COMFYUI_DATA_DIR:path.join(home,'native'),
        AGY_COMFYUI_NATIVE_HOST:'',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1',
      },
    }));
    const raw=(name,args)=>client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:10000});
    const call=async(name,args)=>{const r=await raw(name,args);assert.ok(!r.isError,r.content[0]?.text);return unpack(r);};
    return {client,raw,call};
  };
  const main=await open();
  await main.call('connect',{url:device.base,autoDetect:false});
  const {workflow}=await main.call('import_workflow',{workflowJson:graph,name:'Pinned Test Template',autoValidate:false});
  return {...main,open,device,home,workflow};
}

function stale(result, expected, current) {
  assert.equal(result.isError,true);
  const d=unpack(result);
  assert.equal(d.code,'WORKFLOW_REVISION_MISMATCH');
  assert.equal(d.submitted,false);
  assert.equal(d.expectedWorkflowUpdatedAt,expected);
  assert.equal(d.currentWorkflowUpdatedAt,current);
  assert.match(d.nextStep,/查找提交/);
  return d;
}

test('an edited saved template cannot run under an outdated pin, while its original receipt stays replayable', {timeout:15000}, async t=>{
  const {raw,call,client,device,workflow}=await fixture(t);
  const workflowId=workflow.id;
  const tools=(await client.listTools()).tools;
  for(const tool of ['run_workflow','validate_workflow'])
    assert.equal(tools.find(x=>x.name==='comfyui_'+tool).inputSchema.properties.expectedWorkflowUpdatedAt.type,'string');
  const checked=await call('validate_workflow',{workflowId,includePlan:true});
  const revision=checked.executionPlan.workflowUpdatedAt;
  assert.equal(revision,(await call('get_workflow',{workflowId,liveChoices:false})).updatedAt);
  const request={workflowId,expectedWorkflowUpdatedAt:revision,idempotencyKey:'pinned-first-intent',mode:'async'};
  const first=await call('run_workflow',request);
  assert.equal(first.workflowUpdatedAt,revision);
  assert.equal(device.posts[0].prompt[1].inputs.width,128);
  const {workflow:changed}=await call('update_workflow',{workflowId,params:{width:320}});
  assert.notEqual(changed.updatedAt,revision);
  const missingKey='stale-new-intent';
  stale(await raw('run_workflow',{...request,idempotencyKey:missingKey}),revision,changed.updatedAt);
  stale(await raw('ui_workflow_action',{action:'validate',workflowId,expectedWorkflowUpdatedAt:revision,includePlan:true}),revision,changed.updatedAt);
  assert.deepEqual(await call('find_submission',{idempotencyKey:missingKey}),{found:false,jobIds:[]});

  const replay=await call('run_workflow',request);
  assert.equal(replay.replayed,true);
  assert.equal(replay.job.id,first.job.id);
  assert.equal(replay.workflowUpdatedAt,revision);
  const conflict=await raw('run_workflow',{...request,expectedWorkflowUpdatedAt:changed.updatedAt});
  assert.equal(conflict.isError,true);
  assert.match(conflict.content[0].text,/different generation parameters/);
  assert.equal(device.posts.length,1);

  const current=await call('ui_workflow_action',{action:'validate',workflowId,expectedWorkflowUpdatedAt:changed.updatedAt,includePlan:true});
  assert.equal(current.validation.executionPlan.workflowUpdatedAt,changed.updatedAt);
  const second=await call('ui_workflow_action',{action:'run',workflowId,expectedWorkflowUpdatedAt:changed.updatedAt,idempotencyKey:'newly-reviewed-intent'});
  assert.equal(second.workflowUpdatedAt,changed.updatedAt);
  assert.equal(device.posts[1].prompt[1].inputs.width,320);
  assert.equal(await call('delete_workflow',{workflowId,confirm:true}).then(x=>x.deleted),true);
  stale(await raw('run_workflow',{...request,idempotencyKey:'deleted-template-new-intent'}),revision,undefined);
  assert.equal((await call('run_workflow',request)).job.id,first.job.id);
  assert.equal(device.posts.length,2);
});

test('a pin requires an exact saved ID and canonical date; unpinned replay keeps its prior behavior', {timeout:15000}, async t=>{
  const {raw,call,device,workflow}=await fixture(t);
  for(const args of [{workflowJson:graph},{workflowId:workflow.name},{workflowId:workflow.id,workflowJson:graph}]){
    const answer=await raw('run_workflow',{...args,expectedWorkflowUpdatedAt:workflow.updatedAt,mode:'async'});
    assert.equal(answer.isError,true);
    assert.equal(unpack(answer).code,'WORKFLOW_REVISION_REQUIRES_SAVED_ID');
  }
  for(const invalid of ['yesterday','2020-01-01T00:00:00+01:00','2020-02-31T00:00:00.000Z']){
    const answer=await raw('run_workflow',{workflowId:workflow.id,expectedWorkflowUpdatedAt:invalid,mode:'async'});
    assert.equal(answer.isError,true);
  }
  assert.equal(device.wirePrompts.length,0);
  const old={workflowId:workflow.name,mode:'async',idempotencyKey:'existing-unpinned-use'};
  const result=await call('run_workflow',old);
  assert.equal(result.workflowUpdatedAt,undefined);
  await call('update_workflow',{workflowId:workflow.id,params:{width:320}});
  assert.equal((await call('run_workflow',old)).job.id,result.job.id);
  assert.equal(device.wirePrompts.length,1);
});

test('an edit in a second MCP process during the capability read invalidates the first write before POST', {timeout:15000}, async t=>{
  const {raw,call,open,workflow}=await fixture(t);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let scans=0,promptPosts=0;
  const gated=createServer(async(req,res)=>{
    let reply={};
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/system_stats')reply={system:{os:'fixture'},devices:[]};
    if(url.pathname==='/queue')reply={queue_running:[],queue_pending:[]};
    if(url.pathname==='/object_info'){
      if(++scans===2)entered.resolve();
      await release.promise;reply=catalog;
    }
    if(url.pathname==='/prompt' && req.method==='POST')promptPosts++;
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(reply));
  });
  await new Promise(r=>gated.listen(0,'127.0.0.1',r));
  t.after(async()=>{release.resolve();gated.closeAllConnections();await new Promise(r=>gated.close(r));});
  await call('connect',{url:'http://127.0.0.1:'+gated.address().port,autoDetect:false});
  const editor=await open();
  const common={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt};
  const run=raw('run_workflow',{...common,idempotencyKey:'racing-new-intent',mode:'async'});
  const inspect=raw('validate_workflow',{...common,includePlan:true});
  void run.catch(()=>{});void inspect.catch(()=>{});
  await entered.promise;
  let updated;
  try { updated=(await editor.call('update_workflow',{workflowId:workflow.id,params:{width:384}})).workflow; }
  finally { release.resolve(); }
  const result=stale(await run,workflow.updatedAt,updated.updatedAt);
  assert.equal(result.reservationRetained,undefined);
  stale(await inspect,workflow.updatedAt,updated.updatedAt);
  assert.deepEqual(await call('find_submission',{idempotencyKey:'racing-new-intent'}),{found:false,jobIds:[]});
  assert.equal(promptPosts,0);
});

test('the already-attempted batch keeps its original in-memory graph after a concurrent saved edit', {timeout:15000}, async t=>{
  const firstSent=Promise.withResolvers(),release=Promise.withResolvers();
  const {call,open,device,workflow}=await fixture(t,{
    async onSubmit(state){
      if(state.posts.length===1){firstSent.resolve();await release.promise;}
    },
  },release.resolve);
  const editor=await open();
  const request={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt,idempotencyKey:'two-frozen-entries',batchCount:2,mode:'async'};
  const running=call('run_workflow',request);
  void running.catch(()=>{});
  await firstSent.promise;
  let updated;
  try { updated=(await editor.call('update_workflow',{workflowId:workflow.id,params:{width:416}})).workflow; }
  finally { release.resolve(); }
  const result=await running;
  assert.equal(result.submitted,true);
  assert.equal(result.workflowUpdatedAt,workflow.updatedAt);
  assert.deepEqual(device.posts.map(p=>p.prompt[1].inputs.width),[128,128]);
  assert.equal((await call('get_workflow',{workflowId:workflow.id,liveChoices:false})).updatedAt,updated.updatedAt);
  const replay=await call('run_workflow',request);
  assert.equal(replay.replayed,true);
  assert.deepEqual(replay.jobIds,result.jobs.map(j=>j.id));
  assert.equal(device.wirePrompts.length,2);
});

test('a stale media upload reports its retained reservation and never creates a new prompt', {timeout:15000}, async t=>{
  const localCatalog={...catalog,LoadImage:{input:{required:{image:[['existing.png']]}},output:['IMAGE','MASK'],python_module:'nodes'}};
  const {raw,call,open,home}=await fixture(t,{objectInfo:localCatalog});
  const loaded={1:{class_type:'LoadImage',inputs:{image:'existing.png'}},2:graph[2]};
  const {workflow}=await call('import_workflow',{workflowJson:loaded,name:'media pinned independently',autoValidate:false});
  const inputFile=path.join(home,'native','tmp','reviewed.png');
  await writeFile(inputFile,PNG);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let promptPosts=0,uploads=0;
  const gated=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    let reply={};
    if(url.pathname==='/system_stats')reply={system:{os:'fixture'},devices:[]};
    if(url.pathname==='/queue')reply={queue_running:[],queue_pending:[]};
    if(url.pathname==='/object_info')reply=localCatalog;
    if(url.pathname==='/upload/image'&&req.method==='POST'){
      for await (const _ of req) { /* consume the authorized fixture file */ }
      ++uploads;entered.resolve();await release.promise;
      reply={type:'input',name:'reviewed.png',subfolder:''};
    }
    if(url.pathname==='/prompt'&&req.method==='POST')promptPosts++;
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(reply));
  });
  await new Promise(r=>gated.listen(0,'127.0.0.1',r));
  t.after(async()=>{release.resolve();gated.closeAllConnections();await new Promise(r=>gated.close(r));});
  await call('connect',{url:'http://127.0.0.1:'+gated.address().port,autoDetect:false});
  const editor=await open();
  const request={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt,loadArea:{image_1:inputFile},
    idempotencyKey:'retained-media-race',mode:'async'};
  const pending=raw('run_workflow',request);
  void pending.catch(()=>{});
  await entered.promise;
  let updated;
  try { updated=(await editor.call('update_workflow',{workflowId:workflow.id,description:'new reviewed metadata'})).workflow; }
  finally { release.resolve(); }
  const mismatch=stale(await pending,workflow.updatedAt,updated.updatedAt);
  assert.equal(mismatch.mediaUploadAttempted,true);
  assert.equal(mismatch.reservationRetained,true);
  assert.equal(mismatch.jobIds.length,1);
  const found=await call('find_submission',{idempotencyKey:request.idempotencyKey});
  assert.deepEqual(found.jobIds,mismatch.jobIds);
  assert.equal(found.submitted,false);
  const replay=await call('run_workflow',request);
  assert.equal(replay.replayed,true);
  assert.deepEqual(replay.jobIds,mismatch.jobIds);
  assert.equal(promptPosts,0);
  assert.equal(uploads,1);
});
