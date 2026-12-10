import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { nestedInvertCanvas as canvas, assertNestedGraph } from './real/nested-invert-fixture.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { convertWorkflowToApi } from '../src/workflows/convert.ts';
import { applyWorkflowParams, extractWorkflowParams } from '../src/workflows/params.ts';
import { mock } from './scoped/engine/mock.mjs';

const n=(class_type,inputs)=>({class_type,inputs});
const ambiguous={
  1:n('CLIPTextEncode',{text:'first'}),
  2:n('PrimitiveStringMultiline',{value:'second'}),
  3:n('CLIPTextEncode',{text:['2',0]}),
  4:n('ConditioningCombine',{conditioning_1:['1',0],conditioning_2:['3',0]}),
  5:n('KSampler',{positive:['4',0],seed:42}),
  6:n('VAEDecode',{samples:['5',0]}),
  7:n('SaveImage',{images:['6',0],filename_prefix:'example'}),
};

test('semantic prompt aliases require one active literal socket, not an arbitrary first encoder or old alias',()=>{
  const {params}=extractWorkflowParams(ambiguous);
  const controls=params.filter(p=>p.kind==='positive_prompt');
  assert.deepEqual(controls.map(p=>[p.nodeId,p.inputName]),[['1','text'],['2','value']]);
  assert.ok(controls.every(p=>p.key!=='positive_prompt'));
  for(const key of ['prompt','positive_prompt']){
    assert.throws(()=>applyWorkflowParams(ambiguous,params,{[key]:'edit'}),/不唯一/);
    const old=params.map(p=>p.nodeId==='1'?{...p,key:'positive_prompt'}:p);
    assert.throws(()=>applyWorkflowParams(ambiguous,old,{[key]:'edit'}),/不唯一/);
    assert.throws(()=>applyWorkflowParams(ambiguous,old,{seed:13},{additionalOverrideLayers:[{[key]:'edit'}]}),/不唯一/);
    const edit=applyWorkflowParams(ambiguous,old,{'2.value':'edit'});
    assert.equal(edit.prompt['2'].inputs.value,'edit');
    assert.equal(edit.prompt['1'].inputs.text,'first');
    assert.equal(edit.prompt['5'].inputs.seed,42);
  }
  // Repeated downstream uses of a single literal are not multiple controls.
  const one={...ambiguous,4:n('ConditioningCombine',{conditioning_1:['1',0],conditioning_2:['1',0]})};
  const oneParams=extractWorkflowParams(one).params;
  assert.equal(applyWorkflowParams(one,oneParams,{prompt:'edit'}).prompt['1'].inputs.text,'edit');
  const stale=oneParams.map(p=>p.nodeId==='1'?{...p,nodeId:'2',inputName:'value'}:p);
  assert.throws(()=>applyWorkflowParams(one,stale,{positive_prompt:'edit'}),/不符/);
  assert.equal(ambiguous['2'].inputs.value,'second');
});

test('enumerates exact multi-encoder fields and rejects expanded alias collisions',()=>{
  const g={
    1:n('CLIPTextEncodeFlux',{clip_l:'a',t5xxl:'b'}),
    2:n('CLIPTextEncodeFlux',{clip_l:'c',t5xxl:'d'}),
    3:n('ConditioningCombine',{conditioning_1:['1',0],conditioning_2:['2',0]}),
    4:n('KSampler',{positive:['3',0]}),
  };
  const {params}=extractWorkflowParams(g);
  assert.equal(params.filter(p=>p.kind==='positive_prompt').length,4);
  for(const key of ['positive_clip_l','positive_t5xxl','prompt']) {
    assert.equal(params.some(p=>p.key===key),false);
    assert.throws(()=>applyWorkflowParams(g,params,{[key]:'edit'}),/不唯一/);
  }
  const edit=applyWorkflowParams(g,params,{'2.clip_l':'edit'}).prompt;
  assert.equal(edit['2'].inputs.clip_l,'edit');
  assert.equal(edit['1'].inputs.clip_l,'a');
  assert.equal(edit['2'].inputs.t5xxl,'d');
});

test('workflow conversion resolves a nested definition registry and verifies exact per-boundary pointer evidence',()=>{
  const source=canvas(), before=structuredClone(source);
  assertNestedGraph(convertWorkflowToApi(source).apiPrompt);
  assert.deepEqual(source,before);
  const outer=source.definitions.subgraphs[0];
  const inner=outer.definitions.subgraphs[0];
  delete inner.outputs[0].linkIds;
  assertNestedGraph(convertWorkflowToApi(source).apiPrompt);
  for(const bad of [[22], [32,32], [], [null]]){
    inner.outputs[0].linkIds=bad;
    assert.throws(()=>convertWorkflowToApi(source),/outputs port links conflict/);
  }
  inner.outputs[0].linkIds=[32];
  inner.inputs[0].linkIds=[21];
  assert.throws(()=>convertWorkflowToApi(source),/inputs port links conflict/);
  inner.inputs[0].linkIds=[31];
  inner.links[0].origin_slot=1;
  assert.throws(()=>convertWorkflowToApi(source),/inputs port links conflict/);
  inner.links[0].origin_slot=0;
  source.definitions.subgraphs.push(structuredClone(inner));
  assert.throws(()=>convertWorkflowToApi(source),/duplicate canvas subgraph definition ID/);
  const suppliedApi=convertWorkflowToApi(before).apiPrompt;
  assert.deepEqual(convertWorkflowToApi({output:suppliedApi,workflow:source}).apiPrompt,suppliedApi);
});

test('native stdio: offline alias ambiguity and proof from current live declarations, zero device writes', {timeout:20000}, async t=>{
  const repo=fileURLToPath(new URL('..',import.meta.url));
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-r27-workflow-'));
  const definition=(required={}, output=[], output_node=false)=>({python_module:'nodes',input:{required},output,output_node});
  const catalog={
    CLIPTextEncode:definition({text:['STRING']},['CONDITIONING']),
    PrimitiveStringMultiline:definition({value:['STRING']},['STRING']),
    ConditioningCombine:definition({conditioning_1:['CONDITIONING'],conditioning_2:['CONDITIONING']},['CONDITIONING']),
    KSampler:definition({positive:['CONDITIONING'],seed:['INT']},['LATENT']),
    VAEDecode:definition({samples:['LATENT']},['IMAGE']),
    SaveImage:definition({images:['IMAGE'],filename_prefix:['STRING']},[],true),
    NonOutputColorResult:definition({image:['IMAGE']},['IMAGE']),
  };
  const device=await mock({objectInfo:catalog});
  const client=new Client({name:'round27-workflow',version:'1'});
  t.after(async()=>{await client.close();await device.stop();await rm(home,{recursive:true,force:true});});
  const args = process.env.AGY_WORKFLOW_SOURCE_TEST==='1' ? ['--import','tsx','src/mcp/server.ts'] :
    [path.join(process.env.AGY_BUNDLE_DIR||repo,'dist/mcp-server.mjs')];
  await client.connect(new StdioClientTransport({command:process.execPath,cwd:repo,args,stderr:'pipe',env:{
    ...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'legacy'),
    AGY_COMFYUI_DATA_DIR:path.join(home,'native'),AGY_COMFYUI_NATIVE_HOST:'',
    AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1',
  }}));
  const call=async(key,args)=>{
    const result=await client.callTool({name:'comfyui_'+key,arguments:args});
    assert.notEqual(result.isError,true,result.content[0]?.text);
    return result.structuredContent??JSON.parse(result.content[0].text);
  };
  const offline={workflowJson:ambiguous,checkRemoteServer:false,includePlan:true};
  const denied=await call('validate_workflow',{...offline,params:{prompt:'edit'}});
  assert.equal(denied.staticValid,false);
  assert.equal(denied.issues[0].code,'INVALID_OVERRIDE');
  assert.match(denied.issues[0].message,/不唯一/);
  assert.equal(denied.executionPlan.parameterEffects,undefined);
  const explicit=await call('validate_workflow',{...offline,params:{'2.value':'edit'}});
  assert.deepEqual(explicit.executionPlan.parameterEffects.changedNodeIds,['2']);

  const withDormant={...ambiguous,
    4:n('ConditioningCombine',{conditioning_1:['1',0],conditioning_2:['1',0]}),
    8:n('KSampler',{positive:['3',0],seed:2}),
    9:n('VAEDecode',{samples:['8',0]}),
    10:n('NonOutputColorResult',{image:['9',0]}),
  };
  assert.equal((await call('validate_workflow',{...offline,workflowJson:withDormant,params:{prompt:'edit'}})).staticValid,false);
  assert.equal((await call('connect',{url:device.base,autoDetect:false})).connected,true);
  const refusedRun=await client.callTool({name:'comfyui_run_workflow',arguments:{
    workflowJson:ambiguous,mode:'async',params:{positive_prompt:'edit'},expectedComfyUrl:device.base,
  }});
  assert.equal(refusedRun.isError,true);
  const refused=refusedRun.structuredContent??JSON.parse(refusedRun.content[0].text);
  assert.equal(refused.code,'INVALID_OVERRIDE');
  assert.equal(refused.submitted,false);
  const live=await call('validate_workflow',{...offline,workflowJson:withDormant,params:{prompt:'edit'},checkRemoteServer:true});
  assert.equal(live.staticValid,true,JSON.stringify(live.issues));
  assert.deepEqual(live.executionPlan.parameterEffects.changedNodeIds,['1']);
  // The synthetic custom node does not acquire local policy authorization.
  assert.equal(live.valid,false);
  assert.equal(device.posts.length,0);
  assert.equal(device.uploads.length,0);
  assert.equal((await call('list_workflows',{})).total,0);
});
