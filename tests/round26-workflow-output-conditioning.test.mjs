import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { inspectWorkflow } from '../src/scoped/library/graph.ts';
import { configuredPrompt } from '../src/mcp/tools.ts';
import { promptRoles } from '../src/workflows/conditioning.ts';
import { extractWorkflowParams } from '../src/workflows/params.ts';

const n=(class_type,inputs)=>({class_type,inputs});
const graph={
  1:n('CLIPTextEncode',{text:'unused first'}), 2:n('KSampler',{positive:['1',0]}),
  3:n('CLIPTextEncode',{text:'active'}), 4:n('KSampler',{positive:['3',0]}),
  5:n('VAEDecode',{samples:['4',0]}), 6:n('SaveImage',{images:['5',0],filename_prefix:'demo'}),
};

test('only output-reachable consumers claim the prompt alias when role evidence is available',()=>{
  const {params}=extractWorkflowParams(graph);
  assert.equal(params.find(p=>p.key==='positive_prompt').nodeId,'3');
  assert.ok(params.some(p=>p.nodeId==='1'&&p.inputName==='text'));
  const changed=configuredPrompt(graph,params,{positive_prompt:'edited'}).prompt;
  assert.equal(changed[1].inputs.text,'unused first');
  assert.equal(changed[3].inputs.text,'edited');
  assert.deepEqual(inspectWorkflow(graph).parameters.filter(p=>p.kind==='positive').map(p=>p.key),['3.text']);
  const custom={...graph,7:n('CustomClass',{samples:['2',0]})};
  assert.equal(promptRoles(custom).has('1'),true);
  assert.equal(promptRoles(custom,{CustomClass:{output_node:true}}).has('1'),true);
  assert.equal(promptRoles(custom,{CustomClass:{output_node:false}}).has('1'),false);
  assert.equal(promptRoles({1:graph[1],2:graph[2]}).has('1'),true);
});

test('MCP import and plan target the prompt that feeds a saved output',{timeout:15000},async t=>{
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-r26-conditioning-'));
  const client=new Client({name:'round26-output-conditioning',version:'1'});
  t.after(async()=>{await client.close();await rm(home,{recursive:true,force:true});});
  const root=fileURLToPath(new URL('../',import.meta.url));
  const args=process.env.AGY_WORKFLOW_SOURCE_TEST==='1' ? ['--import','tsx','src/mcp/server.ts'] : [path.join(process.env.AGY_BUNDLE_DIR||root,'dist/mcp-server.mjs')];
  await client.connect(new StdioClientTransport({command:process.execPath,cwd:root,args,stderr:'pipe',env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'legacy'),AGY_COMFYUI_DATA_DIR:path.join(home,'native'),AGY_COMFYUI_NATIVE_HOST:'',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}}));
  const call=async(name,args)=>{const r=await client.callTool({name:'comfyui_'+name,arguments:args});assert.notEqual(r.isError,true,JSON.stringify(r));return r.structuredContent??JSON.parse(r.content[0].text);};
  const {workflow}=await call('import_workflow',{name:'Output-linked controls',workflowJson:graph,autoValidate:false});
  const {parameterPage}=await call('get_workflow',{workflowId:workflow.id,parameterView:{search:'prompt'},liveChoices:false});
  assert.equal(parameterPage.items.find(p=>p.key==='positive_prompt').nodeId,'3');
  const plan=await call('validate_workflow',{workflowId:workflow.id,checkRemoteServer:false,includePlan:true,params:{positive_prompt:'edited'}});
  assert.deepEqual(plan.executionPlan.parameterEffects.changedNodeIds,['3']);
});
