import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock } from './scoped/engine/mock.mjs';

const root=process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('..',import.meta.url));
const makeCatalog=()=>({
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],output_is_list:[false],python_module:'nodes'},
  ImageScale:{input:{required:{image:['IMAGE'],width:['INT'],height:['INT'],'private text':['STRING']}},output:['IMAGE'],output_is_list:[false],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_is_list:[],output_node:true,python_module:'nodes'},
  CLIPTextEncode:{input:{required:{text:['STRING']}},output:['CONDITIONING'],output_is_list:[false],python_module:'nodes'},
  ExampleUnapprovedNode:{input:{required:{}},output:['IMAGE'],output_is_list:[false],python_module:'custom_nodes.fixture'},
});
const secret='PRIVATE-WIRING-PROMPT-TEST\n'+('长字符串只供测试\n'.repeat(8500));
const image={class_type:'EmptyImage',inputs:{width:64,height:64,batch_size:1,color:0}};
const graph={
  1:image, 2:{class_type:'ImageScale',inputs:{image:['1',0],width:64,height:64,'private text':'DO NOT ECHO'},_meta:{title:'DO NOT ECHO TITLE'}},
  3:image, 4:{class_type:'ImageScale',inputs:{image:['2',0],width:64,height:64}},
  5:{class_type:'SaveImage',inputs:{images:['2',0],filename_prefix:'DO NOT ECHO FILENAME'}},
  6:{class_type:'CLIPTextEncode',inputs:{text:secret}},
  7:{class_type:'ExampleUnapprovedNode',inputs:{}},
  61:{class_type:'   ',inputs:{width:64}},
};
for(let id=8;id<=60;id++)graph[id]=image;
const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);
async function setup(t){
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-r11-wiring-'));
  const catalog=makeCatalog(),device=await mock({objectInfo:catalog}),clients=[];
  t.after(async()=>{await Promise.allSettled(clients.map(c=>c.close()));await device.stop();await rm(home,{recursive:true,force:true});});
  const open=async()=>{
    const client=new Client({name:'r11-graph-evidence',version:'1'});clients.push(client);
    await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'dist/mcp-server.mjs')],
      stderr:'pipe',env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'legacy'),AGY_COMFYUI_DATA_DIR:path.join(home,'native'),
        AGY_COMFYUI_NATIVE_HOST:'',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}}));
    const raw=(name,args)=>client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:10000});
    const call=async(name,args)=>{const r=await raw(name,args);assert.ok(!r.isError,r.content[0]?.text);return unpack(r);};
    return {raw,call,client};
  };
  const calls=await open();
  await calls.call('connect',{url:device.base,autoDetect:false});
  const {workflow}=await calls.call('import_workflow',{workflowJson:graph,name:'exact wiring target',autoValidate:false});
  return {...calls,workflow,open,catalog,device};
}
function refusal(result,code) {
  assert.equal(result.isError,true);
  const decoded=unpack(result);
  assert.equal(decoded.code,code);
  assert.equal(decoded.connectionView,undefined);
  return decoded;
}

test('read-only wiring checks the exact port with one class query or all existing source slots with one device query', {timeout:16000},async t=>{
  const {raw,call,client,device,catalog,workflow}=await setup(t);
  const tools=(await client.listTools()).tools;
  assert.ok(tools.find(x=>x.name==='comfyui_get_workflow').inputSchema.properties.connectionView);
  const request={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt};
  const read=async view=>call('get_workflow',{...request,connectionView:view});
  const net=()=>device.requests.filter(r=>r.startsWith('GET /object_info'));
  const before=net().length;
  const ports=await read({targetNodeId:'2'});
  assert.deepEqual(net().slice(before),['GET /object_info/ImageScale']);
  assert.equal(ports.id,workflow.id);
  assert.equal(ports.updatedAt,workflow.updatedAt);
  assert.equal(ports.catalogState,'available');
  assert.equal(ports.connectionView.catalogScope,'target_class');
  const wired=ports.connectionView.items.find(i=>i.inputName==='image');
  assert.deepEqual(wired.current,{state:'linked',sourceNodeId:'1',sourceSlot:0});
  assert.equal(wired.declaredType,'IMAGE');
  const literal=ports.connectionView.items.find(i=>i.inputName==='private text');
  assert.equal(literal.current.state,'literal');
  assert.equal(literal.declaration,'literal_only');
  const bytes=Buffer.byteLength(JSON.stringify(ports));
  assert.ok(!JSON.stringify(ports).includes('DO NOT ECHO'));
  assert.ok(!JSON.stringify(ports).includes('PRIVATE-WIRING'));
  const full=await call('get_workflow',{workflowId:workflow.id,includePromptGraph:true,liveChoices:false});
  const fullSize=Buffer.byteLength(JSON.stringify(full));
  assert.ok(fullSize>200_000 && bytes*50<fullSize);
  t.diagnostic('UTF-8 JSON bytes: '+fullSize+' full graph response vs '+bytes+' port page');

  const beforeSources=net().length;
  const chosen={targetNodeId:'2',inputName:'image'};
  const first=(await read({...chosen,limit:3})).connectionView;
  assert.deepEqual(net().slice(beforeSources),['GET /object_info']);
  assert.equal(first.authorizesExecution,false);
  assert.equal(first.catalogScope,'device_catalog');
  assert.equal(first.candidateCoverage,'partial','unreviewed existing node keeps coverage partial');
  assert.equal(first.items.length,3);
  assert.equal(first.nextOffset,3);
  assert.deepEqual(first.items.map(x=>x.nodeId),['1','3','8']);
  const second=(await read({...chosen,limit:24,offset:first.nextOffset,expectedRevision:first.revision})).connectionView;
  assert.equal(second.revision,first.revision);
  assert.equal(second.items.length,24);
  assert.ok([...first.items,...second.items].every(x=>!['2','4','5','7'].includes(x.nodeId)));
  catalog.EmptyImage.output[0]='MASK';
  refusal(await raw('get_workflow',{...request,connectionView:{...chosen,offset:3,expectedRevision:first.revision}}),'WORKFLOW_CONNECTION_REVISION_MISMATCH');
  assert.equal(device.wirePrompts.length,0);
  assert.equal(device.uploads.length,0);
});

test('missing catalog, exact target, and incompatible response modes remain separate evidence', {timeout:16000},async t=>{
  const {raw,call,catalog,device,workflow}=await setup(t);
  const request={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt};
  const read=async view=>call('get_workflow',{...request,connectionView:view});
  const count=()=>device.requests.filter(r=>r.startsWith('GET /object_info')).length;
  const before=count();
  const staticOnly=await read({targetNodeId:'2',inputName:'image',live:false});
  assert.equal(staticOnly.catalogState,'not_requested');
  assert.equal(staticOnly.connectionView.candidateCoverage,'not_checked');
  assert.equal(staticOnly.connectionView.total,0);
  assert.deepEqual(staticOnly.connectionView.target.current,{state:'linked',sourceNodeId:'1',sourceSlot:0});
  const missing=refusal(await raw('get_workflow',{...request,connectionView:{targetNodeId:'900'}}),'WORKFLOW_CONNECTION_TARGET_NOT_FOUND');
  assert.equal(missing.catalogState,'not_requested');
  const unusual=await read({targetNodeId:'61'});
  assert.equal(unusual.catalogState,'unavailable');
  assert.equal(unusual.connectionView.catalogScope,'none');
  assert.equal(unusual.connectionView.items.find(i=>i.inputName==='width')?.declaration,'unknown_catalog');
  assert.equal(count(),before,'static, nonexistent, and non-identifier exact targets require no device catalogue');
  refusal(await raw('get_workflow',{...request,connectionView:{targetNodeId:'2',offset:1}}),'WORKFLOW_CONNECTION_REVISION_REQUIRED');
  refusal(await raw('get_workflow',{...request,connectionView:{targetNodeId:'2'},includePromptGraph:true}),'WORKFLOW_CONNECTION_OPTION_CONFLICT');
  refusal(await raw('get_workflow',{...request,connectionView:{targetNodeId:'2'},parameterView:{}}),'WORKFLOW_CONNECTION_OPTION_CONFLICT');
  for(const key of Object.keys(catalog))delete catalog[key];
  const unavailable=await read({targetNodeId:'2',inputName:'image'});
  assert.equal(unavailable.catalogState,'unavailable');
  assert.equal(unavailable.connectionView.candidateCoverage,'not_checked');
  assert.equal(unavailable.connectionView.target.declaration,'unknown_catalog');
  assert.equal(device.wirePrompts.length,0);
});

test('a cross-process edit or device switch during live port discovery cannot return stale wiring', {timeout:16000},async t=>{
  const {raw,call,open,device,workflow}=await setup(t);
  let entered=Promise.withResolvers(),release=Promise.withResolvers();
  let promptPosts=0;
  const gate=createServer(async(req,res)=>{
    let response={};
    const pathname=new URL(req.url,'http://localhost').pathname;
    if(pathname==='/system_stats')response={system:{os:'fixture'},devices:[]};
    if(pathname==='/queue')response={queue_running:[],queue_pending:[]};
    if(pathname==='/object_info/ImageScale'){
      entered.resolve();await release.promise;response={ImageScale:makeCatalog().ImageScale};
    }
    if(pathname==='/prompt'&&req.method==='POST')promptPosts++;
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(response));
  });
  await new Promise(r=>gate.listen(0,'127.0.0.1',r));
  t.after(async()=>{release.resolve();gate.closeAllConnections();await new Promise(r=>gate.close(r));});
  await call('connect',{url:'http://127.0.0.1:'+gate.address().port,autoDetect:false});
  const editor=await open();
  const lookup=raw('get_workflow',{workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt,connectionView:{targetNodeId:'2'}});
  void lookup.catch(()=>{});
  await entered.promise;
  let newest;
  try { newest=(await editor.call('update_workflow',{workflowId:workflow.id,description:'edited during observation'})).workflow; }
  finally { release.resolve(); }
  const stale=refusal(await lookup,'WORKFLOW_REVISION_MISMATCH');
  assert.equal(stale.currentWorkflowUpdatedAt,newest.updatedAt);
  entered=Promise.withResolvers();release=Promise.withResolvers();
  const oldDevice=raw('get_workflow',{workflowId:workflow.id,expectedWorkflowUpdatedAt:newest.updatedAt,connectionView:{targetNodeId:'2'}});
  void oldDevice.catch(()=>{});
  await entered.promise;
  try { await call('connect',{url:device.base,autoDetect:false}); }
  finally { release.resolve(); }
  refusal(await oldDevice,'WORKFLOW_CONNECTION_DEVICE_CHANGED');
  assert.equal(device.wirePrompts.length+promptPosts,0);
});

test('explicit and linked legacy queries cannot silently fall back to full workflow data', {timeout:16000},async t=>{
  const {raw,call,device}=await setup(t);
  const {sessionKey}=await call('open_session',{});
  await call('connect',{sessionKey,url:device.base});
  const {workflow}=await call('import_workflow',{sessionKey,name:'guarded legacy wiring',graph:{1:image,5:{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'legacy'}}}});
  refusal(await raw('get_workflow',{sessionKey,id:workflow.id,connectionView:{targetNodeId:'5'}}),'WORKFLOW_OPTION_UNSUPPORTED');
  await call('restore_legacy',{sessionKey,confirm:true});
  refusal(await raw('get_workflow',{workflowId:workflow.id,connectionView:{targetNodeId:'5'}}),'WORKFLOW_OPTION_UNSUPPORTED');
  assert.equal(device.wirePrompts.length,0);
});
