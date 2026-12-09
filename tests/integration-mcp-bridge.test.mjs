import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock } from './scoped/engine/mock.mjs';
const root = path.resolve(process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../', import.meta.url)));
const graph = JSON.parse(await readFile(path.join(root,'examples','01-local-smoke.api.json'),'utf8'));
const info = {
  RemotePartner: {input:{required:{}},output:['IMAGE'],api_node:true,python_module:'comfy_api_nodes'},
  EmptyImage: { input: { required: { width:['INT',{min:1,max:8192}], height:['INT',{min:1,max:8192}], color:['INT',{min:0,max:16777215}], batch_size:['INT',{min:1,max:64}] } }, output:['IMAGE'],python_module:'nodes' },
  SaveImage: { input:{ required:{ images:['IMAGE'], filename_prefix:['STRING'] } }, output:[],output_node:true,python_module:'nodes' },
};
// Exercise the published stdio entry, including the combined manifest. No direct method
// calls to either runtime, no desktop/GPU, and no credential read or persistent installation.
test('one Studio and one catalog: context-bound native submission, direct historic restore, no-copy lists and original-ID actions', { timeout:30000 },async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(),'agy-unified-mcp-'));
  const m = await mock({objectInfo:info});
  const env={...process.env, AGY_COMFYUI_PREFLIGHT:'1', AGY_COMFY_HOME:path.join(temp,'private'),AGY_COMFYUI_DATA_DIR:path.join(temp,'shared'), AGY_COMFYUI_NO_POINTER:'1'};
  const {mcpServers} = JSON.parse(await readFile(path.join(root,'mcp_config.json'),'utf8'));
  assert.deepEqual(Object.keys(mcpServers),['comfyui']);
  const exe=mcpServers.comfyui.args.map(x=>x.replace('${PLUGIN_ROOT}',root));
  const tr = new StdioClientTransport({command:process.execPath,args:exe,env,stderr:'pipe'});
  const client=new Client({name:'integrated-test',version:'1'});
  t.after(async()=>{ await client.close(); await m.stop(); await rm(temp,{recursive:true, force:true}); });
  await client.connect(tr);
  const raw=(k,a={})=>client.callTool({name:'comfyui_'+k,arguments:a});
  const ok=async(k,a)=>{ const r=await raw(k,a); assert.ok(!r.isError, k+' '+r.content[0]?.text);
    return r.structuredContent||JSON.parse(r.content[0].text); };
  const deny=async(k,a)=>assert.equal((await raw(k,a)).isError,true,k);
  const manifest=(await client.listTools()).tools, names=manifest.map(t=>t.name);
  const getJobSchema=manifest.find(t=>t.name==='comfyui_get_job').inputSchema;
  assert.deepEqual(getJobSchema.required,['jobId']);assert.equal(getJobSchema.properties.sessionKey,undefined);
  for(const n of ['comfyui_find_submission','comfyui_bind_chat','comfyui_get_preview','comfyui_watch_job'])assert.equal(manifest.find(t=>t.name===n).inputSchema.properties.sessionKey,undefined);

  assert.equal(names.length,new Set(names).size);
  for(const n of ['control','run_workflow','open_panel','restore_legacy','get_preview','get_media','bind_chat','find_submission'])assert.ok(names.includes('comfyui_'+n),n);
  assert.ok(!names.some(n=>n.startsWith('comfyui_session_')));for(const hidden of ['open_session','studio','side_panel','copy_workflow'])assert.ok(!names.includes('comfyui_'+hidden));
  const uris=(await client.listResources()).resources.map(r=>r.uri);assert.deepEqual(uris.sort(),['ui://agy-comfyui/inline-card.html','ui://agy-comfyui/studio.html']);
  for(const u of uris){ const r=await client.readResource({uri:u}); assert.match(r.contents[0].mimeType,/mcp-app/);assert.match(r.contents[0].text,/ComfyUI/); }
  assert.equal(m.requests.length,0);
  await ok('connect',{url:m.base,autoDetect:false});
  const plain=await ok('import_workflow',{name:'native workflow',workflowJson:graph,category:'分类',tags:['merge'],autoValidate:false});
  const n=plain.workflow.id;
  const cloud={ '1':{class_type:'RemotePartner',inputs:{}},'2':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'local'}} };
  const rejectedValidation=await ok('validate_workflow',{workflowJson:cloud});
  assert.equal(rejectedValidation.valid,false);
  await deny('run_workflow',{workflowJson:cloud,idempotencyKey:'forbidden',mode:'async'});
  assert.equal((await ok('find_submission',{idempotencyKey:'forbidden'})).found,false,'no execution reservation on invalid local-node policy');
  assert.equal(m.posts.length,0);

  // Create fixtures using the previous wire contract. This old direct call is not advertised.
  const a=(await ok('open_session',{})).sessionKey,b=(await ok('open_session',{})).sessionKey;
  const prior=await ok('import_workflow',{sessionKey:a,name:'prior workflow with a unique label',graph,tags:['legacy']});
  const fid=prior.workflow.id;
  await ok('import_workflow',{sessionKey:b,name:'not granted',graph});
  await ok('connect',{sessionKey:a,url:m.base});
  assert.deepEqual((await ok('list_workflows')).workflows.map(w=>w.id),[n]);
  await deny('restore_legacy',{sessionKey:a,confirm:false});
  await deny('restore_legacy',{sessionKey:'f'.repeat(32),confirm:true});
  await deny('run_workflow',{workflowId:fid,mode:'async'});
  assert.equal(m.posts.length,0);
  const linked=await ok('ui_settings_action',{action:'link_legacy',sessionKey:a,confirm:true});assert.equal(linked.linkedLegacy,true);
  assert.deepEqual((await ok('list_workflows')).workflows.map(w=>w.id).sort(),[n,fid].sort());
  const state=await ok('ui_state',{});assert.equal(state.linkedLegacy,true);assert.equal(state.workflows.length,2);assert.ok(!JSON.stringify(state).includes(a));
  const record=await ok('get_workflow',{workflowId:fid,includePromptGraph:true});assert.equal(record.id,fid);assert.deepEqual(record.apiPrompt['1'].inputs,graph['1'].inputs);
  const j=(await ok('run_workflow',{workflowId:fid,mode:'async',idempotencyKey:'older'})).job;
  assert.equal((await ok('find_submission',{idempotencyKey:'older'})).job.id,j.id);
  m.finish(m.posts[0].id,{outputs:{}});
  assert.equal((await ok('wait_job',{jobId:j.id,timeoutSec:5})).job.status,'completed');
  const r=await ok('run_workflow',{workflowId:n,mode:'async',idempotencyKey:'single'});
  const replay=await ok('run_workflow',{workflowId:n,mode:'async',idempotencyKey:'single'});
  assert.equal(replay.replayed,true);assert.equal(replay.job.id,r.job.id);
  assert.equal((await ok('find_submission',{idempotencyKey:'single'})).job.id,r.job.id);
  assert.equal(m.posts.length,2,'exactly one new prompt per historic and native intention');
  m.finish(m.posts[1].id,{outputs:{}});
  assert.equal((await ok('wait_job',{jobId:r.job.id,timeoutSec:5})).job.status,'completed');
  assert.deepEqual((await ok('list_jobs')).jobs.map(row=>row.id).sort(),[r.job.id,j.id].sort());
  for(const k of ['control','ui_job_action']) for(const action of ['interrupt_current','clear_pending_queue'])await deny(k,{action});
  await ok('ui_settings_action',{action:'unlink_legacy',confirm:true});
  assert.deepEqual((await ok('list_workflows')).workflows.map(w=>w.id),[n]);await deny('get_job',{jobId:j.id});
  await deny('run_workflow',{sessionKey:'bad',workflowId:n});
  // Match the declared native host launch, including when it omits conversation
  // metadata. A missing stable owner must never produce unfindable repeated prompts.
  const hosted=async()=>{const c=new Client({name:'host-acceptance',version:'1'});
    await c.connect(new StdioClientTransport({command:process.execPath,args:exe,
      env:{...env,AGY_COMFYUI_NATIVE_HOST:'1'},stderr:'pipe'}));return c;};
  const h=await hosted(),h2=await hosted();
  try{
    const post=(c,k,args,meta)=>c.callTool({name:'comfyui_'+k,arguments:args,...(meta?{_meta:meta}:{})});
    const q={workflowId:n,mode:'async',idempotencyKey:'host-same-key'},before=m.posts.length;
    for(const [tool,args] of [['run_workflow',q],['run_workflow',q],['ui_workflow_action',{action:'run',workflowId:n,idempotencyKey:'host-same-key'}]]){
      assert.equal((await post(h,tool,args)).isError,true);
    }
    assert.equal(m.posts.length,before);
    const meta={'antigravity.google/root_conversation_id':'verified-host-conversation-01'};
    // Both declared host processes get the same persisted ownership coordinate.
    const native1=await post(h,'run_workflow',q,meta);assert.ok(!native1.isError,native1.content[0].text);
    const native2=await post(h2,'run_workflow',q,meta);assert.ok(!native2.isError,native2.content[0].text);
    const dec=r=>r.structuredContent||JSON.parse(r.content[0].text);
    assert.equal(dec(native2).job.id,dec(native1).job.id);assert.equal(m.posts.length,before+1);
    const missing=await post(h2,'get_job',{jobId:dec(native1).job.id},{'antigravity.google/root_conversation_id':'other-host-conversation'});
    assert.equal(missing.isError,true);
  }finally{await Promise.all([h.close(),h2.close()]);}
  const other = new Client({name:'other-peer',version:'1'});
  const tr2=new StdioClientTransport({command:process.execPath,args:exe,env,stderr:'pipe'});
  await other.connect(tr2);
  try{
    const foreign=await other.callTool({name:'comfyui_get_job',arguments:{jobId:r.job.id}});
    assert.equal(foreign.isError,true,'other plain stdio peer cannot read current context native job');
    const receipt=await other.callTool({name:'comfyui_create_receipt',arguments:{jobId:r.job.id}});
    assert.equal(receipt.isError,true);
  }finally{await other.close();}
});
