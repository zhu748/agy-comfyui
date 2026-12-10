/** Same MCP entry point for fixture and opt-in stock ComfyUI CPU validation. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const makeGraph = () => ({
  1:{class_type:'EmptyImage',inputs:{width:64,height:64,batch_size:4,color:0x334455}},
  2:{class_type:'CreateVideo',inputs:{images:['1',0],fps:4}},
  3:{class_type:'SaveVideo',inputs:{video:['2',0],filename_prefix:'fresh26/branch-bounds',
    format:'mp4','format.codec':'av1','format.codec.encoding':'re-encode','format.codec.encoding.crf':60}},
});
const meta = {'antigravity.google/root_conversation_id':'fresh26-saved-branch-bounds'};

export async function exerciseBranchBounds(url, {real=false,bundle=root}={}) {
  const home = await mkdtemp(join(tmpdir(),'agy-fresh26-branch-bounds-'));
  const c = new Client({name:'fresh26-branch-bounds-test',version:'1'});
  const get=async route=>{
    const res=await fetch(new URL(route,url),{redirect:'error',signal:AbortSignal.timeout(5000)});
    assert.equal(res.ok,true,route+' returned '+res.status); return res;
  };
  const json=async route=>(await get(route)).json();
  try {
    const start=real?Object.keys(await json('/history')).sort():[];
    if(real) {
      assert.ok((await json('/system_stats')).devices.some(d=>d.type==='cpu'),'use an isolated stock CPU backend');
      const def=(await json('/object_info/SaveVideo')).SaveVideo;
      const codecs=def.input.required.format[1].options.find(o=>o.key==='mp4').inputs.required.codec;
      const max=key=>codecs[1].options.find(o=>o.key===key).inputs.optional.encoding[1].options
        .find(o=>o.key==='re-encode').inputs.required.crf[1].max;
      assert.equal(max('av1'),63);
      assert.equal(max('h264'),51);
    }
    await c.connect(new StdioClientTransport({command:process.execPath,cwd:bundle,args:[join(bundle,'dist/mcp-server.mjs')],
      env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:join(home,'native'),
        AGY_COMFYUI_DATA_DIR:join(home,'scoped'),AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}}));
    const call=async(name,args,expectError=false)=>{
      const res=await c.callTool({name:'comfyui_'+name,arguments:args,_meta:meta},undefined,{timeout:20000});
      assert.equal(!!res.isError,expectError,name+': '+res.content[0]?.text);
      return res.structuredContent??JSON.parse(res.content[0].text);
    };
    await call('connect',{url,autoDetect:false});
    for(const action of ['update_workflow','ui_workflow_action']) {
      const graph=makeGraph();
      const {workflow}=await call('import_workflow',{name:'Video codec switch '+action,workflowJson:graph,autoValidate:false});
      const pin={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt};
      const show=()=>call('get_workflow',{workflowId:workflow.id,includePromptGraph:true});
      const save=(params,expectError)=>call(action,{...pin,params,...(action==='ui_workflow_action'?{action:'update_params'}:{})},expectError);
      const select={'3.format.codec':'h264'};
      const {valid}=await call('validate_workflow',{...pin,expectedComfyUrl:url,params:select});
      assert.equal(valid,false,'preview must reject carried CRF 60 on H.264');
      const retained=await save(select,true);
      assert.equal(retained.code,'WORKFLOW_BRANCH_EDIT_REQUIRES_GRAPH');
      assert.match(retained.error,/format\.codec\.encoding\.crf/);
      for (const value of [60, '50', true, -1]) {
        const rejected=await save({...select,'3.format.codec.encoding.crf':value},true);
        assert.equal(rejected.code,'WORKFLOW_BRANCH_EDIT_REQUIRES_GRAPH',String(value));
      }
      const unchanged=await show();
      assert.equal(unchanged.updatedAt,workflow.updatedAt);
      assert.deepEqual(unchanged.apiPrompt,graph);
      const saved=await save({...select,'3.format.codec.encoding.crf':51},false);
      const readback=await show();
      const expected={...graph[3].inputs,'format.codec':'h264','format.codec.encoding.crf':51};
      assert.equal(readback.updatedAt,saved.workflow.updatedAt);
      assert.deepEqual(readback.apiPrompt[3].inputs,expected);
      assert.equal((await call('validate_workflow',{workflowId:workflow.id,expectedComfyUrl:url})).valid,true);
      if(real && action==='ui_workflow_action') {
        assert.deepEqual(Object.keys(await json('/history')).sort(),start,'all changes are no-submit');
        const {job}=await call('run_workflow',{workflowId:workflow.id,mode:'async',expectedComfyUrl:url,idempotencyKey:'fresh26-mp4'});
        const finished=await call('wait_job',{jobId:job.id,timeoutSec:20});
        assert.equal(finished.job.status,'completed',JSON.stringify(finished));
        const history=await json('/history');
        assert.deepEqual(Object.keys(history).sort(),[...start,job.promptId].sort());
        assert.deepEqual(history[job.promptId].prompt[2][3].inputs,expected);
        const output=history[job.promptId].outputs[3];
        const [{filename,subfolder,type}]=Object.values(output).flat();
        const mp4=Buffer.from(await (await get('/view?'+new URLSearchParams({filename,subfolder,type}))).arrayBuffer());
        assert.equal(mp4.subarray(4,8).toString(),'ftyp');
        assert.ok(mp4.length>100);
        console.log(JSON.stringify({savedVia:['MCP','Studio RPC'],limits:{av1:63,h264:51},retainedInvalidCrf:false,h264Crf:51,mp4:mp4.length,historyJobsAdded:1}));
      }
    }
  } finally {
    await c.close().catch(()=>{});
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:100});
  }
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const url=new URL(process.argv[2]); assert.equal(url.href,'http://127.0.0.1:'+url.port+'/');
  await exerciseBranchBounds(url.origin,{real:true,bundle:resolve(process.argv[3]??root)});
}
