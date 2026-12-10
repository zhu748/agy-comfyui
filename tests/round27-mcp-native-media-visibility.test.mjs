import assert from 'node:assert/strict';
import fs from 'node:fs';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createComfyMcpRuntime} from '../src/mcp/server.ts';
import {StudioContexts} from '../src/merged/context.ts';
import {PluginStore} from '../src/store/store.ts';
import {mock,descriptor,PNG} from './scoped/engine/mock.mjs';

async function fixture(t,{onView}={}) {
  const home=await mkdtemp(join(tmpdir(),'agy-r27-visibility-'));
  const before=process.env.AGY_COMFY_HOME;
  const legacy=join(home,'legacy'), data=join(home,'native');
  process.env.AGY_COMFY_HOME=legacy;
  const _meta={'agy-comfyui/view-capability':'1'.repeat(32)};
  const {contextId}=await new StudioContexts(legacy).resolve({_meta});
  const runtime=createComfyMcpRuntime({dataDir:data}), peer=new PluginStore(data);
  const device=await mock({onView});
  const client=new Client({name:'r27-mcp-media-visibility',version:'1'});
  const [cw,sw]=InMemoryTransport.createLinkedPair();
  t.after(async()=>{
    await client.close().catch(()=>{});await runtime.shutdown();await device.stop();
    if(before===undefined)delete process.env.AGY_COMFY_HOME;else process.env.AGY_COMFY_HOME=before;
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});
  });
  await runtime.server.connect(sw);
  await client.connect(cw);
  const raw=(name,args)=>client.callTool({name:'comfyui_'+name,arguments:args,_meta},undefined,{timeout:8000});
  const ok=async(name,args)=>{
    const r=await raw(name,args);
    assert.equal(!!r.isError,false,r.content[0]?.text);
    return r;
  };
  await ok('connect',{url:device.base,autoDetect:false});
  async function seed(local){
    const jobId=local?'native-local-result':'native-device-result';
    const outputId='native-image', promptId=jobId+'-prompt', filename='native-test.png', createdAt=new Date().toISOString();
    const desc=descriptor(filename), dir=join(peer.paths.outputsDir,jobId);
    const localPath=local?join(dir,filename):undefined;
    if(localPath){await mkdir(dir,{recursive:true});await writeFile(localPath,PNG);}
    const row={id:outputId,nodeId:'2',...desc,kind:'image',mimeType:'image/png',localPath,createdAt};
    const job={id:jobId,promptId,studioScope:contextId,comfyUrl:device.base,status:'completed',
      workflowName:'fixture',mode:'async',createdAt,completedAt:createdAt,outputs:[row],
      progress:{label:'done',isDeterminate:true,percent:100}};
    peer.reserveNewJob(job);
    peer.saveAsset({...row,jobId,promptId,studioScope:contextId,workflowName:'fixture'});
    device.history.set(promptId,{outputs:{2:{images:[desc]}}});
    return {target:{jobId,outputId},localPath};
  }
  return {device,raw,ok,seed};
}

test('native device read cannot deliver an output forgotten while the media HTTP request was in flight',{timeout:16000},async t=>{
  let hold;
  const f=await fixture(t,{async onView(){
    if(hold){hold.reached.resolve();await hold.release.promise;}
    return false;
  }});
  const {target}=await f.seed(false);
  const complete=await f.ok('get_media',target);
  assert.deepEqual(Buffer.from(complete.structuredContent.data,'base64'),PNG);

  hold={reached:Promise.withResolvers(),release:Promise.withResolvers()};
  const pending=f.raw('get_media',target);
  try{
    await hold.reached.promise;
    assert.equal((await f.ok('forget_asset',{...target,confirm:true})).structuredContent.forgotten,true);
  }finally{hold.release.resolve();}
  const denied=await pending;
  assert.equal(denied.isError,true);
  assert.match(denied.content[0]?.text,/已移除或归属发生变化/);
  assert.equal(denied.structuredContent,undefined);
  assert.equal(f.device.posts.length,0);
});

test('native completion receipt stays valid but omits an archive forgotten during its optional read',{timeout:16000},async t=>{
  const f=await fixture(t);
  const {target,localPath}=await f.seed(true);
  const {receipt}=(await f.ok('create_receipt',{jobId:target.jobId})).structuredContent;
  const args={receipt,includeImage:true};
  const before=await f.ok('read_completion',args);
  assert.equal(before.structuredContent.job.outputs.length,1);
  assert.deepEqual(Buffer.from(before.content.find(b=>b.type==='image').data,'base64'),PNG);

  const reached=Promise.withResolvers(), release=Promise.withResolvers();
  const open=fs.promises.open;
  fs.promises.open=async (...a)=>{
    const fd=await open(...a);
    if(a[0]===localPath){reached.resolve();await release.promise;}
    return fd;
  };
  const pending=f.ok('read_completion',args);
  try{
    await reached.promise;
    assert.equal((await f.ok('forget_asset',{...target,confirm:true})).structuredContent.forgotten,true);
  }finally{fs.promises.open=open;release.resolve();}
  const after=await pending;
  assert.equal(after.structuredContent.job.status,'succeeded');
  assert.equal(after.structuredContent.job.outputs.length,0);
  assert.equal(after.content.some(b=>b.type==='image'),false);
  assert.deepEqual(await readFile(localPath),PNG,'forget is an index operation, not a file deletion');
});
