import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock} from './scoped/engine/mock.mjs';

const bundleDir=process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('..',import.meta.url));
const privateValue='PRIVATE_VALUE_MUST_NOT_BE_RETURNED';
const unknownType='PrivateUnlistedNodeClass77';
const makeCatalog=()=>({
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],output_is_list:[false],python_module:'nodes'},
  ImageScale:{input:{required:{image:['IMAGE'],width:['INT'],height:['INT']},optional:{caption:['STRING']}},output:['IMAGE'],output_is_list:[false],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_is_list:[],output_node:true,python_module:'nodes'},
});
const empty={class_type:'EmptyImage',inputs:{width:64,height:64,batch_size:1,color:0}};
const graph={
  1:empty,
  2:{class_type:'ImageScale',inputs:{image:['1',0],width:64,height:64,caption:privateValue}},
  3:empty,
  4:{class_type:'ImageScale',inputs:{image:['2',0],width:64,height:64}},
  5:{class_type:'SaveImage',inputs:{images:['2',0],filename_prefix:'fixture'}},
};
for(let id=6;id<=35;id++)graph[id]=empty;
const target={targetNodeId:'2',inputName:'image'};
const decode=r=>r.structuredContent??JSON.parse(r.content[0].text);
const noEffects={persisted:false,submitted:false,authorizesExecution:false};
async function setup(t){
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-r12-edge-'));
  const catalog=makeCatalog(),device=await mock({objectInfo:catalog}),clients=[];
  t.after(async()=>{await Promise.allSettled(clients.map(c=>c.close()));await device.stop();await rm(home,{recursive:true,force:true});});
  const open=async()=>{
    const client=new Client({name:'r12-read-only-edge',version:'1'});clients.push(client);
    await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(bundleDir,'dist/mcp-server.mjs')],
      stderr:'pipe',env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'legacy'),AGY_COMFYUI_DATA_DIR:path.join(home,'native'),
        AGY_COMFYUI_NATIVE_HOST:'',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}}));
    const raw=(name,args)=>client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:10000});
    const call=async(name,args)=>{const r=await raw(name,args);assert.ok(!r.isError,r.content[0]?.text);return decode(r);};
    return {raw,call,client};
  };
  const c=await open();
  await c.call('connect',{url:device.base,autoDetect:false});
  const importNative=async(workflowJson=graph,name='R12 Wiring')=>(await c.call('import_workflow',{workflowJson,name,autoValidate:false})).workflow;
  return {...c,workflow:await importNative(),importNative,open,catalog,device};
}
const pin=workflow=>({workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt});
const getView=(c,workflow,view={})=>c.call('get_workflow',{...pin(workflow),connectionView:{...target,...view}});
const proposal=(workflow,cursor,source='35',options={})=>({...pin(workflow),connectionView:{...target,expectedRevision:cursor,proposedSource:{nodeId:source,slot:0},...options}});
function refused(response,code,{legacy=false}={}){
  assert.equal(response.isError,true);
  const result=decode(response);
  assert.equal(result.code,code);
  assert.ok(result.edgePreview===undefined&&result.connectionView===undefined&&result.apiPrompt===undefined);
  if(!legacy)for(const [key,value] of Object.entries(noEffects)) assert.equal(result[key],value);
  return result;
}

test('R12 checks an exact candidate from a later page and previews one edge without saving or executing', {timeout:16000},async t=>{
  const c=await setup(t);
  const {connectionView}=await getView(c,c.workflow,{limit:2});
  assert.deepEqual(connectionView.items.map(i=>i.nodeId),['1','3']);
  const laterPage=(await getView(c,c.workflow,{offset:26,expectedRevision:connectionView.revision})).connectionView;
  assert.ok(laterPage.items.some(i=>i.nodeId==='35'));
  const cut=c.device.requests.length;
  const result=await c.call('get_workflow',proposal(c.workflow,connectionView.revision));
  const {edgePreview:preview}=result;
  assert.deepEqual(c.device.requests.slice(cut),['GET /object_info']);
  assert.equal(result.updatedAt,c.workflow.updatedAt);
  assert.equal(preview.mode,'hypothetical_only');
  assert.equal(preview.socketCompatibility,'matched');
  assert.equal(preview.declaredType,'IMAGE');
  assert.deepEqual(preview.before,{state:'linked',sourceNodeId:'1',sourceSlot:0});
  assert.deepEqual(preview.after,{state:'linked',sourceNodeId:'35',sourceSlot:0});
  assert.equal(preview.revision,connectionView.revision);
  for(const [key,value] of Object.entries(noEffects))assert.equal(preview[key],value);
  assert.equal(preview.validation.scope,'whole_saved_graph');
  assert.equal(preview.validation.baseline.nodeCount,35);
  assert.deepEqual(preview.validation.baseline,preview.validation.hypothetical);
  assert.equal(preview.validation.modelFiles,'not_checked');
  assert.equal(preview.validation.deviceExecution,'not_checked');
  assert.ok(Buffer.byteLength(JSON.stringify(result))<1700);
  assert.ok(!JSON.stringify(result).includes(privateValue)&&!('apiPrompt' in result)&&!('proposedGraph' in preview));

  const peer=await c.open();
  const saved=await peer.call('get_workflow',{workflowId:c.workflow.id,includePromptGraph:true,liveChoices:false});
  assert.equal(saved.updatedAt,c.workflow.updatedAt);
  assert.deepEqual(saved.apiPrompt['2'].inputs.image,['1',0]);
  assert.equal(saved.apiPrompt['2'].inputs.caption,privateValue);
  assert.equal(c.device.wirePrompts.length,0);
  assert.equal(c.device.uploads.length,0);
});

test('R12 fails closed on missing pins, unapproved/out-of-date candidates, no-op and unavailable catalog', {timeout:16000},async t=>{
  const c=await setup(t);
  const cursor=(await getView(c,c.workflow)).connectionView.revision;
  const p=proposal(c.workflow,cursor);
  let cut=c.device.requests.length;
  const {expectedWorkflowUpdatedAt,...noSavedPin}=p;
  refused(await c.raw('get_workflow',noSavedPin),'WORKFLOW_CONNECTION_PROPOSAL_REVISIONS_REQUIRED');
  refused(await c.raw('get_workflow',proposal(c.workflow,undefined)),'WORKFLOW_CONNECTION_PROPOSAL_REVISIONS_REQUIRED');
  refused(await c.raw('get_workflow',proposal(c.workflow,cursor,'35',{live:false})),'WORKFLOW_CONNECTION_PROPOSAL_REQUIRES_LIVE');
  refused(await c.raw('get_workflow',proposal(c.workflow,cursor,'35',{offset:0})),'WORKFLOW_CONNECTION_PROPOSAL_OPTIONS_REQUIRED');
  refused(await c.raw('get_workflow',{...p,includePromptGraph:true}),'WORKFLOW_CONNECTION_OPTION_CONFLICT');
  assert.equal(c.device.requests.length,cut);
  refused(await c.raw('get_workflow',proposal(c.workflow,cursor,'4')),'WORKFLOW_CONNECTION_PROPOSAL_CANDIDATE_UNVERIFIED');
  refused(await c.raw('get_workflow',proposal(c.workflow,cursor,'1')),'WORKFLOW_CONNECTION_PROPOSAL_EDGE_UNCHANGED');
  const ports=(await getView(c,c.workflow,{inputName:undefined})).connectionView.revision;
  refused(await c.raw('get_workflow',proposal(c.workflow,ports)),'WORKFLOW_CONNECTION_REVISION_MISMATCH');
  c.catalog.EmptyImage.output[0]='MASK';
  refused(await c.raw('get_workflow',p),'WORKFLOW_CONNECTION_REVISION_MISMATCH');
  for(const key of Object.keys(c.catalog))delete c.catalog[key];
  cut=c.device.requests.length;
  const dead=refused(await c.raw('get_workflow',p),'WORKFLOW_CONNECTION_PROPOSAL_CATALOG_UNAVAILABLE');
  assert.equal(dead.catalogState,'unavailable');
  assert.deepEqual(c.device.requests.slice(cut),['GET /object_info']);
  assert.equal(c.device.wirePrompts.length,0);
  assert.equal(c.device.uploads.length,0);
});

test('R12 redacts whole-graph policy/validation issues, so a matching socket does not imply readiness', {timeout:16000},async t=>{
  const c=await setup(t);
  const wf=await c.importNative({...graph,36:{class_type:unknownType,inputs:{password:privateValue}}},'R12 extra unlisted node');
  const cursor=(await getView(c,wf)).connectionView.revision;
  const result=await c.call('get_workflow',proposal(wf,cursor));
  const preview=result.edgePreview;
  assert.equal(preview.socketCompatibility,'matched');
  assert.equal(preview.authorizesExecution,false);
  assert.ok(!JSON.stringify(result).includes(privateValue)&&!JSON.stringify(result).includes(unknownType));
  assert.equal(preview.validation.baseline.issueCounts.MISSING_NODE_TYPE,1);
  assert.equal(preview.validation.hypothetical.issueCounts.MISSING_NODE_TYPE,1);
  assert.equal(preview.validation.hypothetical.status,'issues_found');
  assert.notEqual(preview.validation.localPolicy.status,'no_errors_found');
  assert.equal(c.device.wirePrompts.length,0);
  assert.equal(c.device.uploads.length,0);
});

test('R12 distinguishes an original cycle from its hypothetical repair without changing the saved graph', {timeout:16000},async t=>{
  const c=await setup(t);
  const wf=await c.importNative({...graph,2:{...graph['2'],inputs:{...graph['2'].inputs,image:['4',0]}}},'R12 cyclic target');
  const view=(await getView(c,wf)).connectionView;
  assert.equal(view.existingCycle,true);
  const {edgePreview}=await c.call('get_workflow',proposal(wf,view.revision));
  assert.equal(edgePreview.validation.baseline.issueCounts.GRAPH_CYCLE,1);
  assert.equal(edgePreview.validation.baseline.status,'issues_found');
  assert.equal(edgePreview.validation.hypothetical.issueCounts.GRAPH_CYCLE,undefined);
  const original=(await getView(c,wf)).connectionView;
  assert.equal(original.existingCycle,true);
  assert.deepEqual(original.target.current,{state:'linked',sourceNodeId:'4',sourceSlot:0});
  assert.equal(c.device.wirePrompts.length,0);
  assert.equal(c.device.uploads.length,0);
});

test('R12 refuses a concurrent saved edit and device epoch switch after starting live proposal evidence', {timeout:16000},async t=>{
  const c=await setup(t);
  const {workflow}=c;
  let entered=Promise.withResolvers(),release=Promise.withResolvers();
  let hold=false, promptPosts=0;
  const gate=createServer(async(req,res)=>{
    let body={};
    const pathname=new URL(req.url,'http://localhost').pathname;
    if(pathname==='/system_stats')body={system:{os:'fixture'},devices:[]};
    if(pathname==='/queue')body={queue_running:[],queue_pending:[]};
    if(pathname==='/object_info'){
      if(hold){entered.resolve();await release.promise;}
      body=makeCatalog();
    }
    if(req.method==='POST')promptPosts++;
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(body));
  });
  await new Promise(r=>gate.listen(0,'127.0.0.1',r));
  t.after(async()=>{release.resolve();gate.closeAllConnections();await new Promise(r=>gate.close(r));});
  await c.call('connect',{url:'http://127.0.0.1:'+gate.address().port,autoDetect:false});
  const cursor=(await getView(c,workflow)).connectionView.revision;
  const peer=await c.open();
  hold=true;
  const concurrent=c.raw('get_workflow',proposal(workflow,cursor));void concurrent.catch(()=>{});
  await entered.promise;
  let newer;
  try{newer=(await peer.call('update_workflow',{workflowId:workflow.id,description:'concurrent revision'})).workflow;}
  finally{release.resolve();}
  const stale=refused(await concurrent,'WORKFLOW_REVISION_MISMATCH');
  assert.equal(stale.currentWorkflowUpdatedAt,newer.updatedAt);

  hold=false;
  const newerCursor=(await getView(c,newer)).connectionView.revision;
  entered=Promise.withResolvers();release=Promise.withResolvers();hold=true;
  const oldDevice=c.raw('get_workflow',proposal(newer,newerCursor));void oldDevice.catch(()=>{});
  await entered.promise;
  try{await c.call('connect',{url:c.device.base,autoDetect:false});}
  finally{release.resolve();}
  refused(await oldDevice,'WORKFLOW_CONNECTION_DEVICE_CHANGED');
  assert.equal(promptPosts+c.device.wirePrompts.length,0);
  assert.equal(c.device.uploads.length,0);
});

test('R12 native proposal is explicitly refused for direct and linked legacy workflow reads', {timeout:16000},async t=>{
  const c=await setup(t);
  const {sessionKey}=await c.call('open_session',{});
  await c.call('connect',{sessionKey,url:c.device.base});
  const {workflow}=await c.call('import_workflow',{sessionKey,name:'guarded R12 negative',graph:{1:empty,2:graph['2'],3:empty,5:graph['5']}});
  const req=proposal({...workflow,updatedAt:c.workflow.updatedAt},'1'.repeat(64),'3');
  refused(await c.raw('get_workflow',{sessionKey,...req}),'WORKFLOW_OPTION_UNSUPPORTED',{legacy:true});
  await c.call('restore_legacy',{sessionKey,confirm:true});
  refused(await c.raw('get_workflow',req),'WORKFLOW_OPTION_UNSUPPORTED',{legacy:true});
  assert.equal(c.device.wirePrompts.length,0);
  assert.equal(c.device.uploads.length,0);
});
