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
const longPrompt='PRIVATE-EDITOR-FULL-PROMPT\n'+('render tone\n'.repeat(800));
const seed='18446744073709551615';
const choices=Array.from({length:760},(_,n)=>'sampler_'+String(n).padStart(4,'0'));
function buildGraph() {
  const g={1:{class_type:'CLIPTextEncode',inputs:{text:longPrompt}}};
  for(let n=2;n<=95;n++)g[n]={class_type:'KSampler',inputs:{steps:12,seed,sampler_name:choices[0]}};
  // The large caption is deliberately an active positive input, not a spare
  // encoder left on the canvas. Only node 2 supplies the outputs below.
  g[2].inputs.positive=['1',0];
  for(let n=96;n<=156;n++)g[n]={class_type:'SaveImage',inputs:{images:['2',0],filename_prefix:'review'}};
  return g;
}
function buildCatalog() {
  return {
    CLIPTextEncode:{input:{required:{text:['STRING']}},output:['CONDITIONING'],python_module:'nodes'},
    KSampler:{input:{optional:{positive:['CONDITIONING']},required:{steps:['INT'],seed:['INT'],sampler_name:[[...choices]]}},output:['IMAGE'],python_module:'nodes'},
    SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output_node:true,output:[],python_module:'nodes'},
  };
}
const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);

async function fixture(t) {
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-r8-editor-'));
  const catalog=buildCatalog(),device=await mock({objectInfo:catalog});
  const clients=[];
  t.after(async()=>{await Promise.allSettled(clients.map(c=>c.close()));await device.stop();await rm(home,{recursive:true,force:true});});
  const open=async()=>{
    const c=new Client({name:'studio-readpage-r8',version:'1'});clients.push(c);
    await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'dist/mcp-server.mjs')],
      stderr:'pipe',env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'legacy'),
        AGY_COMFYUI_DATA_DIR:path.join(home,'native'),AGY_COMFYUI_NATIVE_HOST:'',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}}));
    const raw=(name,args)=>c.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:10000});
    const call=async(name,args)=>{const result=await raw(name,args);assert.ok(!result.isError,result.content[0]?.text);return unpack(result);};
    return {raw,call,c};
  };
  const main=await open();
  await main.call('connect',{url:device.base,autoDetect:false});
  return {...main,open,catalog,device};
}

test('Studio editor pages are bounded and read only opted-in exact values or enumerations', {timeout:18000}, async t=>{
  const {raw,call,catalog,device}=await fixture(t);
  const {workflow}=await call('import_workflow',{workflowJson:buildGraph(),name:'large template editor',autoValidate:false});
  const query={action:'read_editor',workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt};
  const editor=(editorView)=>call('ui_workflow_action',{...query,editorView});
  const requests=()=>device.requests.filter(x=>x.startsWith('GET /object_info'));
  const before=requests().length;

  const page=await editor({kind:'parameters',limit:8});
  assert.equal(page.id,workflow.id);
  assert.equal(page.updatedAt,workflow.updatedAt);
  assert.equal(page.parameterPage.items.length,8);
  assert.ok(page.parameterPage.total>260);
  assert.equal(page.parameterPage.nextOffset,8);
  assert.ok(page.parameterPage.items.every(row=>!('choices' in row)&&!('choicePage' in row)));
  const prompt=page.parameterPage.items.find(row=>row.kind==='positive_prompt');
  assert.ok(prompt);
  assert.equal(prompt.currentValue,undefined);
  assert.ok(prompt.omittedValues.includes('currentValue'));
  assert.equal(requests().length,before,'initial parameter page does not read any live catalog');
  const pageBytes=Buffer.byteLength(JSON.stringify(page));
  assert.ok(pageBytes<20_000);
  const snapshot=await call('ui_state',{includePreviews:false});
  const row=snapshot.workflows.find(row=>row.id===workflow.id);
  assert.equal(row.editorPaging,true);
  assert.equal(row.parameterCount,page.parameterPage.total);
  assert.deepEqual(row.params,[]);
  assert.ok(!JSON.stringify(row).includes('PRIVATE-EDITOR'));

  const selected=await editor({kind:'parameters',exactKeys:['seed','sampler']});
  assert.deepEqual(new Set(selected.parameterPage.items.map(x=>x.key)),new Set(['seed','sampler']));
  assert.equal(selected.parameterPage.items.find(x=>x.key==='seed').currentValue,seed);
  assert.equal(selected.parameterPage.items.find(x=>x.key==='sampler').choiceCount,500,'saved combo snapshot is intentionally partial');
  const next=await editor({kind:'parameters',offset:page.parameterPage.nextOffset,limit:8});
  assert.ok(next.parameterPage.items.every(row=>!page.parameterPage.items.some(previous=>previous.key===row.key)));

  const exact=await editor({kind:'value',key:prompt.key});
  assert.equal(exact.parameter.key,prompt.key);
  assert.equal(exact.value.currentValue,longPrompt);
  assert.equal(requests().length,before);
  const safeModelView=await call('get_workflow',{workflowId:workflow.id,parameterView:{search:'positive_prompt'}});
  assert.ok(!JSON.stringify(safeModelView).includes('PRIVATE-EDITOR'));
  assert.equal(safeModelView.parameterPage.items[0].currentValue,undefined);
  const oldFull=await call('get_workflow',{workflowId:workflow.id,liveChoices:false});
  const fullBytes=Buffer.byteLength(JSON.stringify(oldFull));
  assert.ok(fullBytes>500_000 && pageBytes*20<fullBytes,'legacy explicit full editor remains available');
  t.diagnostic('UTF-8 JSON bytes: '+fullBytes+' full vs '+pageBytes+' first editor page (8 rows)');
  assert.equal(oldFull.params.find(x=>x.key===prompt.key).currentValue,longPrompt);

  const saved=await editor({kind:'choices',key:'sampler',limit:3});
  assert.equal(saved.choicePage.source,'saved');
  assert.deepEqual(saved.choicePage.items,choices.slice(0,3));
  assert.equal(requests().length,before);
  const live=await editor({kind:'choices',key:'sampler',live:true,offset:700,limit:4});
  assert.deepEqual(requests().slice(before),['GET /object_info/KSampler']);
  assert.equal(live.choicePage.source,'live');
  assert.deepEqual(live.choicePage.items,choices.slice(700,704));
  assert.equal(live.choicePage.nextOffset,704);
  const continuation=await editor({kind:'choices',key:'sampler',live:true,offset:704,limit:4,revision:live.choicePage.revision});
  assert.deepEqual(continuation.choicePage.items,choices.slice(704,708));
  catalog.KSampler.input.required.sampler_name[0].splice(690,0,'early-live-insertion');
  const stale=await raw('ui_workflow_action',{...query,editorView:{kind:'choices',key:'sampler',live:true,offset:704,limit:4,revision:live.choicePage.revision}});
  assert.equal(stale.isError,true);
  assert.equal(unpack(stale).code,'WORKFLOW_EDITOR_CATALOG_CHANGED');
  assert.equal(unpack(stale).choicePage,undefined);

  const outputs=await editor({kind:'outputs',limit:12});
  assert.equal(outputs.outputPage.catalogState,'available');
  assert.equal(outputs.outputPage.total,61);
  assert.equal(outputs.outputPage.items.length,12);
  const upcoming=await editor({kind:'outputs',offset:outputs.outputPage.nextOffset,limit:12,revision:outputs.outputPage.revision});
  assert.equal(upcoming.outputPage.items[0].id,'108');
  assert.equal(device.wirePrompts.length,0);
  assert.equal(device.uploads.length,0);
});

test('Studio editor refuses stale templates, unrelated action fields, and linked legacy workflows', {timeout:16000}, async t=>{
  const {raw,call,device}=await fixture(t);
  const graph={2:{class_type:'KSampler',inputs:{steps:12,seed:3,sampler_name:choices[0]}},
    3:{class_type:'SaveImage',inputs:{images:['2',0],filename_prefix:'review'}}};
  const {workflow}=await call('import_workflow',{workflowJson:graph,name:'editor target',autoValidate:false});
  const args={action:'read_editor',workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt,editorView:{kind:'parameters'}};
  const unrelated=await raw('ui_workflow_action',{...args,params:{steps:13}});
  assert.equal(unrelated.isError,true);
  assert.equal(unpack(unrelated).code,'WORKFLOW_EDITOR_INVALID_REQUEST');
  const injected=await raw('ui_workflow_action',{...args,action:'run'});
  assert.equal(injected.isError,true);
  assert.equal(unpack(injected).code,'WORKFLOW_EDITOR_INVALID_REQUEST');

  const newer=(await call('update_workflow',{workflowId:workflow.id,params:{steps:16}})).workflow;
  const stale=await raw('ui_workflow_action',args);
  assert.equal(stale.isError,true);
  assert.equal(unpack(stale).code,'WORKFLOW_REVISION_MISMATCH');
  assert.equal(unpack(stale).currentWorkflowUpdatedAt,newer.updatedAt);
  assert.equal(unpack(stale).parameterPage,undefined);
  const fresh=await call('ui_workflow_action',{...args,expectedWorkflowUpdatedAt:newer.updatedAt});
  assert.equal(fresh.parameterPage.items.find(row=>row.key==='steps').currentValue,16);

  const {sessionKey}=await call('open_session',{});
  await call('connect',{sessionKey,url:device.base});
  const old=(await call('import_workflow',{sessionKey,graph,name:'legacy editor guard'})).workflow;
  await call('restore_legacy',{sessionKey,confirm:true});
  const denied=await raw('ui_workflow_action',{...args,workflowId:old.id});
  assert.equal(denied.isError,true);
  assert.equal(unpack(denied).code,'WORKFLOW_OPTION_UNSUPPORTED');
  assert.equal(device.wirePrompts.length,0);
});

test('revision is checked again after an in-flight page lookup from the exact node endpoint', {timeout:16000}, async t=>{
  const {raw,call,open,device}=await fixture(t);
  const graph={2:{class_type:'KSampler',inputs:{steps:12,seed:3,sampler_name:choices[0]}}};
  const {workflow}=await call('import_workflow',{workflowJson:graph,name:'editor live race',autoValidate:false});
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const gated=createServer(async(req,res)=>{
    let result={};
    if(req.url==='/system_stats')result={system:{os:'fixture'},devices:[]};
    if(req.url==='/queue')result={queue_running:[],queue_pending:[]};
    if(req.url==='/object_info/KSampler'){
      entered.resolve();await release.promise;
      const {KSampler}=buildCatalog();result={KSampler};
    }
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(result));
  });
  await new Promise(r=>gated.listen(0,'127.0.0.1',r));
  t.after(async()=>{release.resolve();gated.closeAllConnections();await new Promise(r=>gated.close(r));});
  await call('connect',{url:'http://127.0.0.1:'+gated.address().port,autoDetect:false});
  const editor=await open();
  const pending=raw('ui_workflow_action',{action:'read_editor',workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt,
    editorView:{kind:'choices',key:'sampler',live:true,limit:3}});
  void pending.catch(()=>{});
  await entered.promise;
  let next;
  try { next=(await editor.call('update_workflow',{workflowId:workflow.id,params:{steps:17}})).workflow; }
  finally { release.resolve(); }
  const r=await pending;
  assert.equal(r.isError,true);
  assert.equal(unpack(r).code,'WORKFLOW_REVISION_MISMATCH');
  assert.equal(unpack(r).currentWorkflowUpdatedAt,next.updatedAt);
  assert.equal(unpack(r).choicePage,undefined);
  assert.equal(device.wirePrompts.length,0);
});

test('revision-pinned Save Defaults changes only the supplied key and returns a compact receipt', {timeout:15000}, async t=>{
  const {call,device}=await fixture(t);
  const {workflow}=await call('import_workflow',{workflowJson:buildGraph(),name:'large template save',autoValidate:false});
  const args={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt};
  const saved=await call('ui_workflow_action',{...args,action:'update_params',params:{steps:18}});
  assert.deepEqual(Object.keys(saved).sort(),['ok','workflow']);
  assert.deepEqual(Object.keys(saved.workflow).sort(),['id','updatedAt']);
  assert.equal(saved.workflow.id,workflow.id);
  assert.notEqual(saved.workflow.updatedAt,workflow.updatedAt);
  assert.ok(Buffer.byteLength(JSON.stringify(saved))<400);
  const current={action:'read_editor',workflowId:workflow.id,expectedWorkflowUpdatedAt:saved.workflow.updatedAt};
  const numeric=await call('ui_workflow_action',{...current,editorView:{kind:'parameters',exactKeys:['steps','seed']}});
  assert.equal(numeric.parameterPage.items.find(p=>p.key==='steps').currentValue,18);
  assert.equal(numeric.parameterPage.items.find(p=>p.key==='seed').currentValue,seed);
  const prompt=await call('ui_workflow_action',{...current,editorView:{kind:'value',key:'positive_prompt'}});
  assert.equal(prompt.value.currentValue,longPrompt);
  assert.equal(device.wirePrompts.length,0);
  assert.equal(device.uploads.length,0);
});

test('revision-pinned Save Defaults rejects after a different process saves and cannot overwrite the newer graph', {timeout:15000}, async t=>{
  const {raw,call,open,device}=await fixture(t);
  const graph={2:{class_type:'KSampler',inputs:{steps:12,seed:3,sampler_name:choices[0]}}};
  const {workflow}=await call('import_workflow',{workflowJson:graph,name:'pinned save exact ID',autoValidate:false});
  const requested={action:'update_params',workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt,params:{steps:20}};
  const editor=await open();
  const {workflow:newer}=await editor.call('update_workflow',{workflowId:workflow.id,params:{steps:15}});
  const stale=await raw('ui_workflow_action',requested);
  assert.equal(stale.isError,true);
  const result=unpack(stale);
  assert.equal(result.code,'WORKFLOW_REVISION_MISMATCH');
  assert.equal(result.currentWorkflowUpdatedAt,newer.updatedAt);
  assert.equal(result.workflow,undefined);
  const check=await call('ui_workflow_action',{action:'read_editor',workflowId:newer.id,
    expectedWorkflowUpdatedAt:newer.updatedAt,editorView:{kind:'value',key:'steps'}});
  assert.equal(check.value.currentValue,15);
  assert.equal(device.wirePrompts.length,0);
  assert.equal(device.uploads.length,0);
});
