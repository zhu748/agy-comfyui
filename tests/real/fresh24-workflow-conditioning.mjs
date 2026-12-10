/** Run with an isolated stock CPU backend: node tests/real/fresh24-workflow-conditioning.mjs http://127.0.0.1:PORT [bundle] */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const url = new URL(process.argv[2]);
assert.equal(url.href, 'http://127.0.0.1:' + url.port + '/');
const bundle = resolve(process.argv[3] ?? fileURLToPath(new URL('../..', import.meta.url)));
const home = await mkdtemp(join(tmpdir(), 'agy-fresh24-workflow-'));
const client = new Client({name:'fresh24-conditioning-real', version:'1'});
async function get(route) {
  const response = await fetch(new URL(route,url), {redirect:'error',signal:AbortSignal.timeout(5000)});
  assert.equal(response.ok,true,route+' returned '+response.status);
  return response;
}
const json = async route => (await get(route)).json();
import { cases, crossedConditioning, node } from '../fresh24-workflow-conditioning.fixture.mjs';
const companion = (cls,slot) => cls === 'LTXVReferenceAudio' ? (slot===2?1:2) : (slot===1?0:1);
const verify = async (cls, outputSlot, inputName) => {
  const def = (await json('/object_info/'+cls))[cls];
  assert.ok(def,cls);
  assert.equal(def.output[outputSlot],'CONDITIONING',cls+' output '+outputSlot);
  assert.equal((def.input.required[inputName]??def.input.optional?.[inputName])?.[0],'CONDITIONING',cls+'.'+inputName);
  return def;
};
try {
  const stats=await json('/system_stats');
  assert.ok(stats.devices.some(d=>d.type==='cpu'),'Use an isolated CPU device.');
  assert.deepEqual(await json('/queue'),{queue_running:[],queue_pending:[]});
  const before=Object.keys(await json('/history')).sort();
  await verify('FluxDisableGuidance',0,'conditioning');
  for(const [cls,route] of Object.entries(cases)){
    const [slot]=Object.keys(route).map(Number);
    const def=await verify(cls,slot,route[slot]);
    await verify(cls,companion(cls,slot),'positive');
    if(cls==='LTXVReferenceAudio')assert.equal(def.output[0],'MODEL');
  }
  await client.connect(new StdioClientTransport({command:process.execPath,cwd:bundle,args:[join(bundle,'dist/mcp-server.mjs')],
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1',
      AGY_COMFYUI_DATA_DIR:join(home,'scoped'),AGY_COMFY_HOME:join(home,'native')}}));
  const call=async(name,args)=>{
    const r=await client.callTool({name:'comfyui_'+name,arguments:args,
      _meta:{'antigravity.google/root_conversation_id':'fresh24-workflow-real'}},undefined,{timeout:30000});
    assert.ok(!r.isError,name+': '+r.content[0]?.text);
    return r.structuredContent??JSON.parse(r.content[0].text);
  };
  await call('connect',{url:url.origin,autoDetect:false});
  for(const [cls,route] of Object.entries(cases)){
    const [slot]=Object.keys(route).map(Number);
    const graph=crossedConditioning(cls,slot);
    const {workflow}=await call('import_workflow',{name:'Fresh24 routing '+cls,workflowJson:graph,autoValidate:false});
    const selected=await call('validate_workflow',{workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt,expectedComfyUrl:url.origin,
      params:{positive_prompt:'actually connected'},includePlan:true,outputNodes:['7']});
    assert.equal(selected.staticValid,true,JSON.stringify(selected));
    assert.equal(selected.valid,false,'The fixture intentionally lacks the required models and widgets.');
    assert.equal(selected.outputSelectionValidated,true);
    assert.deepEqual(selected.executionPlan.parameterEffects.changedNodeIds,['2']);
    assert.deepEqual((await call('get_workflow',{workflowId:workflow.id,includePromptGraph:true})).apiPrompt,graph);
  }
  assert.deepEqual(Object.keys(await json('/history')).sort(),before);
  // Independently execute a model-free output selection with the same bundle.
  const smoke={
    1:node('EmptyImage',{width:20,height:12,batch_size:1,color:0x1e4262}),
    2:node('SaveImage',{images:['1',0],filename_prefix:'fresh24/unselected'}),
    3:node('EmptyImage',{width:30,height:16,batch_size:1,color:0x283950}),
    4:node('SaveImage',{images:['3',0],filename_prefix:'fresh24/selected'}),
  };
  const {job}=await call('run_workflow',{workflowJson:smoke,expectedComfyUrl:url.origin,
    outputNodes:['4'],params:{'3.width':34},mode:'async',idempotencyKey:'fresh24-real-output-scope'});
  assert.equal((await call('wait_job',{jobId:job.id,timeoutSec:20})).job.status,'completed');
  const history=await json('/history');
  assert.deepEqual(Object.keys(history).sort(),[...before,job.promptId].sort());
  assert.deepEqual(history[job.promptId].prompt[2],{3:node('EmptyImage',{...smoke[3].inputs,width:34}),4:smoke[4]});
  assert.deepEqual(Object.keys(history[job.promptId].outputs),['4']);
  const [{filename,subfolder,type}]=history[job.promptId].outputs[4].images;
  const png=Buffer.from(await (await get('/view?'+new URLSearchParams({filename,subfolder,type}))).arrayBuffer());
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[34,16]);
  assert.deepEqual(await json('/queue'),{queue_running:[],queue_pending:[]});
  console.log(JSON.stringify({cpuComfyVersion:stats.system.comfyui_version,catalogRoutes:Object.keys(cases).length+1,routedPromptNode:'2',
    previewSubmitted:false, modelFreeResult:'34x16 PNG', onlyOutputNode:'4',historyJobsAdded:1}));
} finally {
  await client.close().catch(()=>{});
  await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});
}
