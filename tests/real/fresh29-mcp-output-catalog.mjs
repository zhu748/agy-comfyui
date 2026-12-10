/** Optional packaged stdio + stock ComfyUI CPU archive continuation check.
 * node tests/real/fresh29-mcp-output-catalog.mjs http://127.0.0.1:PORT /path/to/installed/plugin
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [url,bundle]=process.argv.slice(2);
if(!url||!bundle)throw Error('Pass a fresh isolated loopback CPU endpoint and plugin directory.');
const endpoint=new URL(url);
assert.equal(endpoint.origin,url);
assert.equal(endpoint.hostname,'127.0.0.1');
assert.equal(endpoint.protocol,'http:');
const get=async(path)=>{
  const r=await fetch(new URL(path,endpoint),{redirect:'error',signal:AbortSignal.timeout(6000)});
  assert.equal(r.ok,true,path+' HTTP '+r.status);
  return r;
};
const history=async()=>(await get('/history')).json();
const stats=await (await get('/system_stats')).json();
assert.ok(stats.devices.some(d=>d.type==='cpu'));
assert.deepEqual(await history(),{},'must use a fresh isolated CPU device');
const home=await mkdtemp(join(tmpdir(),'agy-fresh29-mcp-output-real-'));
const client=new Client({name:'fresh29 archive CPU probe',version:'1'});
try{
  const folder=resolve(bundle);
  const pipe=new StdioClientTransport({command:process.execPath,cwd:folder,args:[join(folder,'dist/mcp-server.mjs')],
    stderr:'pipe',env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:join(home,'legacy'),
      AGY_COMFYUI_DATA_DIR:join(home,'native'),AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}});
  pipe.stderr?.resume();
  await client.connect(pipe);
  const raw=(name,args)=>client.callTool({name:'comfyui_'+name,arguments:args,
    _meta:{'antigravity.google/root_conversation_id':'fresh29-real-output-catalog'}},undefined,{timeout:30000});
  const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);
  const ok=async(name,args)=>{const r=await raw(name,args);assert.equal(!!r.isError,false,r.content[0]?.text);return unpack(r);};
  await ok('connect',{url,autoDetect:false});
  const graph={'1':{class_type:'EmptyImage',inputs:{width:64,height:48,batch_size:1,color:0x334466}},
    '2':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'archive/first'}},
    '3':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'archive/second'}},
    '4':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'archive/third'}}};
  const {workflow}=await ok('import_workflow',{name:'CPU paged archive',workflowJson:graph,autoValidate:false});
  const pin={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt,expectedComfyUrl:url};
  const plan=await ok('validate_workflow',{...pin,includePlan:true});
  assert.equal(plan.valid,true,JSON.stringify(plan.issues));
  const req={...pin,mode:'async',idempotencyKey:'fresh29-real-archive'};
  const submitted=await ok('run_workflow',req);
  const {job}=await ok('wait_job',{jobId:submitted.job.id,timeoutSec:20});
  assert.equal(job.status,'completed');
  assert.equal(job.outputCount??job.outputs.length,3);
  const query={jobId:job.id,includeImageBlocks:false,limit:1};
  const first=await ok('get_outputs',query);
  assert.equal(first.total,3);
  assert.equal(first.nextOffset,1);
  assert.match(first.outputRevision,/^[a-f0-9]{64}$/);
  const next={...query,offset:first.nextOffset,expectedOutputRevision:first.outputRevision};
  const second=await ok('get_outputs',next);
  assert.equal(second.outputRevision,first.outputRevision);
  assert.notEqual(second.outputs[0].outputId,first.outputs[0].outputId);
  const [{outputId}]=first.outputs;
  const old=await (await get('/view?'+new URLSearchParams({filename:first.assets[0].filename,
    subfolder:first.assets[0].subfolder,type:'output'}))).arrayBuffer();
  const png=Buffer.from(old);
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[64,48]);
  await ok('forget_asset',{jobId:job.id,outputId,confirm:true});
  const stale=await raw('get_outputs',{...next,includeImageBlocks:true});
  assert.equal(stale.isError,true);
  assert.equal(unpack(stale).code,'OUTPUT_CATALOG_CHANGED');
  assert.equal(unpack(stale).assets,undefined);
  assert.equal(stale.content.some(item=>item.type==='image'),false);
  const recovered=await ok('get_outputs',query);
  assert.equal(recovered.total,2);
  assert.equal(recovered.outputs[0].outputId,second.outputs[0].outputId);
  assert.notEqual(recovered.outputRevision,first.outputRevision);
  const stillThere=await (await get('/view?'+new URLSearchParams({filename:first.assets[0].filename,
    subfolder:first.assets[0].subfolder,type:'output'}))).arrayBuffer();
  assert.deepEqual(Buffer.from(stillThere),png,'hiding index leaves the actual CPU file intact');
  assert.deepEqual(Object.keys(await history()),[job.promptId]);
  assert.deepEqual(await (await get('/queue')).json(),{queue_running:[],queue_pending:[]});
  console.log(JSON.stringify({version:stats.system.comfyui_version,device:'cpu',size:[64,48],
    totalBefore:first.total,totalAfter:recovered.total,continuation:unpack(stale).code,retainedBytes:png.length,history:1,queue:'empty'}));
}finally{
  await client.close().catch(()=>{});
  await rm(home,{recursive:true,force:true});
}
