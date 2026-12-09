import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock,descriptor,preview,until} from './scoped/engine/mock.mjs';
const src=fileURLToPath(new URL('..',import.meta.url));
const root=process.env.AGY_BUNDLE_DIR||src;
const graph=JSON.parse(await readFile(path.join(src,'examples','01-local-smoke.api.json'),'utf8'));
const catalog={EmptyImage:{input:{required:{width:['INT',{min:1,max:8192}],height:['INT',{min:1,max:8192}],color:['INT',{min:0,max:16777215}],batch_size:['INT',{min:1,max:64}]}},output:['IMAGE'],python_module:'nodes'},SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'}};
async function fixture(t) {
 const dir=await mkdtemp(path.join(os.tmpdir(),'agy-facade-parity-')),m=await mock({objectInfo:catalog});
 const client=new Client({name:'canonical-parity',version:'1'});
 const tr=new StdioClientTransport({command:process.execPath,args:[path.join(root,'dist/mcp-server.mjs')],env:{...process.env,AGY_COMFYUI_NATIVE_HOST:'',AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFY_HOME:path.join(dir,'old'),AGY_COMFYUI_DATA_DIR:path.join(dir,'new')},stderr:'pipe'});
 t.after(async()=>{await client.close().catch(()=>{});await m.stop();await rm(dir,{recursive:true,force:true});});
 await client.connect(tr);const raw=(n,a={})=>client.callTool({name:'comfyui_'+n,arguments:a});
 const call=async(n,a={})=>{const r=await raw(n,a);assert.ok(!r.isError,n+' '+r.content[0]?.text);return r.structuredContent??JSON.parse(r.content[0].text);};
 await call('connect',{url:m.base,autoDetect:false});
 return {m,client,call,raw};
}
test('public schemas and actions: model/node paging, effective validation, authored references readable from the same native workflow',async t=>{
 const {m,client,call,raw}=await fixture(t);const tools=(await client.listTools()).tools;const schema=n=>tools.find(x=>x.name==='comfyui_'+n).inputSchema.properties;
 for(const n of ['list_models','list_nodes','list_jobs','get_outputs'])assert.ok(schema(n).offset,n);
 assert.ok(schema('import_workflow').references);assert.ok(schema('validate_workflow').params);
 const f=await call('import_workflow',{name:'official-native',workflowJson:graph,notes:'经验保持原文',references:{'镜头 用法.md':'焦段说明'},autoValidate:false});const id=f.workflow.id;
 assert.equal((await call('workflow_skill',{action:'read',workflowId:id,relPath:'references/镜头 用法.md'})).content,'焦段说明');
 assert.equal((await call('workflow_skill',{action:'read',workflowId:id,relPath:'references/notes.md'})).content,'经验保持原文');
 const count=(await call('list_workflows')).total;
 assert.ok((await raw('import_workflow',{name:'not-installed',workflowJson:graph,references:{'notes.md':'should-not-collide'}})).isError);
 assert.equal((await call('list_workflows')).total,count);
 const bad=await call('validate_workflow',{workflowId:id,params:{'1.width':-2}});assert.equal(bad.valid,false);
 assert.equal((await call('validate_workflow',{workflowId:id,params:{'1.width':128}})).valid,true);
 const mpage=await call('list_models',{type:'checkpoints',offset:1,limit:1});assert.deepEqual(mpage.models,[]);assert.equal(mpage.total,1);
 const p1=await call('list_nodes',{offset:0,limit:1}),p2=await call('list_nodes',{offset:1,limit:1});assert.equal(p2.total,2);assert.notEqual(p1.nodes[0].classType,p2.nodes[0].classType);
 assert.equal(m.posts.length,0);
});
test('canonical retry and Studio retry share one reservation and lookup, different payload with the same key never enqueues',async t=>{
 const {m,call,raw}=await fixture(t);
 const f=await call('import_workflow',{name:'native',workflowJson:graph,autoValidate:false});
 const j=(await call('run_workflow',{workflowId:f.workflow.id,mode:'async'})).job;
 m.finish(m.posts[0].id,{outputs:{}});await call('wait_job',{jobId:j.id,timeoutSec:5});
 const key='one-operator-retry',first=await call('retry_job',{jobId:j.id,idempotencyKey:key});
 const r=await call('ui_job_action',{action:'retry',jobId:j.id,idempotencyKey:key});assert.equal(r.replayed,true);assert.equal(r.job.id,first.job.id);
 assert.equal((await call('find_submission',{idempotencyKey:key})).job.id,first.job.id);
 assert.equal(m.posts.length,2);
 const different=await raw('run_workflow',{workflowId:f.workflow.id,mode:'async',idempotencyKey:key});assert.ok(different.isError);assert.equal(m.posts.length,2);
 const page=await call('list_jobs',{offset:1,limit:1});assert.equal(page.total,2);assert.equal(page.jobs[0].id,j.id);
});
test('restored workflow output #12 is searchable and pageable after filters; hiding it removes only its index',async t=>{
 const {m,call}=await fixture(t);const {sessionKey}=await call('open_session');
 await call('connect',{sessionKey,url:m.base});
 const f=await call('import_workflow',{sessionKey,name:'historic camera',graph});
 await call('restore_legacy',{sessionKey,confirm:true});
 const r=await call('run_workflow',{workflowId:f.workflow.id,idempotencyKey:'old-key',mode:'async'});
 m.finish(m.posts[0].id,{outputs:{2:{images:Array.from({length:15},(_,i)=>descriptor('daily-'+String(i+1).padStart(2,'0')+'.png'))}}});
 await call('wait_job',{jobId:r.job.id,timeoutSec:5});
 const query={search:'daily-12',kind:'image',includeImageBlocks:false};
 const hits=await call('get_outputs',query);assert.equal(hits.total,1);assert.equal(hits.assets[0].filename,'daily-12.png');
 const u=await call('ui_state',{assetSearch:'daily-12',assetLimit:5,assetKind:'image'});assert.equal(u.assetTotal,1);assert.equal(u.assets[0].id,hits.assets[0].id);
 const a=await call('get_outputs',{jobId:r.job.id,offset:10,limit:3,includeImage:false});assert.equal(a.assets.length,3);assert.equal(a.total,15);
 const all=await call('get_outputs',{jobId:r.job.id,limit:20,includeImage:false});assert.deepEqual(a.assets.map(x=>x.id),all.assets.slice(10,13).map(x=>x.id));
 const row=hits.assets[0];await call('forget_asset',{jobId:row.jobId,outputId:row.outputId,confirm:true});
 assert.equal((await call('get_outputs',query)).total,0);assert.equal((await call('get_outputs',{jobId:r.job.id,includeImageBlocks:false})).total,14);
});
test('raw and saved overrides have the same effect; an actual timed-out wait and a stale revision preserve the sole submitted job',async t=>{
 const {m,call,raw}=await fixture(t);
 const custom={width:256},bad={widht:256};
 const f=await call('import_workflow',{name:'for overrides',workflowJson:graph,autoValidate:false});
 for(const source of [{workflowJson:graph},{workflowId:f.workflow.id}]){
   const invalid=await call('validate_workflow',{...source,params:bad});assert.equal(invalid.valid,false);
   assert.equal((await raw('run_workflow',{...source,params:bad,mode:'async'})).isError,true);
 }
 assert.equal(m.posts.length,0);
 const j=(await call('run_workflow',{workflowJson:graph,params:custom,idempotencyKey:'raw-width',mode:'async'})).job;
 assert.equal(m.posts[0].prompt['1'].inputs.width,256);
 const wait=await call('wait_job',{jobId:j.id,timeoutSec:.06}); assert.equal(wait.timedOut,true);assert.equal(wait.job.id,j.id);
 const view=await call('watch_job',{jobId:j.id,waitMs:0});assert.ok(Number.isSafeInteger(view.revision));
 const watch=call('watch_job',{jobId:j.id,afterRevision:view.revision,waitMs:3000});
 m.event(m.posts[0].id,'execution_start',{});m.event(m.posts[0].id,'progress',{node:'1',value:2,max:5});
 const advanced=await watch;assert.equal(advanced.changed,true);assert.ok(advanced.revision>view.revision);assert.equal(m.posts.length,1);
 m.sockets.get(m.posts[0].client_id).send(preview(m.posts[0].id));
 const live=await until(async()=>{const row=(await call('ui_state',{includePreviews:true})).jobs.find(r=>r.id===j.id);return row?.preview?.dataUrl&&row;});
 assert.match(live.preview.dataUrl,/^data:image\/png;base64,/);
 const slim=(await call('ui_state',{includePreviews:false})).jobs.find(r=>r.id===j.id);assert.equal(slim.hasPreview,true);assert.equal(slim.preview,undefined);
 m.finish(m.posts[0].id,{outputs:{}});assert.equal((await call('wait_job',{jobId:j.id,timeoutSec:3})).timedOut,false);
});
test('ambiguous key from formerly separate archives reports both original jobs and forbids another submit; diagnostics report evidence, not guessed delivery',async t=>{
 const {m,call,raw}=await fixture(t),key='a-pre-existing-convention';
 const settings=await call('get_settings');assert.ok(settings.version);assert.equal(settings.sidecar.state,'no-heartbeat');assert.equal(typeof settings.connection.connected,'boolean');
 const wf=await call('import_workflow',{name:'native',workflowJson:graph,autoValidate:false});
 const n=(await call('run_workflow',{workflowId:wf.workflow.id,mode:'async',idempotencyKey:key})).job;
 const {sessionKey}=await call('open_session');await call('connect',{sessionKey,url:m.base});
 const w=await call('import_workflow',{sessionKey,name:'v1',graph});
 const l=(await call('run_workflow',{sessionKey,workflowId:w.workflow.id,mode:'async',idempotencyKey:key})).job;
 await call('restore_legacy',{sessionKey,confirm:true});
 const r=await call('find_submission',{idempotencyKey:key});assert.equal(r.ambiguous,true);assert.equal(r.job,undefined);
 assert.deepEqual(new Set(r.jobIds),new Set([n.id,l.id]));
 for(const workflowId of [wf.workflow.id,w.workflow.id])assert.ok((await raw('run_workflow',{workflowId,mode:'async',idempotencyKey:key})).isError);
 assert.equal(m.posts.length,2);
});

test('canonical readback never treats a completed sampler in a linked workspace as a completed job', {timeout:15000},async t=>{
 const {m,call}=await fixture(t);
 const {sessionKey}=await call('open_session');
 await call('connect',{sessionKey,url:m.base});
 const {workflow}=await call('import_workflow',{sessionKey,name:'stage progress',graph});
 await call('restore_legacy',{sessionKey,confirm:true});
 const {job}=await call('run_workflow',{workflowId:workflow.id,mode:'async',idempotencyKey:'one-guarded-stage'});
 const pid=m.posts[0].id;
 await until(()=>m.sockets.get(m.posts[0].client_id)?.readyState===1);
 m.event(pid,'execution_start');m.event(pid,'executing',{node:'1'});m.event(pid,'progress',{node:'1',value:4,max:4});
 const sample=await until(async()=>{const r=(await call('get_job',{jobId:job.id})).job;return r.progress.step===4&&r;});
 assert.equal(sample.status,'running');assert.equal(sample.progress.percent,null);
 assert.equal(sample.progress.isDeterminate,false);assert.equal(sample.progress.maxSteps,4);
 m.event(pid,'executing',{node:'2'});m.finish(pid,{outputs:{},status:'error'});
 const failed=await until(async()=>{const r=(await call('get_job',{jobId:job.id})).job;return r.status==='failed'&&r;});
 assert.equal(failed.progress.percent,null);assert.equal(failed.progress.label,'失败');assert.equal(m.posts.length,1);
});

test('linked and explicit compatibility text views round trip only stored node output without dispatching', {timeout:15000},async t=>{
 const {m,call,raw}=await fixture(t);
 const {sessionKey}=await call('open_session');await call('connect',{sessionKey,url:m.base});
 const f=await call('import_workflow',{sessionKey,name:'local text protocol fixture',graph});
 const run=await call('run_workflow',{sessionKey,workflowId:f.workflow.id,mode:'async',idempotencyKey:'one-text-execution'});
 const id=run.job.id,pid=m.posts[0].id;
 m.finish(pid,{outputs:{2:{text:['A short caption','第二行 🚲']}}});
 await call('wait_job',{sessionKey,jobId:id,timeoutMs:3000});
 await call('restore_legacy',{sessionKey,confirm:true});
 for(const auth of [{sessionKey},{}]){
   const meta=await call('get_job',{...auth,jobId:id,textView:{kind:'catalog'}});
   assert.equal(meta.job,undefined);assert.equal(meta.jobId,id);
   assert.equal(meta.status,auth.sessionKey?'succeeded':'completed');
   assert.ok(!JSON.stringify(meta).includes('A short caption'));
   assert.ok(meta.textView.items.some(n=>n.nodeId==='2'));
   const read=await call('get_job',{...auth,jobId:id,textView:{kind:'chunk',nodeId:'2'}});
   assert.equal(read.textView.text,'A short caption\n第二行 🚲');assert.equal(read.textView.completeness,'complete');
   const no=await raw('get_job',{...auth,jobId:id,textView:{kind:'catalog'},reconcile:true});
   assert.equal(no.isError,true);
 }
 assert.equal(m.posts.length,1);
});
