import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock, PNG } from './scoped/engine/mock.mjs';

const root=process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('..',import.meta.url));
const catalog={
  KSampler:{input:{required:{seed:['INT',{min:3,max:4}],steps:['INT',{min:1,max:10}]}},output:['IMAGE'],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output_node:true,output:[],python_module:'nodes'},
};
const graph={
  1:{class_type:'KSampler',inputs:{seed:3,steps:4}},
  2:{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'keep-projection-private'}},
};
const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);
async function fixture(t, options={}) {
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-r6-batch-'));
  const device=await mock({objectInfo:catalog,...options});
  const client=new Client({name:'mcp-batch-preflight-r6',version:'1'});
  t.after(async()=>{await client.close();await device.stop();await rm(home,{recursive:true,force:true});});
  await client.connect(new StdioClientTransport({
    command:process.execPath,args:[path.join(root,'dist/mcp-server.mjs')],stderr:'pipe',env:{
      ...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'legacy'),AGY_COMFYUI_DATA_DIR:path.join(home,'native'),
      AGY_COMFYUI_NATIVE_HOST:'',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1',
    },
  }));
  const raw=(name,args)=>client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:10000});
  const call=async(name,args)=>{const r=await raw(name,args);assert.ok(!r.isError,r.content[0]?.text);return unpack(r);};
  await call('connect',{url:device.base,autoDetect:false});
  const imported=await call('import_workflow',{workflowJson:graph,name:'test batches',autoValidate:false});
  return {raw,call,device,home,workflowId:imported.workflow.id};
}

test('later invalid sweep entry returns its evidence and prevents every prompt POST or reservation', {timeout:15000}, async t=>{
  const {raw,call,device,workflowId}=await fixture(t);
  const source={workflowId,batchCount:8,paramOverrides:[{steps:2},{steps:999}],outputNodes:['2']};
  const validated=await call('validate_workflow',{...source,includePlan:true});
  assert.equal(validated.valid,false);
  assert.equal(validated.staticValid,true);
  assert.equal(validated.outputSelectionValidated,true);
  assert.equal(validated.executionPlan.batch.count,2,'the sweep array defines the run count');
  const [okay,invalid]=validated.executionPlan.batch.items;
  assert.deepEqual([okay.index,okay.valid,invalid.index,invalid.valid],[0,true,1,false]);
  assert.ok(invalid.issueCodes.includes('LOCAL_POLICY'));
  assert.ok(!JSON.stringify(validated.executionPlan).includes('999'));
  const wrapped=await call('ui_workflow_action',{action:'validate',...source,includePlan:true});
  assert.deepEqual(wrapped.validation.executionPlan.batch,validated.executionPlan.batch);
  const idempotencyKey='invalid-second-item-should-not-reserve';
  const outcome=await raw('run_workflow',{...source,mode:'async',idempotencyKey});
  assert.equal(outcome.isError,true);
  assert.match(outcome.content[0].text,/第 2 \/ 2 项.*未提交/);
  assert.deepEqual(await call('find_submission',{idempotencyKey}),{found:false,jobIds:[]});
  assert.equal(device.wirePrompts.length,0);
  assert.equal(device.uploads.length,0);
});

test('increment sweep plan and actual submitted prompts agree through field aliases', {timeout:15000}, async t=>{
  const {call,device,workflowId}=await fixture(t);
  const input={workflowId,params:{steps:5,'1.steps':5,'1.seed':3},paramOverrides:[{steps:2},{'1.steps':7}],
    outputNodes:['2'],seedStrategy:'increment'};
  const plan=(await call('validate_workflow',{...input,includePlan:true})).executionPlan;
  assert.deepEqual(plan.outputSelection.outputIds,['2']);
  assert.equal(plan.batch.count,2);
  assert.equal(plan.batch.seedStatus,'bounded');
  assert.ok(plan.batch.items.every(x=>x.valid&&x.liveValidated&&x.nodeCountAfterSelection===2));
  assert.deepEqual(plan.batch.items.map(x=>x.parameterEffects.changedInputCount),[1,2]);
  assert.equal(device.wirePrompts.length,0);
  await call('run_workflow',{...input,mode:'async',idempotencyKey:'r6-increment-sweep'});
  assert.deepEqual(device.posts.map(row=>row.prompt[1].inputs),[{seed:3,steps:2},{seed:4,steps:7}]);
  assert.ok(device.posts.every(row=>row.partial_execution_targets.join(',')==='2'));
});

test('randomized seed operations use actual device bounds without revealing generated values; offline never verifies them', {timeout:15000}, async t=>{
  const {raw,call,device,workflowId}=await fixture(t);
  const base={workflowId,batchCount:2,outputNodes:['2']};
  const before=device.requests.filter(x=>x==='GET /object_info').length;
  const offline=await call('validate_workflow',{...base,seedStrategy:'random',includePlan:true,checkRemoteServer:false});
  assert.equal(offline.valid,false);
  assert.equal(offline.outputSelectionValidated,false);
  assert.equal(offline.executionPlan.batch.seedStatus,'unverified');
  assert.equal(offline.executionPlan.batch.items[0].nodeCountAfterSelection,undefined);
  assert.equal(device.requests.filter(x=>x==='GET /object_info').length,before);
  const tight={...base,batchCount:3,seedStrategy:'random'};
  const impossible=await call('validate_workflow',{...tight,includePlan:true});
  assert.equal(impossible.valid,false);
  assert.equal(impossible.executionPlan.batch.seedStatus,'invalid');
  assert.ok(impossible.executionPlan.batch.items.every(x=>x.issueCodes.includes('INVALID_SEED_STRATEGY')));
  assert.equal((await raw('run_workflow',{...tight,mode:'async'})).isError,true);
  assert.equal(device.wirePrompts.length,0);
  const plan=(await call('validate_workflow',{...base,seedStrategy:'random',includePlan:true})).executionPlan;
  assert.equal(plan.batch.seedStatus,'bounded');
  assert.ok(plan.batch.items.every(x=>x.valid && x.parameterEffects.generatedSeedEffectsOmitted===true && x.parameterEffects.changedInputCount===0));
  assert.equal(device.wirePrompts.length,0);
  await call('run_workflow',{...base,seedStrategy:'random',mode:'async',idempotencyKey:'r6-tight-distinct'});
  assert.deepEqual(new Set(device.posts.map(row=>row.prompt[1].inputs.seed)),new Set([3,4]));
  await call('run_workflow',{...base,paramOverrides:[{seed:'random'},{seed:4}],mode:'async',idempotencyKey:'r6-tight-explicit'});
  await call('run_workflow',{...base,mode:'async',idempotencyKey:'r6-tight-implicit'});
  assert.equal(device.posts.length,6);
  assert.ok(device.posts.every(row=>[3,4].includes(row.prompt[1].inputs.seed)));
  assert.equal(device.posts[3].prompt[1].inputs.seed,4,'numeric seed stays exact and is never randomized');
});

test('batch preflight precedes media upload and every prompt uses the returned file reference', {timeout:15000}, async t=>{
  const {raw,call,device,home}=await fixture(t,{objectInfo:{...catalog,LoadImage:{
    input:{required:{image:[['existing.png']]}},output:['IMAGE','MASK'],python_module:'nodes',
  }},uploadName:'local (1).png'});
  const filename=path.join(home,'native','tmp','local.png');
  await writeFile(filename,PNG);
  const input={workflowJson:{1:{class_type:'LoadImage',inputs:{image:'existing.png'}},2:graph[2]},
    outputNodes:['2'],loadArea:{image_1:filename},mode:'async'};
  const invalid=await raw('run_workflow',{...input,paramOverrides:[{}, {'2.filename_prefix': false}]});
  assert.equal(invalid.isError,true);
  assert.match(invalid.content[0].text,/第 2 \/ 2 项.*未提交/);
  assert.equal(device.uploads.length,0);
  assert.equal(device.wirePrompts.length,0);
  const { mode, ...preview } = input;
  const plan = await call('validate_workflow', {...preview, includePlan:true});
  assert.equal(plan.valid, true);
  assert.deepEqual(plan.executionPlan.loadArea, {overrideCount:1, uploadsRequired:1});
  assert.ok(!JSON.stringify(plan.executionPlan).includes(filename));
  assert.equal(device.uploads.length,0);
  assert.equal(device.wirePrompts.length,0);
  await call('run_workflow',{...input,paramOverrides:[{'2.filename_prefix':'first'},{'2.filename_prefix':'second'}]});
  assert.equal(device.uploads.length,1);
  assert.deepEqual(device.posts.map(row=>[row.prompt[1].inputs.image,row.prompt[2].inputs.filename_prefix]),[
    ['local (1).png','first'],['local (1).png','second'],
  ]);
});
