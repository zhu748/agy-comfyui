/** Requires a disposable stock CPU ComfyUI, no custom/cloud nodes. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root=resolve(fileURLToPath(new URL('../..',import.meta.url)));
export const previewModule='comfy_extras.nodes_preview_any';
export const previewText='Stock CPU preview: 节点 evidence 😀';
export function canvasWithPreview(values=[null,null,null]){
  return {
    version:1,
    nodes:[
      {id:1,type:'PrimitiveString',widgets_values:[previewText],outputs:[{name:'STRING',type:'STRING',links:[8]}]},
      {id:2,type:'PreviewAny',widgets_values:values,inputs:[{name:'source',type:'*',link:8}]},
    ],
    links:[{id:8,origin_id:1,origin_slot:0,target_id:2,target_slot:0,type:'STRING'}],
  };
}

export async function exercisePreviewText(url,{real=false,bundle=root}={}){
  const home=await mkdtemp(join(tmpdir(),'agy-fresh28-preview-text-'));
  const client=new Client({name:'fresh28-workflow-preview-text',version:'1'});
  const get=async route=>{
    const response=await fetch(new URL(route,url),{redirect:'error',signal:AbortSignal.timeout(8000)});
    assert.equal(response.ok,true,route+' returned '+response.status);
    return response.json();
  };
  try {
    const stats=real ? await get('/system_stats') : undefined;
    if (real) assert.ok(stats.devices.some(d=>d.type==='cpu'));
    const initial=real ? Object.keys(await get('/history')).sort() : [];
    await client.connect(new StdioClientTransport({command:process.execPath,cwd:bundle,args:[join(bundle,'dist/mcp-server.mjs')],
      env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:join(home,'native'),
        AGY_COMFYUI_DATA_DIR:join(home,'scoped'),AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}}));
    const call=async(name,args)=>{
      const r=await client.callTool({name:'comfyui_'+name,arguments:args,
        _meta:{'antigravity.google/root_conversation_id':'fresh28-stock-preview-text'}},undefined,{timeout:30000});
      assert.notEqual(Boolean(r.isError),true,name+': '+r.content[0]?.text);
      return r.structuredContent??JSON.parse(r.content[0].text);
    };
    await call('connect',{url,autoDetect:false});
    const invalid=await call('validate_workflow',{workflowJson:canvasWithPreview([null,'not-a-serialized-preview-setting']),expectedComfyUrl:url});
    assert.equal(invalid.valid,false);
    assert.match(invalid.issues[0].message,/account for every serialized widget/);
    const {workflow,validation}=await call('import_workflow',{
      name:'Stock Preview as Text',workflowJson:canvasWithPreview(),autoValidate:true,
    });
    assert.equal(validation.valid,true,JSON.stringify(validation));
    const pin={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt,expectedComfyUrl:url};
    const saved=await call('get_workflow',{workflowId:workflow.id,includePromptGraph:true});
    assert.deepEqual(saved.apiPrompt['2'].inputs,{source:['1',0]});
    const plan=await call('validate_workflow',{...pin,outputNodes:['2'],includePlan:true});
    assert.equal(plan.valid,true,JSON.stringify(plan));
    assert.deepEqual(plan.executionPlan.outputSelection.outputIds,['2']);
    assert.doesNotMatch(JSON.stringify(plan),/Stock CPU preview/);
    if (!real) return;
    assert.deepEqual(Object.keys(await get('/history')).sort(),initial,'preview/import/validation never submits');
    const {job}=await call('run_workflow',{...pin,outputNodes:['2'],mode:'async',idempotencyKey:'fresh28-stock-preview-text'});
    const done=await call('wait_job',{jobId:job.id,timeoutSec:20});
    assert.equal(done.job.status,'completed',JSON.stringify(done));
    const history=await get('/history');
    assert.deepEqual(Object.keys(history).sort(),[...initial,job.promptId].sort());
    assert.deepEqual(history[job.promptId].prompt[2]['2'].inputs,{source:['1',0]});
    assert.deepEqual(history[job.promptId].outputs['2'].text,[previewText]);
    const catalog=await call('get_job',{jobId:job.id,textView:{kind:'catalog'}});
    const row=catalog.textView.items.find(n=>n.nodeId==='2');
    assert.ok(row,JSON.stringify(catalog));
    assert.doesNotMatch(JSON.stringify(catalog),/Stock CPU preview/);
    const chunk=await call('get_job',{jobId:job.id,textView:{kind:'chunk',nodeId:'2',revision:row.revision}});
    assert.equal(chunk.textView.text,previewText);
    console.log(JSON.stringify({cpuComfyVersion:stats.system.comfyui_version,outputNode:'2',historyJobsAdded:1,exactTextChunk:true}));
  } finally {
    await client.close().catch(()=>{});
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:100});
  }
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const url=new URL(process.argv[2]); assert.equal(url.href,'http://127.0.0.1:'+url.port+'/');
  await exercisePreviewText(url.origin,{real:true,bundle:resolve(process.argv[3]??root)});
}
