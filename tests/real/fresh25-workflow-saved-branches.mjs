/** Tests the real MCP stdio entry and optional isolated stock CPU server. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const makeGraph=()=>({
  1:{class_type:'EmptyAudio',inputs:{duration:0.2,sample_rate:16000,channels:1}},
  2:{class_type:'SaveAudioAdvanced',inputs:{audio:['1',0],filename_prefix:'fresh25/saved-flac',format:'mp3','format.quality':'V0'}},
});
const meta = {'antigravity.google/root_conversation_id':'fresh25-save-dynamic'};

export async function exerciseSavedBranches(url, { real = false, bundle = root, entry } = {}) {
  const home = await mkdtemp(join(tmpdir(),'agy-fresh25-saved-branches-'));
  const c = new Client({name:'fresh25-saved-branch-test',version:'1'});
  const get=async(route)=>{
    const res=await fetch(new URL(route,url),{redirect:'error',signal:AbortSignal.timeout(5000)});
    assert.equal(res.ok,true,route+' returned '+res.status); return res;
  };
  const json=async route=>(await get(route)).json();
  try {
    const start=real?Object.keys(await json('/history')).sort():[];
    if(real) {
      const stats=await json('/system_stats');
      assert.ok(stats.devices.some(d=>d.type==='cpu'),'use an isolated stock CPU backend');
      const def=(await json('/object_info/SaveAudioAdvanced')).SaveAudioAdvanced;
      assert.deepEqual(def.input.required.format[1].options.find(o=>o.key==='flac').inputs.required,{});
      assert.ok(def.input.required.format[1].options.find(o=>o.key==='mp3').inputs.required.quality[1].options.includes('V0'));
    }
    await c.connect(new StdioClientTransport({command:process.execPath,cwd:bundle,args:[entry ?? join(bundle,'dist/mcp-server.mjs')],
      env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:join(home,'native'),
        AGY_COMFYUI_DATA_DIR:join(home,'scoped'),AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}}));
    const call=async(name,args,expectError=false)=>{
      const res=await c.callTool({name:'comfyui_'+name,arguments:args,_meta:meta},undefined,{timeout:20000});
      assert.equal(!!res.isError,expectError,name+': '+res.content[0]?.text);
      return res.structuredContent??JSON.parse(res.content[0].text);
    };
    await call('connect',{url,autoDetect:false});
    for(const action of ['update_workflow','ui_workflow_action']){
      const graph=makeGraph();
      const {workflow}=await call('import_workflow',{name:'Audio preset '+action,workflowJson:graph,autoValidate:false});
      const pin={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt};
      const show=()=>call('get_workflow',{workflowId:workflow.id,includePromptGraph:true});
      const save=(params,fail=false,pinned=pin)=>call(action,{...pinned,params,...(action==='ui_workflow_action'?{action:'update_params'}:{})},fail);
      const preview=await call('validate_workflow',{...pin,expectedComfyUrl:url,params:{audio_format:'flac'},includePlan:true});
      assert.equal(preview.valid,true,JSON.stringify(preview));
      assert.equal(preview.executionPlan.parameterEffects.removedInactiveInputCount,1);
      // Author deliberately kept the obsolete value. Never delete the explicit
      // intent or commit a graph whose selected branch doesn't accept it.
      assert.equal((await save({audio_format:'flac',audio_quality:'V0'},true)).code,'WORKFLOW_BRANCH_EDIT_REQUIRES_GRAPH');
      assert.equal((await save({audio_format:'opus'},true)).code,'WORKFLOW_BRANCH_EDIT_REQUIRES_GRAPH');
      assert.deepEqual((await show()).apiPrompt,graph);
      const previousSave=await save({audio_format:'flac'});
      const saved=await show();
      assert.deepEqual(saved.apiPrompt[2].inputs,{audio:['1',0],filename_prefix:'fresh25/saved-flac',format:'flac'});
      assert.equal((await call('get_workflow',{workflowId:workflow.id,parameterView:{limit:32}})).parameterPage.items.some(p=>p.key==='audio_quality'),false);
      const now=await call('validate_workflow',{workflowId:workflow.id,expectedComfyUrl:url});
      assert.equal(now.valid,true,JSON.stringify(now));
      const switchedPin={workflowId:workflow.id,expectedWorkflowUpdatedAt:previousSave.workflow.updatedAt};
      assert.equal((await save({audio_format:'mp3'},true,switchedPin)).code,'WORKFLOW_BRANCH_EDIT_REQUIRES_GRAPH');
      assert.deepEqual((await show()).apiPrompt,saved.apiPrompt,'a reverse edit cannot invent missing required quality');

      if(real && action==='ui_workflow_action'){
        assert.deepEqual(Object.keys(await json('/history')).sort(),start,'editing must not submit');
        const {job}=await call('run_workflow',{workflowId:workflow.id,mode:'async',expectedComfyUrl:url,idempotencyKey:'fresh25-saved-dynamic-flac'});
        assert.equal((await call('wait_job',{jobId:job.id,timeoutSec:20})).job.status,'completed');
        const history=await json('/history');
        assert.deepEqual(Object.keys(history).sort(),[...start,job.promptId].sort());
        assert.deepEqual(history[job.promptId].prompt[2][2].inputs,saved.apiPrompt[2].inputs);
        const [{filename,subfolder,type}]=history[job.promptId].outputs[2].audio;
        const flac=Buffer.from(await (await get('/view?'+new URLSearchParams({filename,subfolder,type}))).arrayBuffer());
        assert.equal(flac.subarray(0,4).toString(),'fLaC');
        assert.ok(flac.length>100);
        console.log(JSON.stringify({savedVia:['MCP','Studio RPC'],retired:'format.quality',invalidSavePreservedTemplate:true,realAudioBytes:flac.length,historyJobsAdded:1}));
      }
    }
    const freshGraph=makeGraph();
    freshGraph[2].inputs.format='flac'; delete freshGraph[2].inputs['format.quality'];
    const {workflow:fresh}=await call('import_workflow',{name:'Fresh FLAC source',workflowJson:freshGraph,autoValidate:false});
    const refused=await call('update_workflow',{workflowId:fresh.id,expectedWorkflowUpdatedAt:fresh.updatedAt,params:{'2.format':'mp3'}},true);
    assert.equal(refused.code,'WORKFLOW_BRANCH_EDIT_REQUIRES_GRAPH');
    assert.deepEqual((await call('get_workflow',{workflowId:fresh.id,includePromptGraph:true})).apiPrompt,freshGraph);
  } finally {
    await c.close().catch(()=>{});
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:100});
  }
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const url=new URL(process.argv[2]); assert.equal(url.href,'http://127.0.0.1:'+url.port+'/');
  await exerciseSavedBranches(url.origin,{real:true,bundle:resolve(process.argv[3]??root),entry:process.env.AGY_SAVED_BRANCH_ENTRY});
}
