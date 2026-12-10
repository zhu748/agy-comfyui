import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PluginStore } from '../src/store/store.ts';

const repo=fileURLToPath(new URL('..',import.meta.url));
const entry=process.env.AGY_R24_MCP_ENTRY ?? path.join(process.env.AGY_BUNDLE_DIR??repo,'dist/mcp-server.mjs');
const graph={
  '1':{class_type:'EmptyImage',inputs:{width:64,height:64,batch_size:1,color:0}},
  '2':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'round24'}},
};
const catalog={
  EmptyImage:{python_module:'nodes',input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE']},
  SaveImage:{python_module:'nodes',input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true},
};

async function fixture(t) {
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-r24-mcp-'));
  const data=path.join(home,'native'),clients=[],device={requests:[],gated:undefined,pending:[]};
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    device.requests.push(req.method+' '+url.pathname);
    let body={};
    if(url.pathname==='/object_info'){
      if(device.gated){const gate=device.gated;gate.arrived.resolve();await gate.release.promise;}
      body=catalog;
    } else if(url.pathname==='/queue' && req.method==='GET') body={queue_pending:device.pending,queue_running:[]};
    else if(url.pathname==='/system_stats') body={system:{os:'fixture'},devices:[]};
    else if(url.pathname.startsWith('/api/userdata/')) body=decodeURIComponent(url.pathname.slice('/api/userdata/'.length));
    if(req.method==='POST')for await(const _ of req){/* receipt only */}
    if(!res.destroyed){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(body));}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  device.url='http://127.0.0.1:'+server.address().port;
  const open=async()=>{
    const c=new Client({name:'round24-mcp-control-evidence',version:'1'});clients.push(c);
    await c.connect(new StdioClientTransport({command:process.execPath,cwd:repo,
      args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],stderr:'pipe',
      env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'legacy'),
        AGY_COMFYUI_DATA_DIR:data,AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_NATIVE_HOST:''}}));
    const raw=(name,args)=>c.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:8000});
    const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);
    const call=async(name,args)=>{const r=await raw(name,args);assert.ok(!r.isError,r.content[0]?.text);return unpack(r);};
    return {c,raw,call,unpack};
  };
  t.after(async()=>{
    device.gated?.release.resolve();
    await Promise.allSettled(clients.map(c=>c.close()));
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await rm(home,{recursive:true,force:true});
  });
  const first=await open();
  await first.call('connect',{url:device.url,autoDetect:false});
  return {...first,open,device,data};
}

test('stdio ordinary detail, graph, paged topology and output readback honor the saved-workflow pin', {timeout:18000}, async t=>{
  const {c,raw,call,unpack,open,device}=await fixture(t);
  const advertised=(await c.listTools()).tools.find(tool=>tool.name==='comfyui_get_workflow');
  assert.equal(advertised.inputSchema.properties.expectedWorkflowUpdatedAt.type,'string');
  const legacy=(await call('open_session',{})).sessionKey;
  const old=(await call('import_workflow',{sessionKey:legacy,name:'round24 old copy',graph})).workflow;
  const {workflow}=await call('import_workflow',{name:old.id,workflowJson:graph,autoValidate:false});
  await call('restore_legacy',{sessionKey:legacy,confirm:true});
  const qualified='native:'+workflow.id;
  const pin={workflowId:qualified,expectedWorkflowUpdatedAt:workflow.updatedAt,expectedComfyUrl:device.url};
  const opts={...pin,liveChoices:false};
  const detail=await call('get_workflow',opts);
  assert.equal(detail.id,qualified);
  assert.equal(detail.updatedAt,pin.expectedWorkflowUpdatedAt);
  assert.equal(detail.apiPrompt,undefined);
  const topology=await call('get_workflow',{...opts,includeTopology:true,topologyLimit:1});
  assert.equal(topology.topologyNextOffset,1);
  const topology2=await call('get_workflow',{...opts,includeTopology:true,topologyOffset:topology.topologyNextOffset,topologyLimit:1});
  assert.equal(topology2.topology.length,1);
  assert.notDeepEqual(topology2.topology,topology.topology);
  const exact=await call('get_workflow',{...opts,includePromptGraph:true});
  assert.deepEqual(exact.apiPrompt,graph);
  const outputs=await call('get_workflow',{...opts,includeOutputNodes:true});
  assert.deepEqual(outputs.outputNodes.map(o=>o.id),['2']);
  assert.equal(outputs.comfyUrl,device.url);
  const notExact=await raw('get_workflow',{...opts,workflowId:' '+workflow.id});
  assert.equal(unpack(notExact).code,'WORKFLOW_REVISION_REQUIRES_SAVED_ID');
  const refusedLegacy=await raw('get_workflow',{...opts,workflowId:'legacy:'+old.id});
  assert.equal(unpack(refusedLegacy).code,'WORKFLOW_OPTION_UNSUPPORTED');

  const other=await open();
  const gate={arrived:Promise.withResolvers(),release:Promise.withResolvers()};
  device.gated=gate;
  const pending=raw('get_workflow',{...pin,includeOutputNodes:true,includePromptGraph:true});
  // Ensure the queued MCP request is observed even if a test assertion fails while it runs.
  void pending.catch(()=>{});
  await gate.arrived.promise;
  let next;
  try { next=(await other.call('update_workflow',{workflowId:qualified,params:{width:128}})).workflow; }
  finally { gate.release.resolve();device.gated=undefined; }
  const stale=await pending;
  assert.equal(stale.isError,true);
  const err=unpack(stale);
  assert.equal(err.code,'WORKFLOW_REVISION_MISMATCH');
  assert.equal(err.currentWorkflowUpdatedAt,next.updatedAt);
  assert.equal(err.apiPrompt,undefined);
  assert.equal(err.topology,undefined);
  assert.equal(err.outputNodes,undefined);
  assert.equal(device.requests.filter(s=>s.startsWith('POST ')).length,0);
});

test('stdio refuses apparent exact targets on global controls before any device dispatch', {timeout:12000},async t=>{
  const {raw,call,unpack,device,data}=await fixture(t);
  const {workflow}=await call('import_workflow',{name:'control fixture',workflowJson:graph,autoValidate:false});
  const jobId='round24-local-job';
  new PluginStore(data).saveJob({id:jobId,promptId:'exact-prompt',clientId:'fixture',comfyUrl:device.url,
    workflowName:'control fixture',mode:'async',status:'completed',createdAt:new Date().toISOString(),
    outputs:[],progress:{isDeterminate:true,percent:100,label:'complete'}});
  device.pending=[[1,'exact-prompt',graph,{},['2']]];
  const snapshot=()=>device.requests.filter(s=>s!=='GET /ws');
  const before=snapshot();
  const options={expectedComfyUrl:device.url,confirm:true};
  const refusals=[
    ['control',{action:'clear_pending_queue',promptId:'exact-prompt'}],
    ['control',{action:'interrupt_current',promptId:'exact-prompt'}],
    ['control',{action:'free_vram',workflowId:workflow.id}],
    ['control',{action:'sync_userdata_workflows',filename:'single.json'}],
    ['control',{action:'save_userdata_workflow',workflowId:workflow.id,promptId:'exact-prompt'}],
    ['ui_job_action',{action:'clear_pending_queue',jobId}],
    ['ui_job_action',{action:'interrupt_current',jobId}],
    ['ui_job_action',{action:'free_memory',idempotencyKey:'looks-like-a-target'}],
  ];
  for(const [name,args] of refusals){
    const r=await raw(name,{...options,...args});
    assert.equal(r.isError,true,r.content[0]?.text);
    assert.equal(unpack(r).receipt.requestStatus,'not_sent');
    assert.equal(unpack(r).receipt.reason,'incompatible_control_target');
  }
  assert.deepEqual(snapshot(),before);
  const valid=await call('control',{...options,action:'free_vram'});
  assert.equal(valid.ok,true);
  assert.deepEqual(snapshot(),[...before,'POST /free']);
});

test('stdio managed batch rejects mismatched or blank entry targets rather than acting on a whole batch', {timeout:12000},async t=>{
  const {raw,call,unpack,device}=await fixture(t);
  const {workflow}=await call('import_workflow',{name:'paused control batch',workflowJson:graph,autoValidate:false});
  const {batch}=await call('run_workflow',{workflowId:workflow.id,mode:'async',managedBatch:true,startPaused:true,batchCount:2});
  assert.equal(batch.paused,true);
  const batchId=batch.id,jobId=batch.entries[0].jobId;
  const requests=[
    {action:'cancel',batchId,jobId,confirm:true},
    {action:'pause',batchId,jobId},
    {action:'retry_failed',batchId,jobId:'',confirm:true,idempotencyKey:'not-reserved'},
    {action:'retry_failed',batchId,jobId:'   ',confirm:true},
  ];
  const requestSnapshot=()=>device.requests.filter(row=>row!=='GET /ws');
  const before=requestSnapshot();
  for(const args of requests){
    const result=await raw('batch_control',args);
    assert.equal(result.isError,true);
    assert.equal(unpack(result).code,'BATCH_CONTROL_TARGET_CONFLICT');
    assert.equal(unpack(result).submitted,false);
  }
  assert.deepEqual(requestSnapshot(),before);
  const actual=(await call('batch_control',{action:'get',batchId})).batch;
  assert.deepEqual(actual.entries.map(entry=>entry.status),batch.entries.map(entry=>entry.status));
  assert.equal(actual.paused,true);
  assert.equal((await call('find_submission',{idempotencyKey:'not-reserved'})).found,false);
});
