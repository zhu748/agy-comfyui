import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock} from './scoped/engine/mock.mjs';

const bundleDir=process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('..',import.meta.url));
const chatMeta='antigravity.google/root_conversation_id';
const makeCatalog=()=>({
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],output_is_list:[false],python_module:'nodes'},
  ImageScale:{input:{required:{image:['IMAGE'],width:['INT'],height:['INT']}},output:['IMAGE'],output_is_list:[false],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_is_list:[],output_node:true,python_module:'nodes'},
  LoadImage:{input:{required:{image:[['agy-comfyui/source-private-input.png']]}},output:['IMAGE','MASK'],output_is_list:[false,false],python_module:'nodes'},
});
const privateMeta='SOURCE TITLE NOT FOR THE VARIANT';
const privateNote='SOURCE NOTES NOT FOR THE VARIANT';
const privateLiteral='AgyR13-fixture-literal';
const empty={class_type:'EmptyImage',inputs:{width:64,height:64,batch_size:1,color:0}};
const graph={
  1:empty,
  2:{class_type:'ImageScale',inputs:{image:['1',0],width:64,height:64},_meta:{title:privateMeta}},
  3:empty,
  4:{class_type:'SaveImage',inputs:{images:['2',0],filename_prefix:privateLiteral}},
};
const contextA='edge-r13-review-A',contextB='edge-r13-review-B';
const target={targetNodeId:'2',inputName:'image'};
const source={nodeId:'3',slot:0};
const decode=r=>r.structuredContent??JSON.parse(r.content[0].text);
const proofOf=r=>r.edgePreview.saveAsNew;
async function setup(t,{clock=false}={}){
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-r13-save-'));
  const data=path.join(home,'native'),workflows=path.join(data,'workflows'),skills=path.join(data,'skills'),clockFile=path.join(home,'clock-offset-ms');
  const catalog=makeCatalog(),device=await mock({objectInfo:catalog}),clients=[];
  t.after(async()=>{await Promise.allSettled(clients.map(c=>c.close()));await device.stop();await rm(home,{recursive:true,force:true});});
  const shim=path.join(home,'controlled-clock.cjs');
  if(clock) {
    await writeFile(clockFile,'0');
    await writeFile(shim,"const fs=require('node:fs');const now=Date.now;Date.now=()=>now()+Number(fs.readFileSync(process.env.AGY_R13_TEST_CLOCK,'utf8'));");
  }
  const open=async({controlledClock=false}={})=>{
    const client=new Client({name:'r13-reviewed-save',version:'1'});clients.push(client);
    const args=[...(controlledClock?['--require',shim]:[]),path.join(bundleDir,'dist/mcp-server.mjs')];
    await client.connect(new StdioClientTransport({command:process.execPath,args,stderr:'pipe',env:{...process.env,HOME:home,USERPROFILE:home,
      AGY_COMFY_HOME:path.join(home,'legacy'),AGY_COMFYUI_DATA_DIR:data,AGY_COMFYUI_NATIVE_HOST:'',
      AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1',...(controlledClock?{AGY_R13_TEST_CLOCK:clockFile}:{})}}));
    const raw=(name,args,context=contextA)=>client.callTool({name:'comfyui_'+name,arguments:args,_meta:{[chatMeta]:context}},undefined,{timeout:10000});
    const call=async(name,args,context)=>{
      const r=await raw(name,args,context);assert.ok(!r.isError,r.content[0]?.text);return decode(r);
    };
    return {raw,call,client};
  };
  const c=await open({controlledClock:clock});
  await c.call('connect',{url:device.base,autoDetect:false});
  const importNative=async(workflowJson=graph,name='R13 original')=>(await c.call('import_workflow',
    {workflowJson,name,autoValidate:true,notes:privateNote,description:'Source-only description'})).workflow;
  const workflow=await importNative();
  return {...c,workflow,importNative,open,catalog,device,clockFile,workflows,skills};
}
async function review(c,workflow=c.workflow){
  const pin={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt};
  const {connectionView}=await c.call('get_workflow',{...pin,connectionView:target});
  return c.call('get_workflow',{...pin,connectionView:{...target,expectedRevision:connectionView.revision,proposedSource:source}});
}
function makeRequest(w,r,id='r13-exact-draft',name='R13 Exact Draft') {
  const s=proofOf(r);
  assert.equal(s.status,'eligible',JSON.stringify(r.edgePreview));
  assert.match(s.proof,/^\d{13}\.[a-f0-9]{64}\.[a-f0-9]{64}$/);
  assert.ok(Date.parse(s.expiresAt)>Date.now());
  return {edgeVariant:{
    sourceWorkflowId:w.id,expectedSourceUpdatedAt:w.updatedAt,...target,
    sourceNodeId:source.nodeId,sourceSlot:source.slot,expectedConnectionRevision:r.edgePreview.revision,proof:s.proof,
    destinationWorkflowId:id,destinationName:name,confirm:true,
  }};
}
function refuse(result,code){
  assert.equal(result.isError,true);
  const r=decode(result);
  assert.equal(r.code,code);
  assert.equal(r.saved,false);
  assert.equal(r.submitted,false);
  assert.equal(r.authorizesExecution,false);
  assert.ok(!r.workflow&&!r.edgePreview&&!r.apiPrompt);
  return r;
}
const zeroEffects=c=>assert.deepEqual(c.device.requests.filter(r=>r.startsWith('POST ')),[]);

test('R13 end-user saves exactly the reviewed edge as a new unverified native template', {timeout:16000},async t=>{
  const c=await setup(t);
  const originFile=path.join(c.workflows,c.workflow.id+'.json');
  const sourceBytes=await readFile(originFile);
  const before=await c.call('get_workflow',{workflowId:c.workflow.id,includePromptGraph:true,liveChoices:false});
  assert.equal(before.verified,true);
  assert.equal(before.notes,privateNote);
  assert.equal(before.apiPrompt['2']._meta.title,privateMeta);
  const preview=await review(c);
  assert.deepEqual(await readdir(c.workflows),[c.workflow.id+'.json'],'preview never writes a template');
  const listed=(await c.client.listTools()).tools.find(t=>t.name==='comfyui_import_workflow');
  assert.ok(listed.inputSchema.properties.edgeVariant);
  const args=makeRequest(c.workflow,preview,'r13-explicit-id','Human name deliberately differs');
  const orphan=path.join(c.skills,'r13-orphan');
  await mkdir(orphan,{recursive:true});
  const orphanNote=path.join(orphan,'SKILL.md');
  await writeFile(orphanNote,'pre-existing file must not be adopted');
  refuse(await c.raw('import_workflow',makeRequest(c.workflow,preview,'r13-orphan')),'WORKFLOW_EDGE_VARIANT_DESTINATION_EXISTS');
  assert.equal(await readFile(orphanNote,'utf8'),'pre-existing file must not be adopted');
  assert.deepEqual(await readdir(c.workflows),[c.workflow.id+'.json']);
  const skillNames=await readdir(c.skills);
  const cut=c.device.requests.length;
  const saved=await c.call('import_workflow',args);
  assert.deepEqual(c.device.requests.slice(cut),['GET /object_info']);
  assert.deepEqual(await readdir(c.skills),skillNames);
  assert.deepEqual(Object.keys(saved).sort(),['authorizesExecution','imported','saved','submitted','workflow']);
  assert.equal(saved.saved,true);
  assert.equal(saved.submitted,false);
  assert.equal(saved.authorizesExecution,false);
  assert.deepEqual(saved.workflow,{id:'r13-explicit-id',name:'Human name deliberately differs',updatedAt:saved.workflow.updatedAt,verified:false});
  assert.equal(JSON.stringify(saved).includes(privateLiteral),false);
  assert.ok(Buffer.byteLength(JSON.stringify(saved))<512);
  assert.deepEqual(await readFile(originFile),sourceBytes);
  const peer=await c.open();
  const copy=await peer.call('get_workflow',{workflowId:saved.workflow.id,includePromptGraph:true,liveChoices:false});
  assert.equal(copy.verified,false);
  assert.equal(copy.notes,undefined);
  assert.equal(copy.skillFiles.length,0);
  assert.notEqual(copy.description,before.description);
  const projected=Object.fromEntries(Object.entries(before.apiPrompt).map(([id,n])=>[id,{class_type:n.class_type,inputs:{...n.inputs}}]));
  projected['2'].inputs.image=[source.nodeId,source.slot];
  assert.deepEqual(copy.apiPrompt,projected);
  const unchanged=await peer.call('get_workflow',{workflowId:c.workflow.id,includePromptGraph:true,liveChoices:false});
  assert.equal(unchanged.updatedAt,before.updatedAt);
  assert.deepEqual(unchanged.apiPrompt,before.apiPrompt);
  refuse(await c.raw('import_workflow',args),'WORKFLOW_EDGE_VARIANT_DESTINATION_EXISTS');
  assert.deepEqual(new Set(await readdir(c.workflows)),new Set([c.workflow.id+'.json','r13-explicit-id.json']));
  zeroEffects(c);
});

test('R13 rejects changed tuple, proof, owner, server lifetime and stale relevant catalogue', {timeout:16000},async t=>{
  const c=await setup(t);
  const preview=await review(c);
  const args=makeRequest(c.workflow,preview);
  const cut=c.device.requests.length;
  const altered=structuredClone(args);altered.edgeVariant.sourceSlot=1;
  refuse(await c.raw('import_workflow',altered),'WORKFLOW_EDGE_VARIANT_PROOF_INVALID');
  const forged=structuredClone(args);forged.edgeVariant.proof=forged.edgeVariant.proof.replace(/.$/,ch=>ch==='0'?'1':'0');
  refuse(await c.raw('import_workflow',forged),'WORKFLOW_EDGE_VARIANT_PROOF_INVALID');
  refuse(await c.raw('import_workflow',args,contextB),'WORKFLOW_EDGE_VARIANT_PROOF_INVALID');
  const peer=await c.open();
  refuse(await peer.raw('import_workflow',args),'WORKFLOW_EDGE_VARIANT_PROOF_INVALID');
  assert.equal(c.device.requests.length,cut,'proof abuse must not start a device read');

  c.catalog.SaveImage.description='A new definition outside the target socket.';
  const afterPeer=(await c.call('get_workflow',{workflowId:c.workflow.id,connectionView:target})).connectionView;
  assert.equal(afterPeer.revision,args.edgeVariant.expectedConnectionRevision,'R11 candidate projection still matches');
  refuse(await c.raw('import_workflow',args),'WORKFLOW_EDGE_VARIANT_EVIDENCE_CHANGED');
  assert.deepEqual(await readdir(c.workflows),[c.workflow.id+'.json']);
  zeroEffects(c);
});

test('R13 denies persistence of a graph requiring non-portable media authorization', {timeout:16000},async t=>{
  const c=await setup(t);
  const suspect=await c.importNative({...graph,5:{class_type:'LoadImage',inputs:{image:'agy-comfyui/source-private-input.png'}}},'R13 private managed receipt');
  const preview=await review(c,suspect);
  assert.equal(preview.edgePreview.socketCompatibility,'matched');
  assert.ok(['preview_issues','policy_not_portable'].includes(proofOf(preview).status));
  assert.equal(proofOf(preview).proof,undefined);
  assert.ok(!JSON.stringify(preview).includes('source-private-input.png'));
  assert.equal((await readdir(c.workflows)).length,2);
  zeroEffects(c);
});

test('R13 rechecks the source version during a save and the proof deadline after a slow catalog read', {timeout:16000},async t=>{
  const c=await setup(t,{clock:true});
  let entered=Promise.withResolvers(),release=Promise.withResolvers(),hold=false,promptPosts=0;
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
  const peer=await c.open(),before=c.workflow;
  const args=makeRequest(before,await review(c,before));
  hold=true;
  const saving=c.raw('import_workflow',args);void saving.catch(()=>{});
  await entered.promise;
  let newest;
  try {newest=(await peer.call('update_workflow',{workflowId:before.id,description:'changed during catalog check'})).workflow;}
  finally {release.resolve();}
  refuse(await saving,'WORKFLOW_EDGE_VARIANT_SOURCE_CHANGED');
  assert.deepEqual(await readdir(c.workflows),[before.id+'.json']);

  hold=false;
  const preview=await review(c,newest);
  const expiring=makeRequest(newest,preview);
  assert.ok(Date.parse(proofOf(preview).expiresAt)-Date.now()<=5*60_000);
  entered=Promise.withResolvers();release=Promise.withResolvers();hold=true;
  const slow=c.raw('import_workflow',expiring);void slow.catch(()=>{});
  await entered.promise;
  try {await writeFile(c.clockFile,'301000');}
  finally {release.resolve();}
  refuse(await slow,'WORKFLOW_EDGE_VARIANT_PROOF_INVALID');
  assert.deepEqual(await readdir(c.workflows),[before.id+'.json']);
  assert.equal(promptPosts,0);
  zeroEffects(c);
});
