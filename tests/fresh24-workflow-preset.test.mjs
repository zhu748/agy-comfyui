import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { strToU8, zipSync } from 'fflate';
import { node } from './fresh24-workflow-conditioning.fixture.mjs';

test('Studio refuses platform-dependent preset paths before publishing an import or exporting a broken pack', {timeout:20000}, async t => {
  const home=await mkdtemp(join(tmpdir(),'agy-fresh24-preset-'));
  const bundle=resolve(process.env.AGY_BUNDLE_DIR??fileURLToPath(new URL('..',import.meta.url)));
  const c=new Client({name:'fresh24-preset',version:'1'});
  t.after(async()=>{await c.close();await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});});
  await c.connect(new StdioClientTransport({command:process.execPath,args:[join(bundle,'dist/mcp-server.mjs')],
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:join(home,'native'),AGY_COMFYUI_DATA_DIR:join(home,'scoped'),
      AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_PREFLIGHT:'1'}}));
  const raw=(name,args)=>c.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:10000});
  const decode=r=>r.structuredContent??JSON.parse(r.content[0].text);
  const app=args=>raw('ui_workflow_action',args);
  const call=async args=>{const r=await app(args);assert.ok(!r.isError,JSON.stringify(r));return decode(r);};
  const list=async()=>decode(await raw('list_workflows',{})).workflows;
  const graph={1:node('EmptyImage',{width:16,height:16,batch_size:1,color:0}),2:node('SaveImage',{images:['1',0],filename_prefix:'fresh24'})};
  const archive=names=>Buffer.from(zipSync({'workflow.json':strToU8(JSON.stringify(graph)),
    ...Object.fromEntries(names.map(n=>['skill/'+n,strToU8('notes '+n)]))})).toString('base64');
  for(const names of [
    ['docs/A.txt','Docs/B.txt'],
    ['docs','docs/B.txt'],
  ]){
    const refused=await app({action:'import_zip',name:'Conflicting paths',zipBase64:archive(names)});
    assert.equal(refused.isError,true,JSON.stringify(refused));
    assert.match(refused.content[0].text,/Conflicting preset skill destinations/);
    assert.equal((await list()).length,0);
  }
  const {workflow}=await call({action:'import_zip',name:'Portable paths',zipBase64:archive(['docs/A.txt','docs/B.txt','skill.md'])});
  const pack=await call({action:'export_zip',workflowId:workflow.id});
  const copy=await call({action:'import_zip',name:'Portable copy',zipBase64:pack.base64});
  assert.equal((await call({action:'read_skill',workflowId:copy.workflow.id,relPath:'docs/B.txt'})).content,'notes docs/B.txt');
  assert.equal((await call({action:'read_skill',workflowId:copy.workflow.id,relPath:'SKILL.md'})).content,'notes skill.md');

  // Case-sensitive filesystems can materialize this invalid cross-platform pack.
  // Test that the existing editor can still preserve a local author's exact
  // files, without advertising an unportable export as good.
  if(process.platform==='linux'){
    await call({action:'save_skill',workflowId:workflow.id,relPath:'Docs/C.txt',content:'case-sensitive local content'});
    const refused=await app({action:'export_zip',workflowId:workflow.id});
    assert.equal(refused.isError,true,JSON.stringify(refused));
    assert.match(refused.content[0].text,/Conflicting preset skill destinations/);
    assert.equal((await call({action:'read_skill',workflowId:workflow.id,relPath:'Docs/C.txt'})).content,'case-sensitive local content');
  }
});
