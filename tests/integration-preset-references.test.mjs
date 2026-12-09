import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {strFromU8,unzipSync,zipSync,strToU8} from 'fflate';
const root=path.resolve(process.env.AGY_BUNDLE_DIR??fileURLToPath(new URL('../',import.meta.url)));
const graph=JSON.parse(await readFile(path.join(root,'examples/01-local-smoke.api.json'),'utf8'));
const originals=[['0.1.0',process.env.AGY_RELEASE_010],['0.1.1',process.env.AGY_RELEASE_011]];
for(const [version,old] of originals) test('original '+version+' 16 authored references + notes + parameters survive the real Studio preset export / import', {skip:!old&&'Provide official earlier release ZIPs',timeout:20000}, async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'agy-preset-parity-'));const clients=[];
 t.after(async()=>{await Promise.allSettled(clients.map(c=>c.close()));await rm(home,{recursive:true,force:true});});
 async function client(folder,entry){const c=new Client({name:'preset-interop',version:'1'});clients.push(c);await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(folder,'dist',entry)],stderr:'pipe',env:{PATH:process.env.PATH,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'private'),AGY_COMFYUI_DATA_DIR:path.join(home,'shared'),AGY_COMFYUI_PREFLIGHT:'1'}}));return c;}
 const call=async(c,k,a)=>{const r=await c.callTool({name:'comfyui_'+k,arguments:a});assert.ok(!r.isError,k+': '+r.content[0]?.text);return r.structuredContent||JSON.parse(r.content[0].text);};
 const prev=await client(old,'server.mjs'),s=(await call(prev,'open_session',{})).sessionKey;
 const refs=Object.fromEntries(Array.from({length:16},(_,i)=>[i%2?'使用 说明 '+i+'.md':'sample '+i+'.v1.txt','reference '+i+' 说明\n']));
 const oldF=(await call(prev,'import_workflow',{sessionKey:s,name:'参考材料',graph,notes:'记录与经验',references:refs})).workflow;
 assert.equal(oldF.referenceNames.length,18);
 await prev.close();
 const now=await client(root,'mcp-server.mjs');await call(now,'restore_legacy',{sessionKey:s,confirm:true});
 const run=(a)=>call(now,'ui_workflow_action',a);
 const pack=await run({action:'export_zip',workflowId:oldF.id});
 const entries=unzipSync(Buffer.from(pack.base64,'base64'));
 for(const [n,text] of Object.entries({...refs,'notes.md':'记录与经验'}))assert.equal(entries['skill/references/'+n]&&strFromU8(entries['skill/references/'+n]),text,n);
 assert.ok(entries['skill/references/parameters.md']);
 const imported=await run({action:'import_zip',name:'再次导入',zipBase64:pack.base64});assert.notEqual(imported.workflow.id,oldF.id);
 for(const n of Object.keys(refs))assert.equal((await run({action:'read_skill',workflowId:imported.workflow.id,relPath:'references/'+n})).content,refs[n]);
 // On any rejected skill entry, do not leave a phantom workflow in the list.
 const count=(await call(now,'list_workflows',{})).workflows.length;
 const bad=zipSync({'workflow.json':strToU8(JSON.stringify(graph)),'skill/references/format?.md':strToU8('invalid Windows name')});
 assert.equal((await now.callTool({name:'comfyui_ui_workflow_action',arguments:{action:'import_zip',name:'格式无效',zipBase64:Buffer.from(bad).toString('base64')}})).isError,true);
 assert.equal((await call(now,'list_workflows',{})).workflows.length,count);
});
