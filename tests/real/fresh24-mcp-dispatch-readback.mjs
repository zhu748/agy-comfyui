// Use a dedicated ComfyUI CPU process; this test actually submits two jobs.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const base=new URL(process.argv[2]);
assert.equal(base.href,'http://127.0.0.1:'+base.port+'/');
const bundle=resolve(process.argv[3]);
const home=await mkdtemp(join(tmpdir(),'agy-fresh24-mcp-cpu-'));
const cli=new Client({name:'fresh24 independent CPU MCP',version:'1'});
const get=async route=>{
  const r=await fetch(new URL(route,base),{signal:AbortSignal.timeout(10000),redirect:'error'});
  assert.equal(r.ok,true,route+' HTTP '+r.status); return r;
};
const json=async route=>(await get(route)).json();
const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);
try {
  const stats=await json('/system_stats');
  assert.ok(stats.devices.some(d=>d.type==='cpu'));
  assert.deepEqual(await json('/queue'),{queue_running:[],queue_pending:[]});
  const before=Object.keys(await json('/history')).sort();
  await cli.connect(new StdioClientTransport({command:process.execPath,args:[join(bundle,'dist/mcp-server.mjs')],cwd:bundle,
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFYUI_DATA_DIR:join(home,'native'),AGY_COMFY_HOME:join(home,'legacy'),
      AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1'}}));
  const raw=(name,args={})=>cli.callTool({name:'comfyui_'+name,arguments:args,
    _meta:{'antigravity.google/root_conversation_id':'fresh24-real-mcp-cpu-owner'}},undefined,{timeout:45000});
  const call=async (...a)=>{const r=await raw(...a);assert.equal(!!r.isError,false,r.content[0]?.text);return unpack(r);};
  await call('connect',{url:base.origin,autoDetect:false});
  const graph={
    1:{class_type:'EmptyImage',inputs:{width:21,height:13,batch_size:1,color:0x273f59}},
    2:{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'fresh24-mcp-native/verified'}},
  };
  const {workflow}=await call('import_workflow',{workflowJson:graph,name:'Fresh24 MCP stock CPU saved'});
  const {sessionKey}=await call('open_session');
  await call('connect',{sessionKey,url:base.origin});
  const {workflow:legacy}=await call('import_workflow',{sessionKey,graph,name:'Fresh24 MCP stock CPU legacy'});
  await call('restore_legacy',{sessionKey,confirm:true});
  for(const workflowId of [workflow.id,'legacy:'+legacy.id]){
    const bad=await raw('ui_workflow_action',{action:'run',workflowId,jsonText:'{}',idempotencyKey:'not-sent-'+workflowId});
    assert.equal(bad.isError,true);
    assert.equal(unpack(bad).code,'WORKFLOW_SOURCE_CONFLICT');
    assert.equal((await call('find_submission',{idempotencyKey:'not-sent-'+workflowId})).found,false);
  }
  assert.deepEqual(Object.keys(await json('/history')).sort(),before);
  const args={workflowId:workflow.id,mode:'async',batchCount:2,idempotencyKey:'fresh24-real-mcp-replay',
    expectedWorkflowUpdatedAt:workflow.updatedAt,expectedComfyUrl:base.origin};
  const batch=await call('run_workflow',args);
  const ids=batch.jobs.map(j=>j.id);
  const pids=batch.jobs.map(j=>j.promptId);
  for(const jobId of ids)assert.equal((await call('wait_job',{jobId,timeoutSec:20})).job.status,'completed');
  const replay=await call('run_workflow',args);
  assert.equal(replay.replayed,true);
  assert.equal(replay.entryEvidence,'local_records_only');
  assert.deepEqual(replay.jobIds,ids);
  assert.deepEqual(replay.entries.map(e=>[e.index,e.jobId,e.submissionStatus,e.lastRecordedStatus]),[
    [0,ids[0],'accepted','completed'],[1,ids[1],'accepted','completed']]);
  const history=await json('/history');
  assert.deepEqual(Object.keys(history).sort(),[...before,...pids].sort());
  const facts=[];
  for(const pid of pids){
    const {filename,subfolder,type}=history[pid].outputs[2].images[0];
    const png=Buffer.from(await (await get('/view?'+new URLSearchParams({filename,subfolder,type}))).arrayBuffer());
    assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[21,13]);
    facts.push({pid,bytes:png.length,shape:'21×13'});
  }
  assert.deepEqual(await json('/queue'),{queue_running:[],queue_pending:[]});
  console.log(JSON.stringify({version:stats.system.comfyui_version,device:'cpu',contradictoryRunsBlocked:2,rendered:facts,
    replayMatched:true,historyJobsAdded:2}));
} finally {
  await cli.close().catch(()=>{}); await rm(home,{force:true,recursive:true,maxRetries:4,retryDelay:80});
}
