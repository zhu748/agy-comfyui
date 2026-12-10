// Compare the installed stdio entry with a dedicated stock ComfyUI. For the
// namespaced case, register addon/custom-models using --extra-model-paths-config.
// Does not load a model or submit a prompt.
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
const [endpoint,bundle]=process.argv.slice(2);
assert.match(endpoint??'',/^http:\/\/127\.0\.0\.1:\d+$/);assert.ok(bundle);
const read=async route=>{
  const r=await fetch(new URL(route,endpoint),{redirect:'error',signal:AbortSignal.timeout(10000)});
  assert.equal(r.status,200,route);return r.json();
};
const home=await mkdtemp(path.join(os.tmpdir(),'agy-fresh25-readback-'));
const client=new Client({name:'stock-catalog-readback',version:'1'});
try {
  const cpu=await read('/system_stats');assert.ok(cpu.devices.some(d=>d.type==='cpu'));
  const history=Object.keys(await read('/history')).sort();
  const category='addon/custom-models';assert.ok((await read('/models')).includes(category),'register the test model category first');
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.resolve(bundle,'dist/mcp-server.mjs')],stderr:'pipe',env:{
    ...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'compat'),
    AGY_COMFYUI_DATA_DIR:path.join(home,'native'),AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',
  }}));
  const call=async (name,args)=>{const r=await client.callTool({name:'comfyui_'+name,arguments:args});assert.ok(!r.isError,r.content[0]?.text);return r.structuredContent??JSON.parse(r.content[0].text);};
  await call('connect',{url:endpoint,autoDetect:false});
  const info=await call('system_info',{expectedComfyUrl:endpoint,includeEmbeddings:true,includeExtensions:true});
  for(const k of ['features','embeddings','extensions']){
    assert.equal(info.diagnosticReadbacks[k].status,'available');
    assert.deepEqual(info[k],await read('/'+k));
  }
  const categories=await call('list_models',{expectedComfyUrl:endpoint,search:category});
  assert.ok(categories.folders.includes(category));
  const models=await call('list_models',{expectedComfyUrl:endpoint,type:category});
  assert.deepEqual(models.models,await read('/models/'+encodeURIComponent(category)));
  assert.deepEqual(models.models,['nested/review.safetensors'],'use a single name-only fixture; no model is loaded');
  assert.deepEqual(Object.keys(await read('/history')).sort(),history);
  console.log(JSON.stringify({version:cpu.system.comfyui_version,embeddings:info.embeddings.length,extensions:info.extensions.length,
    category,models:models.models,addedJobs:0}));
} finally {
  await client.close().catch(()=>{});await rm(home,{recursive:true,force:true});
}
