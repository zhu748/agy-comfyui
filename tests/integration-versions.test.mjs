/** Start old *released* code, generate a real pending record, then reopen it through the combined plugin.
 * Supply AGY_RELEASE_010/011 as extracted historical install ZIPs (root contains plugin.json).
 * Only synthetic local tmp profiles and loopback mock generation are used. Old packages are not shipped. */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock} from './scoped/engine/mock.mjs';
import {publishedTool} from './scoped/integrated-map.mjs';
const root=process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../',import.meta.url));
const info={EmptyImage:{input:{required:{width:['INT',{min:1,max:8192}],height:['INT',{min:1,max:8192}],batch_size:['INT',{min:1,max:64}],color:['INT',{min:0,max:16777215}]}},output:['IMAGE'],output_node:false,python_module:'nodes'},SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'}};
for (const [version,folder] of [['0.1.0',process.env.AGY_RELEASE_010],['0.1.1',process.env.AGY_RELEASE_011]]) {
 test('restore actual '+version+' pending job and workflow into integrated MCP, history recovery, no second POST', {skip:!folder && 'Provide extracted historical install package',timeout:22000}, async t=>{
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-integrated-upgrade-'));const m=await mock({objectInfo:info});const clients=[];
  t.after(async()=>{await Promise.allSettled(clients.map(c=>c.close()));await m.stop();await rm(home,{recursive:true,force:true});});
  const env={PATH:process.env.PATH,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'private'),AGY_COMFYUI_PLUGIN_DATA:path.join(home,'shared'),AGY_COMFYUI_PREFLIGHT:'1'};
  async function start(dir,old){const c=new Client({name:'real-upgrade-fixture',version:'1'});clients.push(c);await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(dir,'dist',old?'server.mjs':'mcp-server.mjs')],env,stderr:'pipe'}));return c;}
  async function call(c,k,a,old=false){const r=await c.callTool({name:old?'comfyui_'+k:publishedTool(k),arguments:a});assert.notEqual(r.isError,true,k+': '+r.content[0]?.text);return r.structuredContent;}
  const old=await start(folder,true);assert.equal(old.getServerVersion().version,version);
  const {sessionKey}=await call(old,'open_session',{},true), s={sessionKey};
  await call(old,'connect',{...s,url:m.base},true);
  const graph=JSON.parse(await readFile(path.join(root,'examples/01-local-smoke.api.json'),'utf8'));
  const {workflow}=await call(old,'import_workflow',{...s,name:'来自 '+version,graph,notes:'旧工作流备注'},true);
  const a={...s,workflowId:workflow.id,mode:'async',idempotencyKey:'unique-upgrade-job'};
  const {job}=await call(old,'run_workflow',a,true);
  assert.equal(m.posts.length,1);
  await old.close();m.finish(job.promptId);
  const now=await start(root,false);
  assert.equal((await call(now,'open_session',s)).sessionKey,sessionKey);
  assert.equal((await call(now,'get_workflow',{...s,id:workflow.id})).workflow.name,workflow.name);
  assert.equal((await call(now,'workflow_skill',{...s,id:workflow.id,reference:'notes.md'})).text,'旧工作流备注');
  const recovered=(await call(now,'wait_job',{...s,jobId:job.id,timeoutMs:9000})).job;
  assert.equal(recovered.id,job.id);assert.equal(recovered.status,'succeeded');assert.equal(recovered.outputs.length,1);
  assert.equal((await call(now,'find_submission',{...s,idempotencyKey:a.idempotencyKey})).job.id,job.id);
  // User-facing path: no alternate entry or tool namespace. Restore consent once, then use only canonical inputs.
  const view={'agy-comfyui/view-capability':'9898f1bfa3cbcb8abc53b66ba0e99b49','agy-comfyui/frame-instance':'ea575f9c2a8f084134b002100f84192a'},other={'agy-comfyui/view-capability':'12345678901234567890123456789012','agy-comfyui/frame-instance':'e9b3267030034c12a739a46039c5845a'};
  const canonical=async(k,args={},meta=view)=>{const r=await now.callTool({name:'comfyui_'+k,arguments:args,_meta:meta});
     assert.notEqual(r.isError,true,k+': '+r.content[0]?.text);return r.structuredContent??JSON.parse(r.content[0].text);};
  const initially=await canonical('list_workflows');assert.ok(!initially.workflows.some(w=>w.id===workflow.id));
  await canonical('restore_legacy',{sessionKey,confirm:true});
  await canonical('import_workflow',{name:workflow.name,workflowJson:graph,autoValidate:false});
  const workflows=(await canonical('list_workflows')).workflows, same=workflows.filter(w=>w.name===workflow.name);
  assert.equal(same.length,2,'Both historical and GitHub records appear once and keep their own ID');
  assert.ok(same.some(w=>w.id===workflow.id));
  assert.ok((await canonical('list_jobs')).jobs.some(j=>j.id===job.id && j.status==='completed'));
  assert.ok(!(await canonical('list_workflows',{},other)).workflows.some(w=>w.id===workflow.id));
  const ui=await canonical('ui_state');assert.ok(ui.workflows.some(w=>w.id===workflow.id));assert.ok(ui.jobs.some(j=>j.id===job.id));
  const names=(await now.listTools()).tools.map(t=>t.name);
  assert.ok(!names.some(n=>n.startsWith('comfyui_session_')||['comfyui_open_session','comfyui_studio','comfyui_side_panel','comfyui_copy_workflow'].includes(n)));
  const res=(await now.listResources()).resources;assert.equal(res.length,2);assert.ok(res.some(r=>r.uri==='ui://agy-comfyui/studio.html'));
  assert.equal(m.posts.length,1);
 });
}
