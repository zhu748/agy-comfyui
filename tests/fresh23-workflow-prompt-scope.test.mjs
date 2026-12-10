import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { promptRoles } from '../src/workflows/conditioning.ts';
import { inspectWorkflow } from '../src/scoped/library/graph.ts';
import { applyWorkflowParams, extractWorkflowParams } from '../src/workflows/params.ts';
import { mock } from './scoped/engine/mock.mjs';

const node = (class_type, inputs) => ({class_type, inputs});
const twoBranches = {
  1: node('CLIPTextEncode', {text:'first default'}),
  2: node('KSampler', {positive:['1',0]}),
  3: node('VAEDecode', {samples:['2',0]}),
  4: node('SaveImage', {images:['3',0], filename_prefix:'first'}),
  5: node('CLIPTextEncode', {text:'second default'}),
  6: node('KSampler', {positive:['5',0]}),
  7: node('VAEDecode', {samples:['6',0]}),
  8: node('SaveImage', {images:['7',0], filename_prefix:'second'}),
};

test('selected live output bindings never borrow a saved alias from a different output', () => {
  const {params} = extractWorkflowParams(twoBranches);
  assert.ok(!params.some(p => p.key === 'positive_prompt'));
  const selected = Object.fromEntries(Object.entries(twoBranches).slice(4));
  const {prompt, resolvedParams} = applyWorkflowParams(twoBranches, params, {positive_prompt:'new'}, {promptRoleGraph:selected});
  assert.equal(prompt[5].inputs.text,'new');
  assert.equal(prompt[1].inputs.text,'first default');
  assert.equal(resolvedParams[params.find(p=>p.nodeId==='5').key],'new');
  assert.throws(() => applyWorkflowParams(twoBranches, params, {negative_prompt:'not an inferred role'}, {promptRoleGraph:selected}), /所选输出/);
  const stale = params.map(p => p.nodeId === '1' ? {...p, key:'positive_prompt'} : p);
  assert.throws(() => applyWorkflowParams(twoBranches, stale, {positive_prompt:'do not redirect'}, {promptRoleGraph:selected}), /保存的提示词别名/);
  assert.equal(applyWorkflowParams(twoBranches, stale, {'5.text':'exact works'}, {promptRoleGraph:selected}).prompt[5].inputs.text, 'exact works');
});

test('stock LTXV, Flux and ControlNet processors trace the exact slot, and missing negative reference conditioning falls back to positive', () => {
  for (const cls of ['ControlNetApplySD3','LTXVAddGuide','LTXVAddLatentGuide','LTXVCropGuides','ReferenceMultiLatent']) {
    const graph = {
      1: node('CLIPTextEncode',{text:'first'}),
      2: node('CLIPTextEncode',{text:'second'}),
      3: node('FluxKontextMultiReferenceLatentMethod',{conditioning:['1',0], reference_latents_method:'offset'}),
      4: node('ConditioningSetAreaPercentageVideo',{conditioning:['3',0]}),
      5: node(cls,{positive:['4',0],negative:['2',0]}),
      6: node('KSampler',{positive:['5',1],negative:['5',0]}),
      7: node('VAEDecode',{samples:['6',0]}),
      8: node('SaveImage',{images:['7',0]}),
      // A non-conditioning output on a transformation must not invent a role.
      9: node('KSampler',{positive:['5',2]}),
    };
    assert.deepEqual([...promptRoles(graph).get('1')],['negative'],cls);
    assert.deepEqual([...promptRoles(graph).get('2')],['positive'],cls);
    assert.equal(extractWorkflowParams(graph).params.find(p=>p.key==='positive_prompt').nodeId,'2',cls);
    assert.equal(inspectWorkflow(graph).parameters.find(p=>p.key==='1.text').kind,'negative',cls);
    if(cls==='ReferenceMultiLatent'){
      delete graph[5].inputs.negative;
      assert.deepEqual(promptRoles(graph).get('1'),new Set(['negative','positive']));
      assert.equal(promptRoles(graph).has('2'),false);
    }
  }
});

test('native compiled MCP validates and submits only the verified selected prompt branch', {timeout:20000}, async t => {
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-fresh23-prompt-'));
  const def=(required,output,output_node=false)=>({input:{required}, output, output_node, python_module:'nodes'});
  const device=await mock({objectInfo:{
    CLIPTextEncode:def({text:['STRING']},['CONDITIONING']),
    KSampler:def({positive:['CONDITIONING']},['LATENT']),
    VAEDecode:def({samples:['LATENT']},['IMAGE']),
    SaveImage:def({images:['IMAGE'],filename_prefix:['STRING']},[],true),
  }});
  const root=process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../',import.meta.url));
  const client=new Client({name:'fresh23-prompt-scope',version:'1'});
  t.after(async()=>{await client.close();await device.stop();await rm(home,{recursive:true,force:true});});
  await client.connect(new StdioClientTransport({command:process.execPath,cwd:root,args:[path.join(root,'dist/mcp-server.mjs')],
    stderr:'pipe',env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'legacy'),AGY_COMFYUI_DATA_DIR:path.join(home,'native'),
      AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_NATIVE_HOST:'',AGY_COMFYUI_PREFLIGHT:'1'}}));
  const raw=(name,args)=>client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:10000});
  const call=async(name,args)=>{const r=await raw(name,args);assert.ok(!r.isError,r.content[0]?.text);return r.structuredContent??JSON.parse(r.content[0].text);};
  await call('connect',{url:device.base,autoDetect:false});
  const {workflow}=await call('import_workflow',{name:'Two separate prompt outputs',autoValidate:false,workflowJson:twoBranches});
  const args={workflowId:workflow.id, params:{positive_prompt:'selected positive only'}};
  const offline=await call('validate_workflow',{...args,outputNodes:['8'],checkRemoteServer:false,includePlan:true});
  assert.equal(offline.staticValid,false);
  assert.equal(offline.outputSelectionValidated,false);
  const all=await call('validate_workflow',{...args,outputNodes:['4','8'],includePlan:true});
  assert.equal(all.valid,false);
  assert.equal(all.issues[0].code,'INVALID_OVERRIDE');
  const one=await call('validate_workflow',{...args,outputNodes:['8'],includePlan:true});
  assert.equal(one.valid,true,JSON.stringify(one));
  assert.equal(one.outputSelectionValidated,true);
  assert.deepEqual(one.executionPlan.parameterEffects.changedNodeIds,['5']);
  assert.equal(device.posts.length,0);
  await call('run_workflow',{...args,outputNodes:['8'],expectedComfyUrl:device.base,
    expectedWorkflowUpdatedAt:workflow.updatedAt,mode:'async',idempotencyKey:'fresh23-prompt-scope'});
  assert.equal(device.posts.length,1);
  assert.deepEqual(Object.keys(device.posts[0].prompt),['5','6','7','8']);
  assert.equal(device.posts[0].prompt[5].inputs.text,'selected positive only');
  assert.deepEqual(device.posts[0].partial_execution_targets,['8']);
  const current=await call('get_workflow',{workflowId:workflow.id,includePromptGraph:true});
  assert.deepEqual(current.apiPrompt,twoBranches,'plan and execution cannot rewrite the saved template');
});
