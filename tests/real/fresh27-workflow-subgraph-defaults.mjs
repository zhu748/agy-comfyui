/** Run against a disposable stock CPU ComfyUI: node this-file.mjs http://127.0.0.1:PORT [bundle]. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export function makeCanvas({ proxy = true, duplicate = false } = {}) {
  return {
    version: 1,
    nodes: [
      { id: 5, type:'sub-colors', widgets_values:[], properties:proxy ? { proxyWidgets:[['1','width'],['2','width']] } : {},
        inputs:[{ name:'width', type:'INT', widget:{name:'width'}, link:null }],
        outputs:[
          {name:'left',type:'IMAGE',links:[5]},
          {name:duplicate?'left':'right',type:'IMAGE',links:[6]},
        ] },
      { id: 6, type:'SaveImage', widgets_values:['fresh27/left'], inputs:[{name:'images',type:'IMAGE',link:5}] },
      { id: 7, type:'SaveImage', widgets_values:['fresh27/right'], inputs:[{name:'images',type:'IMAGE',link:6}] },
    ],
    links:[[5,5,0,6,0,'IMAGE'],[6,5,1,7,0,'IMAGE']],
    definitions:{subgraphs:[{
      id:'sub-colors',
      inputs:[{name:'width',type:'INT',linkIds:[1]}],
      outputs:[{name:'left',type:'IMAGE',linkIds:[2]},{name:'right',type:'IMAGE',linkIds:[3]}],
      nodes:[
        {id:1,type:'EmptyImage',widgets_values:[28,16,1,0x3c8296],inputs:[{name:'width',type:'INT',link:1}],outputs:[{type:'IMAGE',links:[2]}]},
        {id:2,type:'EmptyImage',widgets_values:[36,16,1,0x986246],outputs:[{type:'IMAGE',links:[3]}]},
      ],
      links:[[1,-10,0,1,0,'INT'],[2,1,0,-20,0,'IMAGE'],[3,2,0,-20,1,'IMAGE']],
    }]},
  };
}

export async function exerciseSubgraphDefaults(url,{real=false,bundle=root}={}) {
  const home=await mkdtemp(join(tmpdir(),'agy-fresh27-subgraph-defaults-'));
  const client=new Client({name:'fresh27-subgraph-defaults',version:'1'});
  const get=async route=>{
    const response=await fetch(new URL(route,url),{redirect:'error',signal:AbortSignal.timeout(8000)});
    assert.equal(response.ok,true,route+' returned '+response.status);
    return response;
  };
  const json=async route=>(await get(route)).json();
  try {
    const start=real?Object.keys(await json('/history')).sort():[];
    if(real) assert.ok((await json('/system_stats')).devices.some(d=>d.type==='cpu'));
    await client.connect(new StdioClientTransport({command:process.execPath,cwd:bundle,args:[join(bundle,'dist/mcp-server.mjs')],
      env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:join(home,'native'),
        AGY_COMFYUI_DATA_DIR:join(home,'scoped'),AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}}));
    const call=async(name,args,expectedError=false)=>{
      const r=await client.callTool({name:'comfyui_'+name,arguments:args,
        _meta:{'antigravity.google/root_conversation_id':'fresh27-subgraph-defaults'}},undefined,{timeout:30000});
      assert.equal(Boolean(r.isError),expectedError,name+': '+r.content[0]?.text);
      return r.structuredContent??(expectedError ? r.content[0].text : JSON.parse(r.content[0].text));
    };
    await call('connect',{url,autoDetect:false});
    const bad=makeCanvas({proxy:false,duplicate:true});
    const rejected=await call('validate_workflow',{workflowJson:bad,expectedComfyUrl:url,includePlan:true});
    assert.equal(rejected.valid,false,'must not route both output positions through the first matching port');
    assert.equal(rejected.issues[0].code,'INVALID_WORKFLOW');
    assert.match(rejected.issues[0].message,/same definition port/);
    const badImport=await call('import_workflow',{name:'Ambiguous subgraph outputs',workflowJson:bad,autoValidate:false},true);
    assert.match(typeof badImport==='string'?badImport:badImport.error,/same definition port/);
    const canvas=makeCanvas();
    const {workflow}=await call('import_workflow',{name:'Subgraph proxy defaults',workflowJson:canvas,autoValidate:true});
    const pin={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt,expectedComfyUrl:url};
    const saved=await call('get_workflow',{workflowId:workflow.id,includePromptGraph:true});
    const left=saved.apiPrompt['6'].inputs.images[0],right=saved.apiPrompt['7'].inputs.images[0];
    assert.notEqual(left,right);
    assert.equal(saved.apiPrompt[left].inputs.width,28);
    assert.equal(saved.apiPrompt[right].inputs.width,36);
    assert.equal((await call('validate_workflow',pin)).valid,true);
    if (!real) return;
    assert.deepEqual(Object.keys(await json('/history')).sort(),start,'no import or validation submits work');
    const {job}=await call('run_workflow',{...pin,mode:'async',idempotencyKey:'fresh27-stock-subgraph'});
    const done=await call('wait_job',{jobId:job.id,timeoutSec:20});
    assert.equal(done.job.status,'completed',JSON.stringify(done));
    const history=await json('/history');
    assert.deepEqual(Object.keys(history).sort(),[...start,job.promptId].sort());
    assert.deepEqual(history[job.promptId].prompt[2],Object.fromEntries(Object.entries(saved.apiPrompt).map(([id,n])=>[id,{class_type:n.class_type,inputs:n.inputs}])));
    for(const [id,width] of [['6',28],['7',36]]) {
      const [{filename,subfolder,type}]=history[job.promptId].outputs[id].images;
      const png=Buffer.from(await (await get('/view?'+new URLSearchParams({filename,subfolder,type}))).arrayBuffer());
      assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
      assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[width,16]);
    }
    console.log(JSON.stringify({cpuComfyVersion:(await json('/system_stats')).system.comfyui_version,
      proxyHostOverrides:0,duplicateOutputRejected:true,distinctOutputSizes:[[28,16],[36,16]],historyJobsAdded:1}));
  } finally {
    await client.close().catch(()=>{});
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:100});
  }
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const url=new URL(process.argv[2]); assert.equal(url.href,'http://127.0.0.1:'+url.port+'/');
  await exerciseSubgraphDefaults(url.origin,{real:true,bundle:resolve(process.argv[3]??root)});
}
