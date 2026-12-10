import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock} from './scoped/engine/mock.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const graph = JSON.parse(await readFile(path.join(root,'examples/01-local-smoke.api.json'),'utf8'));
function catalog(){
  return {
    EmptyImage:{input:{required:{width:['INT'],height:['INT'],color:['INT'],batch_size:['INT']}},output:['IMAGE'],python_module:'nodes'},
    SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
  };
}
async function setup(t, opts){
  const home = await mkdtemp(path.join(os.tmpdir(),'agy-r18-legacy-batch-'));
  const device = await mock(opts);
  const client = new Client({name:'legacy-batch-evidence',version:'1'});
  t.after(async ()=>{
    await client.close().catch(()=>{});
    await device.stop();
    await rm(home,{recursive:true,force:true});
  });
  const entry=process.env.AGY_MCP_BATCH_TEST_ENTRY??path.join(root,'dist/mcp-server.mjs');
  await client.connect(new StdioClientTransport({
    command:process.execPath,
    args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],
    cwd:root,stderr:'pipe',
    env:{...process.env,AGY_COMFY_HOME:path.join(home,'legacy'),AGY_COMFYUI_DATA_DIR:path.join(home,'active'),
      AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_NATIVE_HOST:''},
  }));
  const raw=(name,args={})=>client.callTool({name:'comfyui_'+name,arguments:args});
  const data=r=>r.structuredContent??JSON.parse(r.content[0]?.text);
  async function call(name,args){
    const r=await raw(name,args);
    assert.ok(!r.isError,r.content[0]?.text);
    return data(r);
  }
  const {sessionKey}=await call('open_session');
  await call('connect',{sessionKey,url:device.base});
  const {workflow}=await call('import_workflow',{sessionKey,name:'guarded batch',graph});
  await call('restore_legacy',{sessionKey,confirm:true});
  return {device,raw,data,call,workflowId:workflow.id};
}

for(const status of ['unconfirmed','rejected','lookup_failed']){
  test('restored Studio batch stops on '+status+' and preserves read-only recovery evidence', {timeout:20000}, async t=>{
    const objectInfo=catalog();
    const {device,raw,data,call,workflowId}=await setup(t,{objectInfo,onSubmit(state,id,_body,req,res){
      if(status==='lookup_failed' && state.posts.length===1)delete objectInfo.EmptyImage;
      if(state.posts.length!==2)return;
      state.queue.delete(id);
      if(status==='unconfirmed')req.socket.destroy();
      else if(status==='rejected'){
        res.writeHead(422,{'content-type':'application/json'});
        res.end(JSON.stringify({error:{message:'device rejected item two'}}));
      }
    }});
    const idempotencyKey='guarded-original';
    const reply=await raw('ui_workflow_action',{action:'run',workflowId,batchCount:3,idempotencyKey});
    assert.equal(reply.isError,true);
    const r=data(reply);
    assert.equal(r.code,'LEGACY_BATCH_STOPPED');
    assert.equal(r.reason,{unconfirmed:'job_unconfirmed',rejected:'job_stopped',lookup_failed:'reply_unavailable'}[status]);
    assert.equal(r.stoppedIndex,1);
    assert.equal(r.notAttemptedInThisCall,1);
    assert.equal(r.jobIds.length,status==='lookup_failed'?1:2);
    assert.deepEqual(r.jobIds,r.jobs.map(j=>j.id));
    assert.deepEqual(r.entries[0],{index:0,idempotencyKey,jobId:r.jobIds[0],lastRecordedStatus:'queued'});
    const second=r.entries[1];
    assert.equal(second.idempotencyKey,idempotencyKey+':1');
    const original=await call('find_submission',{idempotencyKey});
    assert.equal(original.job.id,r.jobIds[0]);
    const lookup=await call('find_submission',{idempotencyKey:second.idempotencyKey});
    if(status==='lookup_failed'){
      assert.equal(lookup.found,false);
      assert.equal(second.jobId,undefined,'no fabricated ID for a lost/failed response');
    } else {
      assert.equal(lookup.job.id,second.jobId);
      assert.equal(second.lastRecordedStatus,status==='rejected'?'failed':'unresolved');
    }
    assert.equal((await call('find_submission',{idempotencyKey:idempotencyKey+':2'})).found,false);
    assert.equal(device.wirePrompts.length,status==='lookup_failed'?1:2,'search and stopped batch never submit a later item');
  });
}

test('restored Studio reports every accepted item and successful same-key replay does not submit again', {timeout:15000}, async t=>{
  const {device,call,workflowId}=await setup(t,{objectInfo:catalog()});
  const args={action:'run',workflowId,batchCount:3,idempotencyKey:'guarded-complete'};
  const first=await call('ui_workflow_action',args);
  assert.equal(first.ok,true);
  assert.equal(first.batchCount,3);
  assert.equal(first.jobs.length,3);
  assert.ok(first.jobs.every(job=>job.status==='queued'));
  const replay=await call('ui_workflow_action',args);
  assert.deepEqual(replay.jobs.map(job=>job.id),first.jobs.map(job=>job.id));
  assert.equal(device.wirePrompts.length,3);
});
