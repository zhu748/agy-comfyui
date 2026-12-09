import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PluginStore } from '../src/store/store.ts';
import { descriptor, mock, until } from './scoped/engine/mock.mjs';

const root=process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('..',import.meta.url));
const catalog={
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output_node:true,output:[],python_module:'nodes'},
};
const workflowJson={
  1:{class_type:'EmptyImage',inputs:{width:128,height:96,batch_size:1,color:0},_meta:{title:'PRIVATE-GRAPH-TITLE'}},
  2:{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'PRIVATE-PARAMETER-PREFIX'}},
};
const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);

async function fixture(t) {
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-r9-text-'));
  const dataDir=path.join(home,'native');
  const device=await mock({objectInfo:catalog});
  const client=new Client({name:'reading-generated-text-r9',version:'1'});
  t.after(async()=>{await client.close();await device.stop();await rm(home,{recursive:true,force:true});});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'dist/mcp-server.mjs')],
    stderr:'pipe',env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'legacy'),
      AGY_COMFYUI_DATA_DIR:dataDir,AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}}));
  const raw=(name,args,owner='text-origin')=>client.callTool({name:'comfyui_'+name,arguments:args,
    _meta:{'antigravity.google/root_conversation_id':owner}},undefined,{timeout:10000});
  const call=async(name,args,owner)=>{const r=await raw(name,args,owner);assert.ok(!r.isError,r.content[0]?.text);return unpack(r);};
  await call('connect',{url:device.base,autoDetect:false});
  const start=async()=>{
    const {job}=await call('run_workflow',{workflowJson,mode:'async'});
    const sent=device.posts.at(-1);
    await until(()=>device.sockets.get(sent.client_id)?.readyState===1);
    return {job,promptId:sent.id};
  };
  return {raw,call,client,device,dataDir,start};
}

function errorCode(r, code) {
  assert.equal(r.isError,true);
  const result=unpack(r);
  assert.equal(result.code,code);
  assert.equal(result.textView,undefined);
  return result;
}

test('retained text is queried by exact UTF-16 cursor without job payload, writes, or cross-scope access', {timeout:16000}, async t=>{
  const {raw,call,client,device,start}=await fixture(t);
  const standard=(await client.listTools()).tools.find(x=>x.name==='comfyui_get_job');
  assert.ok(standard.inputSchema.properties.textView);
  const {job,promptId}=await start();
  const jobId=job.id;
  const read=(textView)=>call('get_job',{jobId,textView});
  const pending=await read({kind:'catalog'});
  assert.equal(pending.textView.state,'unknown');
  assert.equal(pending.textView.total,0);
  const firstText='A😀中🧠接續-PRIVATE-GENERATED-TEXT';
  device.event(promptId,'execution_start',{});
  device.event(promptId,'executed',{node:'1',output:{text:firstText}});
  device.event(promptId,'executed',{node:'2',output:{text:'different generated text'}});
  await until(async()=> (await read({kind:'catalog'})).textView.total===2);
  const before=device.requests.length;
  const page=await read({kind:'catalog',limit:1});
  assert.equal(page.jobId,jobId);
  assert.equal(page.textView.kind,'catalog');
  assert.equal(page.textView.unit,'utf16');
  assert.equal(page.textView.source,'local_records');
  assert.equal(page.textView.state,'available');
  assert.equal(page.textView.total,2);
  assert.equal(page.textView.nextOffset,1);
  assert.equal(page.job,undefined);
  const printed=JSON.stringify(page);
  assert.ok(!printed.includes('PRIVATE-'));
  assert.ok(!printed.includes('different generated text'));
  const first=page.textView.items[0];
  assert.equal(first.nodeId,'1');
  assert.equal(first.storedUnits,firstText.length);
  assert.equal(first.sourceUnits,firstText.length);
  assert.equal(first.completeness,'complete');
  assert.equal((await read({kind:'catalog',offset:1,limit:1,revision:page.textView.revision})).textView.items[0].nodeId,'2');

  const head=await read({kind:'chunk',nodeId:'1',limit:2,revision:first.revision});
  assert.equal(head.textView.text,'A','does not return half of the following emoji');
  assert.equal(head.textView.nextOffset,1);
  const emoji=await read({nodeId:'1',limit:2,offset:1,expectedRevision:first.revision});
  assert.equal(emoji.textView.text,'😀');
  assert.equal(emoji.textView.nextOffset,3);
  const bad=errorCode(await raw('get_job',{jobId,textView:{kind:'chunk',nodeId:'1',offset:2,revision:first.revision}}),'JOB_TEXT_INVALID_OFFSET');
  assert.equal(bad.validOffset,1);
  errorCode(await raw('get_job',{jobId,textView:{kind:'chunk',nodeId:'1',offset:1}}),'JOB_TEXT_REVISION_REQUIRED');
  errorCode(await raw('get_job',{jobId,textView:{kind:'catalog'},reconcile:true}),'JOB_TEXT_READ_ONLY');
  const foreign=await raw('get_job',{jobId,textView:{kind:'chunk',nodeId:'1'}},'not-the-origin');
  assert.equal(foreign.isError,true);
  assert.ok(!foreign.content.some(x=>x.type==='text'&&x.text.includes('PRIVATE-GENERATED-TEXT')));
  assert.equal(device.requests.length,before,'local reads do not call history, queue, upload, or prompt');

  device.event(promptId,'executed',{node:'1',output:{text:firstText+'-EXTENDED'}});
  await until(async()=> (await read({kind:'catalog'})).textView.items[0]?.storedUnits===firstText.length+9);
  errorCode(await raw('get_job',{jobId,textView:{kind:'catalog',offset:1,revision:page.textView.revision}}),'JOB_TEXT_REVISION_MISMATCH');
  errorCode(await raw('get_job',{jobId,textView:{kind:'chunk',nodeId:'1',offset:1,revision:first.revision}}),'JOB_TEXT_REVISION_MISMATCH');
  assert.equal(device.wirePrompts.length,1,'only the explicitly requested run was sent');
});

test('the text view distinguishes a bounded history result, unknown historical completeness, and retired archive text', {timeout:16000}, async t=>{
  const {raw,call,device,dataDir,start}=await fixture(t);
  const {job,promptId}=await start();
  const jobId=job.id;
  const value='汉'.repeat(8191)+'😀TAIL-MUST-NOT-BE-SHOWN';
  device.finish(promptId,{outputs:{2:{images:[descriptor('private-archive-name.png')],text:value}}});
  const done=await call('wait_job',{jobId,timeoutSec:5});
  assert.equal(done.job.status,'completed');
  const read=(textView)=>call('get_job',{jobId,textView});
  const directory=await read({kind:'catalog'});
  const node=directory.textView.items[0];
  assert.equal(node.nodeId,'2');
  assert.equal(node.storedUnits,8191);
  assert.equal(node.completeness,'truncated');
  assert.equal(node.sourceUnits,value.length);
  assert.ok(!JSON.stringify(directory).includes('private-archive-name.png'));
  const tail=await read({kind:'chunk',nodeId:'2',offset:8189,limit:8,revision:node.revision});
  assert.equal(tail.textView.text,'汉汉');
  assert.equal(tail.textView.nextOffset,undefined);
  assert.equal(tail.textView.completeness,'truncated');

  // An older durable job had only a clipped text string, with no length or
  // provenance. That record cannot be upgraded to complete by reading it.
  const storePath=path.join(dataDir,'store.json');
  const fixtureStore=JSON.parse(await readFile(storePath,'utf8'));
  const legacyRow=fixtureStore.jobs[jobId];
  legacyRow.textOutputs=[{nodeId:'2',text:'pre-metadata snapshot',updatedAt:new Date().toISOString()}];
  delete legacyRow.textRetention;
  await writeFile(storePath,JSON.stringify(fixtureStore));
  const historical=(await read({kind:'catalog'})).textView.items[0];
  assert.equal(historical.completeness,'unknown_legacy');
  assert.equal(historical.sourceUnits,undefined);
  assert.equal((await read({kind:'chunk',nodeId:'2'})).textView.text,'pre-metadata snapshot');

  const pointer=process.env.AGY_COMFYUI_NO_POINTER;
  process.env.AGY_COMFYUI_NO_POINTER='1';
  try { new PluginStore(dataDir).pruneOldJobs(0); }
  finally { if(pointer===undefined)delete process.env.AGY_COMFYUI_NO_POINTER;else process.env.AGY_COMFYUI_NO_POINTER=pointer; }
  const archived=await read({kind:'catalog'});
  assert.equal(archived.textView.state,'archived');
  assert.equal(archived.textView.total,0);
  assert.equal(archived.textView.retentionStatus,'archived');
  const missing=errorCode(await raw('get_job',{jobId,textView:{kind:'chunk',nodeId:'2'}}),'JOB_TEXT_NODE_UNAVAILABLE');
  assert.equal(missing.reason,'evicted');
  assert.equal(device.wirePrompts.length,1);
});

test('bounded retention reports an evicted node and inconsistent terminal evidence invalidates the metadata cursor', {timeout:16000}, async t=>{
  const {raw,call,device,start}=await fixture(t);
  const {job,promptId}=await start();
  const jobId=job.id;
  const read=(textView)=>call('get_job',{jobId,textView});
  device.event(promptId,'execution_start',{});
  for (let n=1;n<=21;n++)device.event(promptId,'executed',{node:String(n),output:{text:'retained item '+n}});
  await until(async()=> (await read({kind:'catalog',limit:20})).textView.items.some(n=>n.nodeId==='21'));
  const live=await read({kind:'catalog',limit:20});
  assert.equal(live.textView.total,20);
  assert.equal(live.textView.retentionStatus,'known_evictions');
  assert.equal(live.textView.knownEvictedNodeCount,1);
  assert.equal(errorCode(await raw('get_job',{jobId,textView:{kind:'chunk',nodeId:'1'}}),'JOB_TEXT_NODE_UNAVAILABLE').reason,'evicted');
  const activeToken=live.textView.items.find(n=>n.nodeId==='21').revision;
  device.finish(promptId,{outputs:{21:{text:'terminal record contradicts retained 21'}}});
  assert.equal((await call('wait_job',{jobId,timeoutSec:5})).job.status,'completed');
  const recorded=(await read({kind:'catalog',limit:20})).textView.items.find(n=>n.nodeId==='21');
  assert.equal(recorded.conflictingSnapshot,true);
  assert.notEqual(recorded.revision,activeToken);
  const exact=await read({kind:'chunk',nodeId:'21',revision:recorded.revision});
  assert.equal(exact.textView.text,'retained item 21');
  assert.equal(exact.textView.conflictingSnapshot,true);
  assert.equal(device.wirePrompts.length,1);
});
