import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock, PNG } from './scoped/engine/mock.mjs';

const source=fileURLToPath(new URL('../',import.meta.url));
const bundle=process.env.AGY_BUNDLE_DIR||source;
const graph=JSON.parse(await readFile(join(source,'examples/01-local-smoke.api.json'),'utf8'));
const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);

test('native and restored Studio enforce their exact media limits before touching ComfyUI', {timeout:22000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'agy-r29-stdio-upload-'));
  const device=await mock();
  const client=new Client({name:'fresh29-upload-limit',version:'1'});
  t.after(async()=>{
    await client.close();
    await device.stop();
    await rm(dir,{recursive:true,force:true});
  });
  const pipe=new StdioClientTransport({command:process.execPath,args:[join(bundle,'dist/mcp-server.mjs')],stderr:'pipe',
    env:{...process.env,AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_NATIVE_HOST:'1',
      AGY_COMFYUI_DATA_DIR:join(dir,'native'),AGY_COMFY_HOME:join(dir,'legacy')}});
  pipe.stderr?.resume();
  await client.connect(pipe);
  const raw=(name,args)=>client.callTool({name:'comfyui_'+name,arguments:args,
    _meta:{'antigravity.google/root_conversation_id':'r29-studio-upload-size'}},undefined,{timeout:15000});
  const ok=async(name,args)=>{const r=await raw(name,args);assert.ok(!r.isError,r.content[0].text);return unpack(r);};
  await ok('connect',{url:device.base,autoDetect:false});
  const {workflow:native}=await ok('import_workflow',{name:'Native Upload',workflowJson:graph,autoValidate:false});
  const {sessionKey}=await ok('open_session',{});
  await ok('connect',{sessionKey,url:device.base});
  const {workflow:restored}=await ok('import_workflow',{sessionKey,name:'Restored Upload',graph});
  await ok('restore_legacy',{sessionKey,confirm:true});
  const encode=n=>{const bytes=Buffer.alloc(n);PNG.copy(bytes);return bytes.toString('base64');};
  const run=(workflowId,filename,mediaBase64)=>raw('ui_workflow_action',{
    action:'upload_media',workflowId,filename,mediaBase64,
    ...(workflowId===native.id?{expectedComfyUrl:device.base}:{}),
  });
  for(const [label,workflow,limitMiB] of [['native',native,11],['restored',restored,8]]){
    const limit=limitMiB*1024*1024;
    const exact=encode(limit), tooLarge=encode(limit+1);
    assert.equal(exact.length,tooLarge.length,'the boundary needs the decoded size, not only the encoded length');
    const before=device.uploads.length;
    const denied=await run(workflow.id,label+'-too-large.png',tooLarge);
    assert.equal(denied.isError,true);
    assert.deepEqual({code:unpack(denied).code,uploaded:unpack(denied).uploaded,maxBytes:unpack(denied).maxBytes},
      {code:'STUDIO_MEDIA_UPLOAD_TOO_LARGE',uploaded:false,maxBytes:limit});
    assert.equal(device.uploads.length,before);
    const accepted=await run(workflow.id,label+'-exact.png',exact);
    assert.ok(!accepted.isError,accepted.content[0].text);
    assert.equal(unpack(accepted).ok,true);
    assert.match(unpack(accepted).comfyRef,new RegExp(label+'-exact\\.png$'));
    assert.equal(device.uploads.length,before+1);
  }
  assert.equal(device.wirePrompts.length,0);
});
