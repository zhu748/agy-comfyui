import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock} from './scoped/engine/mock.mjs';
const root=path.resolve(process.env.AGY_BUNDLE_DIR??fileURLToPath(new URL('../',import.meta.url)));
const obj={EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'}};
test('visible collision in old and GitHub workflow IDs: both explicit rows work, ambiguous run never queues, historical result links remain exact',{timeout:20000},async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'agy-flow-identity-')),m=await mock({objectInfo:obj}),clients=[];
 t.after(async()=>{await Promise.allSettled(clients.map(c=>c.close()));await m.stop();await rm(home,{recursive:true,force:true});});
 async function start(){const c=new Client({name:'identity-test',version:'1'});clients.push(c);await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'dist/mcp-server.mjs')],stderr:'pipe',env:{PATH:process.env.PATH,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'private'),AGY_COMFYUI_DATA_DIR:path.join(home,'device'),AGY_COMFYUI_PREFLIGHT:'1'}}));return c;}
 const main=await start(),call=(c,k,a)=>c.callTool({name:'comfyui_'+k,arguments:a});
 const ok=async(k,a,c=main)=>{const q=await call(c,k,a);assert.ok(!q.isError,k+': '+q.content[0].text);return q.structuredContent??JSON.parse(q.content[0].text);};
 const oldGraph=JSON.parse(await readFile(path.join(root,'examples/01-local-smoke.api.json'),'utf8')),nativeGraph=structuredClone(oldGraph);nativeGraph['1'].inputs.width=211;
 const {sessionKey}=await ok('open_session',{});await ok('connect',{sessionKey,url:m.base});await ok('connect',{url:m.base,autoDetect:false});
 const old=(await ok('import_workflow',{sessionKey,name:'原图',graph:oldGraph})).workflow;
 const native=(await ok('import_workflow',{name:old.id,workflowJson:nativeGraph,autoValidate:false})).workflow;assert.equal(native.id,old.id);
 await ok('restore_legacy',{sessionKey,confirm:true});
 for(const k of ['list_workflows','ui_state','snapshot']){
   const list=(await ok(k,{})).workflows;
   assert.deepEqual(list.map(w=>w.id).sort(),['legacy:'+old.id,'native:'+old.id]);
 }
 assert.equal((await call(main,'run_workflow',{workflowId:old.id,mode:'async'})).isError,true);
 assert.equal((await call(main,'ui_workflow_action',{action:'run',workflowId:old.id})).isError,true);
 assert.equal(m.posts.length,0);
 for(const [source,width] of [['legacy',128],['native',211]]){
   const ref=source+':'+old.id;
   const wf=await ok('get_workflow',{workflowId:ref,includePromptGraph:true});assert.equal(wf.id,ref);assert.equal(wf.apiPrompt['1'].inputs.width,width);
   const j=(await ok('ui_workflow_action',{action:'run',workflowId:ref,idempotencyKey:'identity-'+source})).job;assert.equal(j.workflowId,ref);
   assert.equal(m.posts.at(-1).prompt['1'].inputs.width,width);
   m.finish(m.posts.at(-1).id);
   const done=await ok('wait_job',{jobId:j.id,timeoutSec:5});assert.equal(done.job.workflowId,ref);
   assert.equal((await ok('get_outputs',{jobId:j.id,includeImage:false})).assets[0].workflowId,ref);
 }
 assert.equal(m.posts.length,2);
 const another=await start();assert.equal((await call(another,'get_workflow',{workflowId:'legacy:'+old.id})).isError,true);
 assert.equal((await ok('list_workflows',{},another)).workflows[0].id,native.id);
});
