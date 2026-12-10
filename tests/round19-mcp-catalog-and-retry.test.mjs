import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock, PNG, until } from './scoped/engine/mock.mjs';

const root = process.env.AGY_BUNDLE_DIR ?? fileURLToPath(new URL('..', import.meta.url));
const graph=JSON.parse(await readFile(path.join(root,'examples/01-local-smoke.api.json'),'utf8'));
const objectInfo={
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],color:['INT'],batch_size:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};

async function setup(t) {
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-r19-mcp-'));
  const client=new Client({name:'round19-mcp',version:'1'});
  t.after(async()=>{await client.close().catch(()=>{});await rm(home,{recursive:true,force:true});});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'dist/mcp-server.mjs')],stderr:'pipe',
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'legacy'),AGY_COMFYUI_DATA_DIR:path.join(home,'device'),
      AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_NATIVE_HOST:''}}));
  const raw=(name,args={})=>client.callTool({name:'comfyui_'+name,arguments:args});
  const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);
  const call=async(name,args)=>{
    const r=await raw(name,args);
    assert.ok(!r.isError,name+': '+r.content[0]?.text);
    return unpack(r);
  };
  async function fails(name,args,code){
    const r=await raw(name,args);
    assert.equal(r.isError,true,name+' should refuse');
    if(code)assert.equal(unpack(r).code,code,r.content[0].text);
    return r;
  }
  return {client,raw,call,fails,unpack};
}

test('stdio feeds compact exact model names and stable continuation; model changes and a different device invalidate the previous page', {timeout:15000},async t=>{
  const c=await setup(t);
  const device2=await mock({objectInfo});t.after(()=>device2.stop());
  let names=['c.safetensors','a.safetensors','b.safetensors'];
  const requests=[];
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let block=false;
  const server=createServer(async(req,res)=>{
    requests.push(req.url);
    const models=req.url==='/models/checkpoints';
    if(models&&block){entered.resolve();await release.promise;}
    if(res.destroyed)return;
    const data=models?names:req.url==='/models'?['vae','checkpoints']:{system:{os:'fixture'},devices:[]};
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(data));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{release.resolve();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const device='http://127.0.0.1:'+server.address().port;
  const tool=(await c.client.listTools()).tools.find(v=>v.name==='comfyui_list_models');
  assert.equal(tool.annotations.readOnlyHint,true);
  assert.ok(tool.inputSchema.properties.expectedRevision);
  await c.call('connect',{url:device,autoDetect:false});
  const folders=await c.call('list_models',{limit:1,expectedComfyUrl:device});
  assert.deepEqual(folders.folders,['checkpoints']);
  assert.equal(folders.nextOffset,1);
  const first=await c.call('list_models',{type:'checkpoints',search:'.SAFETENSORS',limit:1});
  assert.match(first.revision,/^[a-f0-9]{64}$/);
  assert.equal(first.comfyUrl,device);
  assert.deepEqual(first.models,['a.safetensors']);
  assert.equal(first.nextOffset,1);
  names.reverse();
  const next=await c.call('list_models',{type:'checkpoints',search:'.safetensors',offset:first.nextOffset,expectedRevision:first.revision});
  assert.deepEqual(next.models,['b.safetensors','c.safetensors']);
  assert.equal(next.nextOffset,undefined);
  names[2]='d.safetensors';
  await c.fails('list_models',{type:'checkpoints',search:'.safetensors',offset:1,expectedRevision:first.revision},'MODEL_CATALOG_CHANGED');
  await c.fails('list_models',{type:'checkpoints',expectedRevision:folders.revision},'MODEL_CATALOG_CHANGED');
  await c.fails('list_models',{type:'..'});
  await c.fails('list_models',{fromDirectory:true,expectedRevision:first.revision},'MODEL_CATALOG_OPTION_CONFLICT');
  assert.equal(requests.includes('/'),false,'a model category is never treated as a different backend route');
  names=['0'.repeat(8000), ...Array.from({length:80},(_,i)=>String(i+10)+'a'.repeat(1500)+'.safetensors')];
  const large=await c.call('list_models',{type:'checkpoints',limit:80});
  assert.equal(large.omittedCount,1);
  assert.equal(large.nextOffset,large.models.length+1);
  assert.ok(large.nextOffset<large.total && large.nextOffset>1);
  assert.ok(Buffer.byteLength(JSON.stringify(large))<64*1024);
  assert.ok(large.models.every(name=>names.includes(name)&&name.length<2000));

  block=true;
  const pending=c.fails('list_models',{type:'checkpoints'},'MODEL_CATALOG_CHANGED');
  await entered.promise;
  await c.call('connect',{url:device2.base,autoDetect:false});
  release.resolve();
  await pending;
  await c.fails('list_models',{type:'checkpoints',expectedRevision:large.revision},'MODEL_CATALOG_CHANGED');
  await c.fails('list_models',{type:'checkpoints',expectedComfyUrl:device},'COMFY_ENDPOINT_MISMATCH');
});

test('public and Studio retry pin fresh dispatch to the selected device, while keyed replay never submits again', {timeout:15000},async t=>{
  const c=await setup(t);
  const device=await mock({objectInfo});t.after(()=>device.stop());
  await c.call('connect',{url:device.base,autoDetect:false});
  const original=(await c.call('run_workflow',{workflowJson:graph,mode:'async'})).job;
  device.finish(device.posts[0].id);
  assert.equal((await c.call('wait_job',{jobId:original.id,timeoutSec:5})).job.status,'completed');
  const pins={jobId:original.id,idempotencyKey:'reviewed-retry',expectedComfyUrl:'http://127.0.0.1:1'};
  await c.fails('ui_job_action',{action:'retry',...pins},'COMFY_ENDPOINT_MISMATCH');
  await c.fails('retry_job',pins,'COMFY_ENDPOINT_MISMATCH');
  assert.equal((await c.call('find_submission',{idempotencyKey:pins.idempotencyKey})).found,false);
  assert.equal(device.wirePrompts.length,1);
  const fresh=await c.call('retry_job',{...pins,expectedComfyUrl:device.base});
  assert.notEqual(fresh.job.id,original.id);
  const replay=await c.call('ui_job_action',{action:'retry',...pins});
  assert.equal(replay.replayed,true);
  assert.equal(replay.job.id,fresh.job.id);
  assert.equal(device.wirePrompts.length,2);
});

test('native get_workflow accepts the already-admitted old graph switch with either ID field', {timeout:15000},async t=>{
  const c=await setup(t);
  const device=await mock({objectInfo});t.after(()=>device.stop());
  await c.call('connect',{url:device.base,autoDetect:false});
  const saved=(await c.call('import_workflow',{name:'Graph alias fixture',workflowJson:graph,autoValidate:false})).workflow;
  for(const field of ['id','workflowId']){
    assert.deepEqual((await c.call('get_workflow',{[field]:saved.id,includeGraph:true,liveChoices:false})).apiPrompt,graph);
    assert.equal((await c.call('get_workflow',{[field]:saved.id,includeGraph:false,liveChoices:false})).apiPrompt,undefined);
  }
  await c.fails('get_workflow',{workflowId:saved.id,includeGraph:true,includePromptGraph:false},'WORKFLOW_OPTION_CONFLICT');
  assert.equal(device.wirePrompts.length,0);
});

test('sync and wait completion read only a verified per-job raster, not arbitrary archive bytes', {timeout:15000},async t=>{
  const c=await setup(t);
  const device=await mock({objectInfo});t.after(()=>device.stop());
  await c.call('connect',{url:device.base,autoDetect:false});
  const waiting=c.raw('run_workflow',{workflowJson:graph,mode:'sync',waitTimeoutSec:5});
  await until(()=>device.posts.length===1);
  device.finish(device.posts[0].id);
  const original=await waiting;
  const done=c.unpack(original).job;
  assert.equal(done.status,'completed');
  assert.deepEqual(Buffer.from(original.content.find(b=>b.type==='image').data,'base64'),PNG);
  const [out]=done.outputs;
  const waitArgs={jobId:done.id,timeoutSec:2};
  assert.ok((await c.raw('wait_job',waitArgs)).content.some(b=>b.type==='image'));
  await writeFile(out.localPath,'local bytes that must not be returned as a raster');
  const after=await c.raw('wait_job',waitArgs);
  assert.equal(c.unpack(after).job.status,'completed');
  assert.equal(c.unpack(after).job.outputs[0].id,out.id);
  assert.ok(after.content.every(b=>b.type==='text'));
  assert.equal(device.wirePrompts.length,1);
});
