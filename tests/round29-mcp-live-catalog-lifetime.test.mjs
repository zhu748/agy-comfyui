import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createComfyMcpRuntime } from '../src/mcp/server.ts';

const endpoint='http://127.0.0.1:8179', alternate='http://127.0.0.1:8189';
const graph={
  '1':{class_type:'KSampler',inputs:{steps:12,seed:3,sampler_name:'euler'}},
  '2':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'first'}},
  '3':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'second'}},
};
const catalog={
  KSampler:{input:{required:{steps:['INT'],seed:['INT'],sampler_name:[['euler','heun']]}},output:['IMAGE'],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};
const info=async nodeType=>nodeType?{[nodeType]:catalog[nodeType]}:catalog;
const unpack=result=>result.structuredContent??JSON.parse(result.content[0].text);

async function setup(t) {
  const home=await mkdtemp(join(tmpdir(),'agy-r29-mcp-lifetime-'));
  const runtime=createComfyMcpRuntime({dataDir:home});
  runtime.client.setEndpoint(endpoint,false);
  runtime.client.getObjectInfo=info;
  const client=new Client({name:'round29-mcp',version:'1'});
  const [cw,sw]=InMemoryTransport.createLinkedPair();
  t.after(async()=>{
    await client.close();
    await runtime.shutdown();
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:70});
  });
  await runtime.server.connect(sw);
  await client.connect(cw);
  const call=(name,args,signal)=>client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:3500,signal});
  const read=async(name,args)=>{
    const result=await call(name,args);
    assert.equal(result.isError??false,false,result.content[0]?.text);
    return unpack(result);
  };
  const {workflow}=await read('import_workflow',{name:'Editor Target',workflowJson:graph,autoValidate:false});
  const args={action:'read_editor',workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt};
  const editor=(editorView,signal)=>call('ui_workflow_action',{...args,editorView},signal);
  return {runtime,call,read,editor,workflow};
}

const editorCases=[
  {view:{kind:'choices',key:'sampler',live:true,limit:1},classType:'KSampler',page:'choicePage'},
  {view:{kind:'outputs',limit:1},classType:undefined,page:'outputPage'},
];

for(const {view,classType,page} of editorCases){
  test('Studio editor '+view.kind+' lookup forwards caller cancellation',async t=>{
    const {runtime,editor}=await setup(t);
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    t.after(()=>release.resolve());
    runtime.client.getObjectInfo=async(target,signal)=>{
      entered.resolve({target,signal});
      await release.promise;
      return info(target);
    };
    const abort=new AbortController();
    const pending=editor(view,abort.signal);
    const rejected=assert.rejects(pending);
    const observed=await entered.promise;
    abort.abort();
    await rejected;
    assert.equal(observed.target,classType,'preserve exact-class versus whole-device query');
    assert.ok(observed.signal,'the device query must receive a signal');
    await t.waitFor(()=>assert.equal(observed.signal.aborted,true),{timeout:1500});
    release.resolve();
  });

  test('Studio editor '+view.kind+' discards late results and retires cursors after returning to the same URL',async t=>{
    const {runtime,editor}=await setup(t);
    const prior=unpack(await editor(view));
    assert.equal(prior[page].nextOffset,1);
    const next={...view,offset:1,revision:prior[page].revision};
    const continued=await editor(next);
    assert.equal(continued.isError??false,false);
    assert.equal(unpack(continued)[page].items.length,1);

    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    t.after(()=>release.resolve());
    runtime.client.getObjectInfo=async(target,signal)=>{
      entered.resolve({target,signal});
      await release.promise; // Simulate a response already buffered at cancellation.
      return info(target);
    };
    const pending=editor(view);
    const observed=await entered.promise;
    runtime.client.setEndpoint(alternate,false);
    runtime.client.setEndpoint(endpoint,false);
    release.resolve();
    const stale=await pending;
    assert.equal(stale.isError,true);
    assert.equal(unpack(stale).code,'COMFY_READBACK_CHANGED');
    assert.equal(unpack(stale)[page],undefined);
    assert.equal(observed.signal?.aborted,true);
    assert.equal(unpack(stale).expectedComfyUrl,endpoint);
    assert.equal(unpack(stale).currentComfyUrl,endpoint);

    runtime.client.getObjectInfo=info;
    const staleCursor=await editor(next);
    assert.equal(staleCursor.isError,true);
    assert.equal(unpack(staleCursor).code,'WORKFLOW_EDITOR_CATALOG_CHANGED');
    const fresh=unpack(await editor(view));
    assert.equal(fresh.comfyUrl,endpoint);
    assert.notEqual(fresh[page].revision,prior[page].revision);
  });
}

test('model, node, node-choice, workflow parameter and connection pages do not reuse a prior device lifetime', async t=>{
  const {runtime,call,read,workflow}=await setup(t);
  runtime.client.getModels=async()=>['first.safetensors','second.safetensors'];
  const pin={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt};
  const checks=[
    ['list_models',{type:'checkpoints',limit:1},p=>p.revision,(a,r)=>({...a,offset:1,expectedRevision:r}),'MODEL_CATALOG_CHANGED'],
    ['list_nodes',{limit:1},p=>p.revision,(a,r)=>({...a,offset:1,expectedRevision:r}),'NODE_CATALOG_CHANGED'],
    ['list_nodes',{nodeType:'KSampler',choicePage:{path:['sampler_name'],limit:1}},p=>p.choicePage.revision,
      (a,r)=>({...a,choicePage:{...a.choicePage,offset:1,expectedRevision:r}}),'NODE_CHOICES_CHANGED'],
    ['get_workflow',{...pin,parameterView:{limit:1,includeChoices:true}},p=>p.parameterPage.revision,
      (a,r)=>({...a,parameterView:{...a.parameterView,offset:1,expectedRevision:r}}),'WORKFLOW_PARAMETER_PAGE_CHANGED'],
    ['get_workflow',{...pin,connectionView:{targetNodeId:'2',inputName:'images'}},p=>p.connectionView.revision,
      (a,r)=>({...a,connectionView:{...a.connectionView,expectedRevision:r}}),'WORKFLOW_CONNECTION_REVISION_MISMATCH'],
  ];
  const storedArgs={...pin,liveChoices:false,parameterView:{includeChoices:true,limit:1}};
  const stored=(await read('get_workflow',storedArgs)).parameterPage.revision;
  const requests=[];
  for(const [name,args,rev,next,code] of checks){
    const revision=rev(await read(name,args));
    assert.match(revision,/^[a-f\d]{64}$/);
    const continuation=next(args,revision);
    assert.equal(rev(await read(name,continuation)),revision);
    requests.push({name,args,rev,revision,continuation,code});
  }
  runtime.client.setEndpoint(alternate,false);
  runtime.client.setEndpoint(endpoint,false);
  for(const {name,args,rev,revision,continuation,code} of requests){
    const stale=await call(name,continuation);
    assert.equal(stale.isError,true,name);
    assert.equal(unpack(stale).code,code);
    assert.notEqual(rev(await read(name,args)),revision);
  }
  assert.equal((await read('get_workflow',storedArgs)).parameterPage.revision,stored,
    'the selection lifetime does not affect a deliberately saved-only parameter view');
});

test('switching away and back retires an exact edge-save proof before any device read',async t=>{
  const {runtime,call,read}=await setup(t);
  const empty={class_type:'EmptyImage',inputs:{width:64,height:64,batch_size:1,color:0}};
  runtime.client.getObjectInfo=async()=>({...catalog,
    EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],output_is_list:[false],python_module:'nodes'},
  });
  const {workflow}=await read('import_workflow',{name:'Edge Target',workflowJson:{
    1:empty,2:{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'review'}},3:empty,
  },autoValidate:false});
  const pin={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt};
  const socket={targetNodeId:'2',inputName:'images'};
  const {connectionView}=await read('get_workflow',{...pin,connectionView:socket});
  const {edgePreview}=await read('get_workflow',{...pin,connectionView:{
    ...socket,expectedRevision:connectionView.revision,proposedSource:{nodeId:'3',slot:0},
  }});
  assert.equal(edgePreview.saveAsNew.status,'eligible');
  runtime.client.setEndpoint(alternate,false);
  runtime.client.setEndpoint(endpoint,false);
  let readbacks=0;
  const resolveInfo=runtime.client.getObjectInfo;
  runtime.client.getObjectInfo=(...args)=>{readbacks++;return resolveInfo(...args);};
  const id='new-reviewed-edge';
  const ret=await call('import_workflow',{edgeVariant:{sourceWorkflowId:workflow.id,
    expectedSourceUpdatedAt:workflow.updatedAt,...socket,sourceNodeId:'3',sourceSlot:0,
    expectedConnectionRevision:edgePreview.revision,proof:edgePreview.saveAsNew.proof,
    destinationWorkflowId:id,destinationName:'New Reviewed Edge',confirm:true,
  }});
  assert.equal(ret.isError,true);
  assert.equal(unpack(ret).code,'WORKFLOW_EDGE_VARIANT_PROOF_INVALID');
  assert.equal(unpack(ret).saved,false);
  assert.equal(readbacks,0);
  assert.equal(runtime.store.getWorkflow(id),undefined);
});

for(const name of ['validate_workflow','run_workflow']){
  test(name+' rejects a buffered catalog from an abandoned device selection before it can authorize execution',async t=>{
    const {runtime,call,read}=await setup(t);
    const raw={
      1:{class_type:'EmptyImage',inputs:{width:64,height:64,batch_size:1,color:0}},
      2:{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'review'}},
    };
    const available={...catalog,EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},
      output:['IMAGE'],output_is_list:[false],python_module:'nodes'}};
    runtime.client.getObjectInfo=async()=>available;
    const {workflow}=await read('import_workflow',{workflowJson:raw,name:'Workflow Execution Target',autoValidate:false});
    const pin={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt,expectedComfyUrl:endpoint};
    const checked=await read('validate_workflow',{...pin,includePlan:true});
    assert.equal(checked.valid,true,JSON.stringify(checked.issues));
    assert.equal(checked.executionPlan.comfyUrl,endpoint);
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    t.after(()=>release.resolve());
    runtime.client.getObjectInfo=async(_node,signal)=>{entered.resolve(signal);await release.promise;return available;};
    let dispatches=0;
    runtime.jobManager.submitWorkflow=async()=>{dispatches++;throw Error('fixture: unexpected prompt dispatch');};
    const key='round29-selection-swap';
    const pending=call(name,name==='run_workflow'?{...pin,idempotencyKey:key,mode:'async'}:{...pin,includePlan:true});
    const signal=await entered.promise;
    runtime.client.setEndpoint(alternate,false);
    runtime.client.setEndpoint(endpoint,false);
    release.resolve();
    const result=await pending;
    assert.equal(result.isError,true);
    assert.equal(signal.aborted,true);
    const payload=unpack(result);
    assert.equal(payload.code,'COMFY_READBACK_CHANGED');
    if(name==='validate_workflow'){
      assert.equal(payload.liveValidated,false);
      assert.equal(payload.executionPlan,undefined);
    }else{
      assert.equal(payload.submitted,false);
      assert.equal(payload.pendingConfirmation,false);
      assert.equal((await read('find_submission',{idempotencyKey:key})).found,false);
    }
    assert.equal(dispatches,0);
    assert.deepEqual(runtime.store.listJobs(),[]);
  });
}
