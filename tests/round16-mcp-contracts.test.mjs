import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock,descriptor,PNG} from './scoped/engine/mock.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const bundle=path.join(process.env.AGY_BUNDLE_DIR??root,'dist/mcp-server.mjs');
const graph=JSON.parse(await readFile(path.join(root,'examples/01-local-smoke.api.json'),'utf8'));
const objectInfo={
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],color:['INT'],batch_size:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};
const value=(reply)=>reply.structuredContent??JSON.parse(reply.content[0].text);
const sha=(text)=>createHash('sha256').update(text).digest('hex');
async function fixture(t,{source=false,mockDevice=false}={}){
  const temp=await mkdtemp(path.join(os.tmpdir(),'agy-r16-mcp-'));
  const m=mockDevice?await mock({objectInfo}):undefined;
  const client=new Client({name:'mcp-contract-regression',version:'1'});
  const env={...process.env,AGY_COMFYUI_NATIVE_HOST:'',AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',
    AGY_COMFY_HOME:path.join(temp,'old'),AGY_COMFYUI_DATA_DIR:path.join(temp,'new')};
  delete env.AGY_COMFYUI_UI_DIR;
  const args=source?['--import','tsx',path.join(root,'src/mcp/server.ts')]:[bundle];
  t.after(async()=>{await client.close().catch(()=>{});await m?.stop();await rm(temp,{recursive:true,force:true});});
  await client.connect(new StdioClientTransport({command:process.execPath,args,cwd:root,env,stderr:'pipe'}));
  const raw=(name,args={})=>client.callTool({name:'comfyui_'+name,arguments:args});
  const call=async(name,args)=>{const r=await raw(name,args);assert.ok(!r.isError,name+': '+r.content[0]?.text);return value(r);};
  const reject=async(name,args,code)=>{const r=await raw(name,args);assert.equal(r.isError,true,name);assert.equal(value(r).code,code);return value(r);};
  return {client,m,raw,call,reject};
}

test('tsx source MCP mode serves both compiled App artifacts, not the missing-build placeholder', {timeout:15000},async t=>{
  const {client}=await fixture(t,{source:true});
  const {resources}=await client.listResources();
  const {tools}=await client.listTools();
  assert.equal(tools.find(t=>t.name==='comfyui_open_panel')._meta.ui.resourceUri,'ui://agy-comfyui/studio.html');
  assert.equal(tools.find(t=>t.name==='comfyui_watch_job')._meta.ui.resourceUri,'ui://agy-comfyui/inline-card.html');
  for(const filename of ['studio.html','inline-card.html']){
    const resource=resources.find(x=>x.uri==='ui://agy-comfyui/'+filename);
    assert.ok(resource,filename);
    const {contents:[render]}=await client.readResource({uri:resource.uri});
    assert.match(render.mimeType,/mcp-app/);
    assert.deepEqual(render._meta.ui.csp,{connectDomains:[],resourceDomains:[]});
    assert.doesNotMatch(render.text,/UI bundle not built yet/);
    assert.equal(sha(render.text),sha(await readFile(path.join(root,'dist/ui',filename))),filename);
  }
});

test('linked legacy reads show real static topology and distinguish supported evidence without changing the device', {timeout:20000},async t=>{
  const {m,call,reject}=await fixture(t,{mockDevice:true});
  const {sessionKey}=await call('open_session');
  const {workflow}=await call('import_workflow',{sessionKey,name:'saved topology',graph});
  await call('connect',{sessionKey,url:m.base});
  await call('restore_legacy',{sessionKey,confirm:true});
  const {job}=await call('run_workflow',{workflowId:workflow.id,mode:'async',idempotencyKey:'unchanged-job'});
  const counts=()=>[m.requests.length,m.posts.length];
  const before=counts();
  // Concurrent reads may share the coordinator but must not invent a device check
  // or conflate an unsupported projection with an empty result.
  const [page,filtered,basic,watch]=await Promise.all([
    call('get_workflow',{workflowId:workflow.id,includeTopology:true,topologyLimit:1,liveChoices:false}),
    call('get_workflow',{workflowId:workflow.id,topologyClassFilter:'save'}),
    call('get_workflow',{workflowId:workflow.id,includePromptGraph:true}),
    call('watch_job',{jobId:job.id,waitMs:0,includePreview:true}),
  ]);
  assert.equal(page.topologySource,'saved_api_graph');
  assert.equal(page.topologyTotal,2);assert.equal(page.topology[0].classType,'EmptyImage');
  assert.equal(page.topologyNextOffset,1);assert.equal(page.apiPrompt,undefined);
  const next=await call('get_workflow',{workflowId:workflow.id,topologyOffset:page.topologyNextOffset,topologyLimit:1});
  assert.equal(next.topology[0].inputs.images.fromNodeId,page.topology[0].id);
  assert.equal(next.topologyTruncated,false);
  assert.equal(filtered.topologyTotal,1);assert.equal(filtered.topology[0].classType,'SaveImage');
  assert.deepEqual(basic.apiPrompt,graph);
  assert.equal(watch.job.id,job.id);assert.equal(watch.previewUnavailable,true);
  assert.equal(watch.previewTool,'comfyui_get_preview');assert.equal(watch.sessionKey,undefined);
  const [directWatch,reconcile,directReconcile]=await Promise.all([
    call('watch_job',{sessionKey,jobId:job.id,timeoutMs:0,includePreview:true}),
    reject('get_job',{jobId:job.id,reconcile:true},'JOB_RECONCILE_UNSUPPORTED'),
    reject('get_job',{sessionKey,jobId:job.id,reconcile:true},'JOB_RECONCILE_UNSUPPORTED'),
  ]);
  assert.equal(directWatch.job.id,job.id);assert.equal(directWatch.previewUnavailable,true);
  assert.equal(reconcile.reconciled,false);assert.equal(directReconcile.reconciled,false);
  await reject('get_workflow',{workflowId:workflow.id,includeOutputNodes:true},'WORKFLOW_OPTION_UNSUPPORTED');
  await reject('get_workflow',{workflowId:workflow.id,liveChoices:true},'WORKFLOW_OPTION_UNSUPPORTED');
  await reject('get_workflow',{workflowId:workflow.id,includeGraph:false,includePromptGraph:true},'WORKFLOW_OPTION_CONFLICT');
  assert.equal((await call('get_job',{jobId:job.id,reconcile:false})).job.id,job.id);
  assert.equal((await call('get_job',{sessionKey,jobId:job.id,reconcile:false})).job.id,job.id);
  assert.deepEqual(counts(),before);
  await call('ui_settings_action',{action:'unlink_legacy',confirm:true});
  assert.equal((await call('list_workflows')).workflows.some(w=>w.id===workflow.id),false);
});

test('output catalog exposes unambiguous addresses across native and restored jobs; the address reads the right bytes', {timeout:25000},async t=>{
  const {m,call,raw}=await fixture(t,{mockDevice:true});
  await call('connect',{url:m.base,autoDetect:false});
  const {sessionKey}=await call('open_session');
  await call('connect',{sessionKey,url:m.base});
  const inputs=await Promise.all([
    call('import_workflow',{name:'new saved topology',workflowJson:graph,autoValidate:false}),
    call('import_workflow',{sessionKey,name:'old saved topology',graph}),
  ]);
  const natives=await call('run_workflow',{workflowId:inputs[0].workflow.id,mode:'async',idempotencyKey:'native-read-address'});
  m.finish(m.posts[0].id,{outputs:{2:{images:[descriptor('same-name.png')]}}});
  await call('wait_job',{jobId:natives.job.id,timeoutSec:3});
  const old=await call('run_workflow',{sessionKey,workflowId:inputs[1].workflow.id,mode:'async',idempotencyKey:'legacy-read-address'});
  m.finish(m.posts[1].id,{outputs:{2:{images:[descriptor('same-name.png')]}}});
  await call('wait_job',{sessionKey,jobId:old.job.id,timeoutMs:3000});
  await call('restore_legacy',{sessionKey,confirm:true});
  const listing=await raw('get_outputs',{kind:'image',search:'same-name',limit:1,includeImageBlocks:false});
  assert.equal(listing.isError,undefined);
  assert.equal(listing.content.filter(block=>block.type==='image').length,0);
  const first=value(listing), second=await call('get_outputs',{kind:'image',search:'same-name',limit:1,
    offset:first.nextOffset,includeImageBlocks:false});
  assert.equal(first.total,2);assert.equal(second.total,2);
  assert.deepEqual(new Set([first.outputs[0].jobId,second.outputs[0].jobId]),new Set([natives.job.id,old.job.id]));
  for(const page of [first,second]){
    const row=page.outputs[0];
    assert.equal(row.filename,'same-name.png');assert.equal(row.outputId,row.id);
    const ref={jobId:row.jobId,outputId:row.outputId};
    if(row.jobId===old.job.id){
      const partial=await raw('get_media',{...ref,limit:12});
      assert.equal(partial.isError,true);
      assert.equal(value(partial).code,'MEDIA_CONTINUATION_UNVERIFIED');
      assert.equal(value(partial).data,undefined);
      const full=await call('get_media',ref);
      assert.deepEqual(Buffer.from(full.data,'base64'),PNG);
    } else {
      const media=await call('get_media',{...ref,limit:12});
      assert.deepEqual(Buffer.from(media.data,'base64'),PNG.subarray(0,12));
    }
  }
  assert.equal(m.posts.length,2);
});
