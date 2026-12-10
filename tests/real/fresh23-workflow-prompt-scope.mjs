/** Optional: node tests/real/fresh23-workflow-prompt-scope.mjs http://127.0.0.1:PORT [bundle] */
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
const home = await mkdtemp(join(tmpdir(), 'agy-fresh23-workflow-'));
const client = new Client({name:'fresh23-prompt-branch-real', version:'1'});
async function get(route) {
  const response = await fetch(new URL(route,url), {redirect:'error',signal:AbortSignal.timeout(5000)});
  assert.equal(response.ok,true,route+' returned '+response.status);
  return response;
}
const json = async route => (await get(route)).json();
const node = (class_type,inputs) => ({class_type,inputs});
const graph = {
  1:node('CLIPTextEncode',{text:'first default'}),
  2:node('KSampler',{positive:['1',0]}),
  3:node('VAEDecode',{samples:['2',0]}),
  4:node('SaveImage',{images:['3',0],filename_prefix:'fresh23/prompt-first'}),
  5:node('CLIPTextEncode',{text:'second default'}),
  6:node('KSampler',{positive:['5',0]}),
  7:node('VAEDecode',{samples:['6',0]}),
  8:node('SaveImage',{images:['7',0],filename_prefix:'fresh23/prompt-second'}),
};
const routes = {
  ControlNetApplySD3:['positive','negative'],
  LTXVAddGuide:['positive','negative'],
  LTXVAddLatentGuide:['positive','negative'],
  LTXVCropGuides:['positive','negative'],
  ReferenceMultiLatent:['positive','negative'],
  FluxKontextMultiReferenceLatentMethod:['conditioning'],
  ConditioningSetAreaPercentageVideo:['conditioning'],
};
try {
  const stats=await json('/system_stats');
  assert.ok(stats.devices.some(d=>d.type==='cpu'),'Use an isolated CPU device.');
  assert.deepEqual(await json('/queue'),{queue_running:[],queue_pending:[]});
  const before=Object.keys(await json('/history')).sort();
  for(const [classType,inputs] of Object.entries(routes)){
    const info=(await json('/object_info/'+classType))[classType];
    assert.ok(info,classType);
    for(const [slot,input] of inputs.entries()){
      assert.equal(info.output[slot],'CONDITIONING',classType+' output '+slot);
      assert.equal((info.input.required[input]??info.input.optional?.[input])?.[0],'CONDITIONING',classType+'.'+input);
    }
  }
  await client.connect(new StdioClientTransport({command:process.execPath,cwd:bundle,args:[join(bundle,'dist/mcp-server.mjs')],
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1',
      AGY_COMFYUI_DATA_DIR:join(home,'scoped'),AGY_COMFY_HOME:join(home,'native')}}));
  const call=async(name,args)=>{
    const r=await client.callTool({name:'comfyui_'+name,arguments:args,
      _meta:{'antigravity.google/root_conversation_id':'fresh23-workflow-real'}},undefined,{timeout:30000});
    assert.ok(!r.isError,name+': '+r.content[0]?.text);
    return r.structuredContent??JSON.parse(r.content[0].text);
  };
  await call('connect',{url:url.origin,autoDetect:false});
  if (process.env.AGY_TEST_MEMORY_CONTROL === '1') {
    // Opt in only on the disposable CPU backend: these flags affect the entire device.
    for (const action of ['free_vram','free_memory_only','unload_models']) {
      const r=await call('control',{action,expectedComfyUrl:url.origin});
      assert.equal(r.comfyUrl,url.origin);
      assert.deepEqual(r.receipt,{requestStatus:'acknowledged',reason:'device_ack',httpStatus:200,verificationStatus:'not_checked'});
      console.log(action + ': HTTP 200 acknowledged, effect not checked');
    }
  }
  const {workflow}=await call('import_workflow',{name:'Fresh23 two-output text scope',workflowJson:graph,autoValidate:false});
  const pin={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt,expectedComfyUrl:url.origin};
  const request={...pin,params:{positive_prompt:'selected text'},includePlan:true};
  const all=await call('validate_workflow',{...request,outputNodes:['4','8']});
  assert.equal(all.issues[0]?.code,'INVALID_OVERRIDE');
  const selected=await call('validate_workflow',{...request,outputNodes:['8']});
  assert.equal(selected.staticValid,true,JSON.stringify(selected));
  assert.equal(selected.valid,false,'The preview fixture intentionally lacks actual CLIP, model and VAE nodes.');
  assert.equal(selected.outputSelectionValidated,true);
  assert.deepEqual(selected.executionPlan.outputSelection.outputIds,['8']);
  assert.deepEqual(selected.executionPlan.parameterEffects.changedNodeIds,['5']);
  assert.deepEqual((await call('get_workflow',{workflowId:workflow.id,includePromptGraph:true})).apiPrompt,graph);
  assert.deepEqual(Object.keys(await json('/history')).sort(),before);

  // Independently execute a model-free output selection with the same bundle.
  const smoke={
    1:node('EmptyImage',{width:20,height:12,batch_size:1,color:0x1e4262}),
    2:node('SaveImage',{images:['1',0],filename_prefix:'fresh23/unselected'}),
    3:node('EmptyImage',{width:30,height:16,batch_size:1,color:0x283950}),
    4:node('SaveImage',{images:['3',0],filename_prefix:'fresh23/selected'}),
  };
  const {job}=await call('run_workflow',{workflowJson:smoke,expectedComfyUrl:url.origin,
    outputNodes:['4'],params:{'3.width':34},mode:'async',idempotencyKey:'fresh23-real-output-scope'});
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
  console.log(JSON.stringify({cpuComfyVersion:stats.system.comfyui_version,catalogRoutes:Object.keys(routes).length,selectedPromptNode:'5',
    fullGraphAmbiguityRejected:true,previewSubmitted:false,modelFreeResult:'34x16 PNG',onlyOutputNode:'4',historyJobsAdded:1}));
} finally {
  await client.close().catch(()=>{});
  await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});
}
