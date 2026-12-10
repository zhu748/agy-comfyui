import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StudioContexts } from '../src/merged/context.ts';
import { PluginStore } from '../src/store/store.ts';
import { mock, descriptor, until } from './scoped/engine/mock.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const bundle = process.env.AGY_BUNDLE_DIR || source;
const graph = JSON.parse(await readFile(join(source,'examples/01-local-smoke.api.json'), 'utf8'));
const objectInfo = {
  EmptyImage: {input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage: {input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};
const metadata = {'antigravity.google/root_conversation_id':'r29-output-catalog-host'};
const unpack = r => r.structuredContent ?? JSON.parse(r.content[0].text);

async function setup(t) {
  const tmp = await mkdtemp(join(tmpdir(), 'agy-r29-output-catalog-'));
  const nativeDir=join(tmp,'native'), legacyDir=join(tmp,'legacy');
  const device = await mock({objectInfo});
  const client = new Client({name:'r29-output-catalog',version:'1'});
  t.after(async () => {
    await client.close();
    await device.stop();
    await rm(tmp,{recursive:true,force:true});
  });
  await client.connect(new StdioClientTransport({command:process.execPath,args:[join(bundle,'dist/mcp-server.mjs')],
    stderr:'pipe',env:{...process.env,AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',
      AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_DATA_DIR:nativeDir,AGY_COMFY_HOME:legacyDir}}));
  const raw=(name,args={}, _meta=metadata)=>client.callTool({name:'comfyui_'+name,arguments:args,_meta},undefined,{timeout:9000});
  const ok=async (...args)=>{const r=await raw(...args);assert.ok(!r.isError,r.content[0].text);return unpack(r);};
  const store = new PluginStore(nativeDir);
  const { contextId } = await new StudioContexts(legacyDir,{nativeHost:true}).resolve({_meta:metadata});
  const jobId='job_r29_native_archive';
  const at=new Date().toISOString();
  const add=(id,createdAt=at,kind='image')=>{
    const row={id,kind,createdAt,filename:id+(kind==='image'?'.png':'.wav'),subfolder:'',type:'output',
      mimeType:kind==='image'?'image/png':'audio/wav',jobId,promptId:'p29',studioScope:contextId,workflowName:'R29 fixture'};
    const job=store.getJob(jobId);
    store.saveJob(job?{...job,outputs:[...job.outputs,row]}:{
      id:jobId,promptId:'p29',createdAt,completedAt:createdAt,studioScope:contextId,mode:'async',
      workflowName:'R29 fixture',status:'completed',progress:{label:'completed'},outputs:[row],
    });
    store.saveAsset(row);
  };
  return {ok,raw,client,device,add,jobId};
}

const mismatch = async (raw,args,meta) => {
  const result = await raw('get_outputs',args,meta);
  assert.equal(result.isError,true);
  assert.equal(unpack(result).code,'OUTPUT_CATALOG_CHANGED');
  assert.equal(unpack(result).outputs,undefined);
  assert.equal(result.content.some(b=>b.type==='image'),false);
};

test('native archive cursors pin filter, view and membership; hide or insertion cannot silently skip an output', {timeout:15000}, async t=>{
  const {ok,raw,client,device,add,jobId}=await setup(t);
  add('first');add('second');add('third');
  const query={kind:'image',limit:1,includeImageBlocks:false};
  const first=await ok('get_outputs',query);
  assert.deepEqual(first.outputs.map(o=>o.id),['first']);
  assert.match(first.outputRevision,/^[0-9a-f]{64}$/);
  assert.equal(first.nextOffset,1);
  const continueWith={...query,offset:first.nextOffset,expectedOutputRevision:first.outputRevision};
  add('excluded-audio',undefined,'audio');
  const second=await ok('get_outputs',continueWith);
  assert.deepEqual(second.outputs.map(o=>o.id),['second']);
  assert.equal(second.outputRevision,first.outputRevision);
  await mismatch(raw,{...continueWith,search:'fixture'});
  await mismatch(raw,continueWith,{'antigravity.google/root_conversation_id':'another-view'});
  assert.equal((await ok('forget_asset',{jobId,outputId:'first',confirm:true})).forgotten,true);
  assert.deepEqual((await ok('get_outputs',{...query,offset:1})).outputs.map(o=>o.id),['third'],
    'plain offset now skips second; a pinned read must instead refuse the mixed page');
  await mismatch(raw,continueWith);
  const restart=await ok('get_outputs',query);
  add('inserted-newer',new Date(Date.now()+10_000).toISOString());
  await mismatch(raw,{...continueWith,expectedOutputRevision:restart.outputRevision});
  const advertised=(await client.listTools()).tools.find(tool=>tool.name==='comfyui_get_outputs');
  assert.ok(advertised.inputSchema.properties.expectedOutputRevision);
  assert.equal(device.requests.length,0,'metadata cursor does not contact ComfyUI');
});

test('combined output cursors continue across native and restored records and refuse a hidden restored row', {timeout:15000}, async t=>{
  const {ok,raw,device,add}=await setup(t);
  const {sessionKey}=await ok('open_session');
  await ok('connect',{sessionKey,url:device.base});
  const {workflow}=await ok('import_workflow',{sessionKey,name:'r29 restored archive',graph});
  const {job}=await ok('run_workflow',{sessionKey,workflowId:workflow.id});
  device.finish(job.promptId,{outputs:{2:{images:[descriptor('restored.png')]}}});
  const ready=await until(async()=>{const {job:read}=await ok('get_job',{sessionKey,jobId:job.id});return read.outputs[0];});
  add('native-first',new Date(Date.now()+10_000).toISOString());
  await ok('restore_legacy',{sessionKey,confirm:true});
  const query={limit:1,includeImageBlocks:false};
  const first=await ok('get_outputs',query);
  assert.match(first.outputRevision,/^[0-9a-f]{64}$/);
  assert.equal(first.total,2);
  assert.equal(first.outputs[0].id,'native-first');
  const next={...query,offset:first.nextOffset,expectedOutputRevision:first.outputRevision};
  const second=await ok('get_outputs',next);
  assert.equal(second.outputRevision,first.outputRevision);
  assert.deepEqual(second.outputs.map(row=>[row.jobId,row.outputId]),[[job.id,ready.id]]);
  assert.equal(second.nextOffset,undefined);
  const direct=await raw('get_outputs',{sessionKey,jobId:job.id,expectedOutputRevision:first.outputRevision});
  assert.equal(direct.isError,true);
  assert.equal(unpack(direct).code,'OUTPUT_CATALOG_REVISION_UNAVAILABLE');
  await ok('forget_asset',{sessionKey,jobId:job.id,outputId:ready.id,confirm:true});
  await mismatch(raw,next);
  const restarted=await ok('get_outputs',query);
  assert.equal(restarted.total,1);
  assert.notEqual(restarted.outputRevision,first.outputRevision);
  assert.equal(device.wirePrompts.length,1,'listing and forgetting must not dispatch');
});
