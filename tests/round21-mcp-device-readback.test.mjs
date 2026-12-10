import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PluginStore } from '../src/store/store.ts';
import { StudioContexts } from '../src/merged/context.ts';
import { mock } from './scoped/engine/mock.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const root = process.env.AGY_BUNDLE_DIR ?? repo;
const entry = process.env.AGY_R21_MCP_ENTRY ?? path.join(root,'dist/mcp-server.mjs');
process.env.AGY_COMFYUI_NO_POINTER = '1';

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(),'agy-r21-mcp-'));
  const legacy = path.join(home,'legacy'), data = path.join(home,'data');
  const _meta={'antigravity.google/root_conversation_id':'review-fixture'};
  const {contextId} = await new StudioContexts(legacy,{nativeHost:true}).resolve({_meta});
  const store=new PluginStore(data);
  store.updateSettings({autoDetect:false});
  const client=new Client({name:'round21-mcp-readback',version:'1'});
  t.after(async()=>{await client.close().catch(()=>{});await rm(home,{recursive:true,force:true});});
  await client.connect(new StdioClientTransport({command:process.execPath,cwd:repo,stderr:'pipe',
    args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:legacy,AGY_COMFYUI_DATA_DIR:data,
      AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1'}}));
  function raw(name,args={}) {return client.callTool({name:'comfyui_'+name,arguments:args,_meta},undefined,{timeout:8000});}
  const payload=r=>r.structuredContent??JSON.parse(r.content[0].text);
  async function call(name,args) {
    const r=await raw(name,args);
    assert.ok(!r.isError,r.content[0]?.text);
    return payload(r);
  }
  async function fail(name,args,code) {
    const r=await raw(name,args);
    assert.equal(r.isError,true,r.content[0]?.text);
    assert.equal(payload(r).code,code,r.content[0]?.text);
  }
  return {client,call,fail,raw,store,contextId,payload};
}

test('stdio pins queue, system diagnostics and userdata pages; stale reads have no device rows or attach receipt', {timeout:20000}, async t=>{
  const {client,call,fail}=await fixture(t);
  const other=await mock();
  t.after(()=>other.stop());
  const requests=[], entered=Promise.withResolvers(),release=Promise.withResolvers();
  let hold=false, held=0, userdataUnavailable=false;
  const server=createServer(async(req,res)=>{
    requests.push(req.url);
    const queue=req.url==='/queue';
    if(queue&&hold){if(++held===2)entered.resolve();await release.promise;}
    if(res.destroyed)return;
    const userdata=req.url==='/api/v2/userdata?path=workflows';
    const logs=req.url==='/internal/logs/raw';
    const status=userdata&&userdataUnavailable?503:200;
    const payload=queue?{queue_running:[],queue_pending:[]}:
      userdata?['workflows/zeta.json','workflows/a/alpha.json','workflows/β.json']:
      logs?{entries:Array.from({length:50},(_,i)=>({t:new Date(i * 1000).toISOString(),m:'中文'.repeat(500)}))}:
      req.url==='/features'?{}:{system:{os:'fixture'},devices:[]};
    res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(payload));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{release.resolve();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const device='http://127.0.0.1:'+server.address().port;
  await call('connect',{url:device,autoDetect:false});
  const tools=(await client.listTools()).tools;
  for(const name of ['get_queue','system_info','list_workflows']){
    assert.ok(tools.find(t=>t.name==='comfyui_'+name).inputSchema.properties.expectedComfyUrl);
  }
  const reads=()=>requests.filter(p=>/^\/(?:api\/)?(?:queue|features|system_stats|v2\/userdata)(?:\?|$)/.test(p));
  const before=reads().length;
  await fail('get_queue',{expectedComfyUrl:other.base},'COMFY_ENDPOINT_MISMATCH');
  await fail('system_info',{expectedComfyUrl:other.base},'COMFY_ENDPOINT_MISMATCH');
  await fail('list_workflows',{includeComfyUserData:true,expectedComfyUrl:other.base},'COMFY_ENDPOINT_MISMATCH');
  await fail('list_workflows',{comfyUserDataOffset:1},'USERDATA_LIST_OPTION_CONFLICT');
  assert.equal(reads().length,before);
  const diagnostic=await call('system_info',{expectedComfyUrl:device,includeLogs:true});
  assert.equal(diagnostic.url,device);
  assert.equal(diagnostic.logs.truncated,true);
  assert.ok(diagnostic.logs.entries.length>0);
  assert.equal(diagnostic.logs.entries.at(-1).t,new Date(49000).toISOString());
  assert.ok(Buffer.byteLength(JSON.stringify(diagnostic.logs))<49*1024);
  assert.equal((await call('get_queue',{expectedComfyUrl:device,includeHistory:false})).pendingCount,0);
  const p=await call('list_workflows',{includeComfyUserData:true,expectedComfyUrl:device,comfyUserDataLimit:1});
  assert.deepEqual(p.comfyUserDataWorkflows,['a/alpha.json']);
  assert.equal(p.comfyUserDataUrl,device);
  assert.equal(p.comfyUserDataNextOffset,1);
  const p2=await call('list_workflows',{includeComfyUserData:true,expectedComfyUrl:p.comfyUserDataUrl,comfyUserDataOffset:p.comfyUserDataNextOffset});
  assert.deepEqual(p2.comfyUserDataWorkflows,['zeta.json','β.json']);
  assert.equal(p2.comfyUserDataNextOffset,undefined);
  userdataUnavailable=true;
  assert.ok((await call('list_workflows',{includeComfyUserData:true})).comfyUserDataUnavailable);
  hold=true;
  const pending=fail('get_queue',{expectedComfyUrl:device,includeHistory:false},'COMFY_READBACK_CHANGED');
  const second=fail('system_info',{expectedComfyUrl:device},'COMFY_READBACK_CHANGED');
  await entered.promise;
  await call('connect',{url:other.base,autoDetect:false});
  await Promise.all([pending,second]);
  release.resolve();
  await fail('list_workflows',{includeComfyUserData:true,expectedComfyUrl:p.comfyUserDataUrl,comfyUserDataOffset:p.comfyUserDataNextOffset},'COMFY_ENDPOINT_MISMATCH');
  assert.ok(requests.every(route=>route!=='/prompt'));
});

test('wide saved catalog yields a bounded progressing cursor with exact native and linked legacy IDs', {timeout:20000}, async t=>{
  const {call,raw,store,payload}=await fixture(t);
  const graph={'1':{class_type:'EmptyImage',inputs:{width:64,height:64,batch_size:1,color:0}},'2':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'review'}}};
  const {sessionKey}=await call('open_session');
  const old=(await call('import_workflow',{sessionKey,name:'legacy',graph})).workflow;
  await call('restore_legacy',{sessionKey,confirm:true});
  const updatedAt=new Date().toISOString();
  const nativeIds=[];
  for(let i=0;i<24;i++){
    const id=i===0?old.id:'exact-'+i;
    nativeIds.push(id);
    store.upsertWorkflow({id,name:'示'.repeat(180),description:'介'.repeat(384),category:'本'.repeat(100),tags:Array(16).fill('标'.repeat(64)),
      sourceFormat:'api',createdAt:updatedAt,updatedAt,rawWorkflow:graph,apiPrompt:graph,
      params:Array.from({length:25},(_,j)=>({key:j===24?'omitted-by-count':j+'-'+('精'.repeat(260)),defaultValue:'private scalar'})),loadArea:[]});
  }
  let offset=0;
  const seen=[];
  for(let page=0;page<4;page++){
    const result=await raw('list_workflows',{limit:250,offset});
    assert.ok(!result.isError,result.content[0]?.text);
    assert.ok(Buffer.byteLength(JSON.stringify(result))<160*1024);
    const p=payload(result);
    assert.equal(p.total,25);
    assert.equal(p.offset,offset);
    for(const row of p.workflows){
      assert.equal(row.params,undefined);
      if(!row.guarded){assert.equal(row.paramKeys.length,24);assert.equal(row.paramKeyCount,25);}
      seen.push(row.id);
    }
    if(p.nextOffset===undefined)break;
    assert.equal(p.nextOffset,offset+p.workflows.length);
    assert.ok(p.nextOffset>offset);
    offset=p.nextOffset;
  }
  assert.equal(seen.length,25);
  assert.equal(new Set(seen).size,25);
  assert.deepEqual(new Set(seen),new Set(['legacy:'+old.id,'native:'+old.id,...nativeIds.slice(1)]));
});

test('operator job replies distinguish submission uncertainty from an observed completion hint and bound the Studio launch', {timeout:20000}, async t=>{
  const {call,raw,store,contextId}=await fixture(t);
  const now=new Date().toISOString();
  const text='中'.repeat(8192);
  const seed=(id,state,overrides={})=>store.saveJob({id,promptId:'prompt-'+id,clientId:'fixture',studioScope:contextId,
    mode:'async',status:state,createdAt:now,workflowName:'fixture',outputs:[],
    progress:{isDeterminate:false,percent:null,label:'fixture'},...overrides});
  seed('job-ack','unresolved',{pendingPromptAck:true,pendingAckSearchStoppedAt:now});
  seed('job-hint','unresolved',{historySignalAt:now});
  seed('job-unknown','unresolved');
  for(let i=0;i<5;i++)seed('job-text-'+i,'completed',{textOutputs:Array.from({length:20},(_,j)=>({nodeId:String(j),updatedAt:now,text}))});
  for(const [id,evidence] of [['job-ack','submission_lookup_exhausted'],['job-hint','completion_hint_unverified'],['job-unknown','device_outcome_unverified']]){
    const {job}=await call('get_job',{jobId:id});
    assert.equal(job.evidence,evidence);
    assert.match(job.nextStep,/不要/);
  }
  const r=await raw('open_panel');
  assert.ok(!r.isError,r.content[0]?.text);
  assert.ok(Buffer.byteLength(JSON.stringify(r))<100*1024);
  const {summary}=JSON.parse(r.content[0].text);
  const job=summary.recentJobs.find(j=>j.id==='job-text-0');
  assert.equal(job.textOutputCount,20);
  assert.equal(job.textOutputs.length,3);
  assert.equal(job.textOutputs[0].text.length,240);
  assert.equal(job.textOutputs[0].previewOnly,true);
});

test('oversized native Studio preset produces an actionable refusal before base64 crosses the host result limit', {timeout:20000},async t=>{
  const {raw,call,store,payload}=await fixture(t);
  const updatedAt=new Date().toISOString();
  function save(id,label) {
    const graph={o:{class_type:'Fixture',inputs:{label}}};
    store.upsertWorkflow({id,name:id,sourceFormat:'api',category:'test',tags:[],description:'',
      apiPrompt:graph,rawWorkflow:graph,createdAt:updatedAt,updatedAt,params:[],loadArea:[]});
  }
  save('small','test preset');
  const small=await call('ui_workflow_action',{action:'export_zip',workflowId:'small'});
  assert.ok(Buffer.from(small.base64,'base64').length>0);
  save('large',randomBytes(700*1024).toString('base64'));
  const tooLarge=await raw('ui_workflow_action',{action:'export_zip',workflowId:'large'});
  assert.equal(tooLarge.isError,true);
  const refusal=payload(tooLarge);
  assert.equal(refusal.code,'WORKFLOW_PRESET_INLINE_LIMIT');
  assert.ok(refusal.sizeBytes>650*1024);
  assert.equal(refusal.base64,undefined);
});

test('live node choices only recommend usable branches and page by escaped reply bytes', {timeout:20000},async t=>{
  const {call,fail,raw}=await fixture(t);
  const formats=[{key:'mp4'},{key:'duplicate'},{key:'broken',inputs:[]},{key:'duplicate'}, {key:'ok',inputs:{required:{codec:[['vp8']]}}}];
  // Ordinary valid backslashes and quoted formatting can cost more JSON bytes
  // than their backend string sizes. Keep exact spelling across pagination.
  const escaped=Array.from({length:64},(_,i)=>'"'.repeat(900)+i);
  const objectInfo={Fixture:{input:{required:{
    format:['COMFY_DYNAMICCOMBO_V3',{options:formats}],literal:[escaped],
  }}}};
  const device=await mock({objectInfo});t.after(()=>device.stop());
  await call('connect',{url:device.base,autoDetect:false});
  const branches=(await call('list_nodes',{nodeType:'Fixture',choicePage:{path:['format'],limit:3}})).choicePage;
  assert.deepEqual(branches.items,['mp4']);
  assert.equal(branches.omittedCount,2);
  assert.equal(branches.nextOffset,3);
  const tail=(await call('list_nodes',{nodeType:'Fixture',choicePage:{path:['format'],offset:3,expectedRevision:branches.revision}})).choicePage;
  assert.deepEqual(tail.items,['ok']);
  await fail('list_nodes',{nodeType:'Fixture',choicePage:{path:['format','duplicate','codec']}},'AMBIGUOUS_CHOICE_PATH');
  const params={path:['literal'],limit:64};
  const reply=await raw('list_nodes',{nodeType:'Fixture',choicePage:params});
  assert.ok(!reply.isError,reply.content[0]?.text);
  assert.ok(Buffer.byteLength(reply.content[0].text)<56*1024);
  const initial=JSON.parse(reply.content[0].text).choicePage;
  assert.ok(initial.items.length>0 && initial.items.length<64);
  const next=(await call('list_nodes',{nodeType:'Fixture',choicePage:{...params,offset:initial.nextOffset,expectedRevision:initial.revision}})).choicePage;
  const last=(await call('list_nodes',{nodeType:'Fixture',choicePage:{...params,offset:next.nextOffset,expectedRevision:initial.revision}})).choicePage;
  assert.deepEqual([...initial.items,...next.items,...last.items],escaped);
  assert.equal(last.nextOffset,undefined);
});
