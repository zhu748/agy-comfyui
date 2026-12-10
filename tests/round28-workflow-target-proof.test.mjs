import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { applyWorkflowParams, extractWorkflowParams } from '../src/workflows/params.ts';
import {
  workflowEditorChoices, workflowEditorParameterPage, workflowEditorValue,
} from '../src/workflows/parameter-page.ts';
import { mock } from './scoped/engine/mock.mjs';

const node=(class_type,inputs)=>({class_type,inputs});
const graph={
  1:node('CLIPTextEncode',{text:'unused'}),
  2:node('EmptyImage',{width:64,height:64,batch_size:1,color:12345}),
  3:node('SaveImage',{images:['2',0],filename_prefix:'demo'}),
};
const guess={ ...extractWorkflowParams({1: graph[1]}).params[0], key:'positive_prompt' };

test('detached prompt sockets retain exact edits, never a friendly alias for an active output',()=>{
  const {params}=extractWorkflowParams(graph);
  assert.notEqual(params.find(p=>p.nodeId==='1').key,'positive_prompt');
  for(const key of ['prompt','positive_prompt']){
    for(const saved of [params,[guess]]) {
      assert.throws(()=>applyWorkflowParams(graph,saved,{[key]:'next'}),/节点 ID\.输入名|未知工作流参数/);
      assert.equal(applyWorkflowParams(graph,saved,{'1.text':'exact'}).prompt[1].inputs.text,'exact');
    }
  }
  const snippet={1:graph[1]};
  assert.equal(applyWorkflowParams(snippet,[guess],{prompt:'offline'}).prompt[1].inputs.text,'offline');
  const negative={
    1:graph[1],
    2:node('CFGGuider',{negative:['1',0]}),
    3:node('SamplerCustomAdvanced',{guider:['2',0]}),
    4:node('VAEDecode',{samples:['3',0]}),
    5:node('SaveImage',{images:['4',0],filename_prefix:'demo'}),
  };
  assert.throws(()=>applyWorkflowParams(negative,[guess],{positive_prompt:'not negative'}),/节点 ID\.输入名/);
  const proven=extractWorkflowParams(negative).params;
  assert.equal(applyWorkflowParams(negative,proven,{negative_prompt:'exclude'}).prompt[1].inputs.text,'exclude');
  assert.equal(graph[1].inputs.text,'unused');
});

test('saved parameter metadata cannot re-create a retired socket or route an editor to a replacement node',()=>{
  const valid={1:node('CLIPTextEncode',{text:''})};
  const p={...guess,key:'archived_text',choices:['available']};
  for(const stale of [
    {1:node('CLIPTextEncode',{})},
    {1:node('CLIPTextEncode',{text:['9',0]})},
    {1:node('ReplacementNode',{text:'unrelated'})},
  ]) {
    const row=workflowEditorParameterPage([p],{},undefined,stale).items[0];
    assert.equal(row.editable,false);
    assert.equal(row.currentValue,undefined);
    assert.equal(row.defaultValue,undefined);
    assert.equal(workflowEditorValue([p],p.key,stale),undefined);
    assert.equal(workflowEditorChoices([p],p.key,{},undefined,stale),undefined);
    assert.throws(()=>applyWorkflowParams(stale,[p],{[p.key]:'next'}),/可编辑的标量输入不符/);
  }
  assert.equal(workflowEditorValue([p],p.key,valid).currentValue,'');
  assert.equal(applyWorkflowParams(valid,[p],{[p.key]:'next'}).prompt[1].inputs.text,'next');
  const emptyMedia={9:node('LoadVideo',{})};
  const {params}=extractWorkflowParams(emptyMedia);
  assert.equal(workflowEditorParameterPage(params,{},undefined,emptyMedia).items[0].editable,true);
  assert.equal(applyWorkflowParams(emptyMedia,params,{video_1:'clip.mp4'}).prompt[9].inputs.file,'clip.mp4');
});

test('native MCP preview and run reject the detached prompt alias without a device write', {timeout:15000},async t=>{
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-workflow-target-'));
  const repo=fileURLToPath(new URL('..',import.meta.url));
  const client=new Client({name:'round28-workflow-target-proof',version:'1'});
  const definition=(required,output,output_node=false)=>({input:{required},output,output_node,python_module:'nodes'});
  const device=await mock({objectInfo:{
    CLIPTextEncode:definition({text:['STRING']},['CONDITIONING']),
    EmptyImage:definition({width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']},['IMAGE']),
    SaveImage:definition({images:['IMAGE'],filename_prefix:['STRING']},[],true),
  }});
  t.after(async()=>{await client.close();await device.stop();await rm(home,{recursive:true,force:true});});
  const args=process.env.AGY_WORKFLOW_SOURCE_TEST==='1'?['--import','tsx','src/mcp/server.ts']
    :[path.join(process.env.AGY_BUNDLE_DIR||repo,'dist/mcp-server.mjs')];
  await client.connect(new StdioClientTransport({command:process.execPath,cwd:repo,args,stderr:'pipe',env:{
    ...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'legacy'),
    AGY_COMFYUI_DATA_DIR:path.join(home,'native'),AGY_COMFYUI_NATIVE_HOST:'',
    AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1',
  }}));
  const call=async(name,args)=>{
    const r=await client.callTool({name:'comfyui_'+name,arguments:args});
    return {isError:r.isError, result:r.structuredContent??JSON.parse(r.content[0].text)};
  };
  const {result:imported}=await call('import_workflow',{name:'Detached prompt r28',workflowJson:graph,autoValidate:false});
  const workflowId=imported.workflow.id;
  const {result:preview}=await call('validate_workflow',{workflowId,params:{prompt:'edit'},checkRemoteServer:false,includePlan:true});
  assert.equal(preview.staticValid,false);
  assert.equal(preview.issues[0].code,'INVALID_OVERRIDE');
  assert.equal(preview.executionPlan.parameterEffects,undefined);
  const {result:exact}=await call('validate_workflow',{workflowId,params:{'1.text':'exact'},checkRemoteServer:false,includePlan:true});
  assert.deepEqual(exact.executionPlan.parameterEffects.changedNodeIds,['1']);
  assert.equal((await call('connect',{url:device.base,autoDetect:false})).result.connected,true);
  const {isError,result}=await call('run_workflow',{workflowId,mode:'async',expectedComfyUrl:device.base,params:{positive_prompt:'edit'}});
  assert.equal(isError,true);
  assert.equal(result.code,'INVALID_OVERRIDE');
  assert.equal(result.submitted,false);
  assert.deepEqual(device.posts,[]);
});
