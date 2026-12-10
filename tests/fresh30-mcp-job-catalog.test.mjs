import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
const graph = JSON.parse(await readFile(join(source,'examples/01-local-smoke.api.json'),'utf8'));
const objectInfo = {
  EmptyImage: {input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage: {input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};
const metadata = {'antigravity.google/root_conversation_id':'r30-job-catalog-host'};
const unpack = r => r.structuredContent ?? JSON.parse(r.content[0].text);

async function setup(t) {
  const tmp = await mkdtemp(join(tmpdir(), 'agy-r30-job-catalog-'));
  const nativeDir=join(tmp,'native'), legacyDir=join(tmp,'legacy');
  const device = await mock({objectInfo});
  const client = new Client({name:'r30-job-catalog',version:'1'});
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
  const add=(id,time,status='completed',conversationId=metadata['antigravity.google/root_conversation_id'])=>{
    const createdAt=new Date(time).toISOString(),existing=store.getJob(id);
    assert.equal(store.saveJob(existing?{...existing,status,completedAt:status==='completed'?createdAt:undefined}:{
      id,promptId:'prompt-'+id,createdAt,completedAt:status==='completed'?createdAt:undefined,
      studioScope:contextId,conversationId,mode:'async',workflowName:'R30 job fixture',status,
      progress:{label:status},outputs:[],
    }),true);
  };
  return {ok,raw,client,device,add,storeFile:store.paths.storeFile};
}

async function bad(raw,args,code='JOB_CATALOG_CHANGED',meta) {
  const result = await raw('list_jobs',args,meta);
  assert.equal(result.isError,true);
  assert.equal(unpack(result).code,code);
  assert.equal(unpack(result).jobs,undefined);
}

test('stdio job cursors refuse skipped or repeated IDs after admissions and filtered status changes', {timeout:15000}, async t=>{
  const {ok,raw,client,device,add,storeFile}=await setup(t);
  const at=Date.now();
  add('first',at+2);
  add('second',at+1);
  add('third',at);
  const query={status:'completed',limit:1};
  const first=await ok('list_jobs',query);
  assert.deepEqual(first.jobs.map(j=>j.id),['first']);
  assert.equal(first.nextOffset,1);
  add('unrelated-running',at+3,'running');
  const plain=await ok('list_jobs',{...query,offset:1});
  assert.deepEqual(plain.jobs.map(j=>j.id),['second']);
  add('unrelated-running',at+3);
  const shifted=await ok('list_jobs',{...query,offset:1});
  assert.deepEqual(shifted.jobs.map(j=>j.id),['first'],'plain offset duplicates first after the status transition');
  assert.match(first.jobRevision,/^[0-9a-f]{64}$/);
  const next={...query,offset:first.nextOffset,expectedJobRevision:first.jobRevision};
  assert.equal(plain.jobRevision,first.jobRevision,'excluded jobs do not retire the cursor');
  await bad(raw,next);
  const current=await ok('list_jobs',query);
  const continued={...next,expectedJobRevision:current.jobRevision};
  const second=await ok('list_jobs',continued);
  assert.deepEqual(second.jobs.map(j=>j.id),['first']);
  assert.equal(second.jobRevision,current.jobRevision);
  await bad(raw,{...continued,currentConversationOnly:true});
  await bad(raw,{...continued,status:'failed'});
  await bad(raw,continued,'JOB_CATALOG_CHANGED',{'antigravity.google/root_conversation_id':'different-chat'});
  const advertised=(await client.listTools()).tools.find(tool=>tool.name==='comfyui_list_jobs');
  assert.ok(advertised.inputSchema.properties.expectedJobRevision);
  assert.equal(advertised.inputSchema.properties.sessionKey,undefined);
  const saved=await readFile(storeFile);
  const invalid='{"version":1,"jobs":null}';
  await writeFile(storeFile,invalid);
  await bad(raw,continued,'JOB_CATALOG_REVISION_UNAVAILABLE');
  assert.equal(await readFile(storeFile,'utf8'),invalid,'a read does not rewrite an unreadable external index');
  await writeFile(storeFile,saved);
  assert.deepEqual((await ok('list_jobs',continued)).jobs.map(j=>j.id),['first']);

  assert.equal(device.requests.length,0,'list_jobs is local readback, not another submission or device probe');
});

test('stdio job cursors span linked archive rows without conflating compatibility scope or output changes', {timeout:15000}, async t=>{
  const {ok,raw,device,add}=await setup(t);
  const {sessionKey}=await ok('open_session');
  await ok('connect',{sessionKey,url:device.base});
  const {workflow}=await ok('import_workflow',{sessionKey,name:'r30 archive',graph});
  const submit=async()=>{const {job}=await ok('run_workflow',{sessionKey,workflowId:workflow.id});return job;};
  const finish=async(job,filename)=>{
    device.finish(job.promptId,{outputs:{2:{images:[descriptor(filename)]}}});
    return until(async()=>{const {job:read}=await ok('get_job',{sessionKey,jobId:job.id});return read.status==='succeeded'&&read.outputs[0];});
  };
  const archived=await submit();
  const output=await finish(archived,'restored.png');
  add('native-newer',Date.now()+10_000);
  await ok('restore_legacy',{sessionKey,confirm:true});
  const query={status:'completed',limit:1};
  const first=await ok('list_jobs',query);
  assert.equal(first.total,2);
  assert.equal(first.jobs[0].id,'native-newer');
  assert.match(first.jobRevision,/^[0-9a-f]{64}$/);
  const next={...query,offset:first.nextOffset,expectedJobRevision:first.jobRevision};
  const second=await ok('list_jobs',next);
  assert.equal(second.jobRevision,first.jobRevision);
  assert.deepEqual(second.jobs.map(j=>[j.id,j.status,j.guarded]),[[archived.id,'completed',true]]);
  assert.equal(second.nextOffset,undefined);
  await bad(raw,{...next,sessionKey,status:'succeeded'},'JOB_CATALOG_REVISION_UNAVAILABLE');
  assert.deepEqual((await ok('list_jobs',{sessionKey,status:'succeeded'})).jobs.map(j=>j.id),[archived.id],
    'the original direct wire keeps its status vocabulary');
  await ok('forget_asset',{sessionKey,jobId:archived.id,outputId:output.id,confirm:true});
  const afterHide=await ok('list_jobs',next);
  assert.equal(afterHide.jobRevision,first.jobRevision,'hiding an output does not remove its parent job');
  assert.deepEqual(afterHide.jobs[0].outputs,[]);
  await finish(await submit(),'restored-second.png');
  await bad(raw,next);
  const restarted=await ok('list_jobs',query);
  assert.equal(restarted.total,3);
  assert.notEqual(restarted.jobRevision,first.jobRevision);
  await ok('ui_settings_action',{action:'unlink_legacy',confirm:true});
  await bad(raw,{...next,expectedJobRevision:restarted.jobRevision});
  assert.equal(device.wirePrompts.length,2,'catalog reads do not dispatch');
});
