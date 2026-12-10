import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StudioContexts } from '../src/merged/context.ts';
import { PluginStore } from '../src/store/store.ts';

const repo = fileURLToPath(new URL('..', import.meta.url));
const entry = process.env.AGY_R22_MCP_ENTRY ?? path.join(process.env.AGY_BUNDLE_DIR ?? repo, 'dist/mcp-server.mjs');
const promptId = 'job-1-exact';
const second = 'another-prompt';
const picture='round22-fixture.png';
const mediaBytes=Buffer.from('example-artifact-bytes');
const graph = {
  '1':{class_type:'EmptyImage',inputs:{width:64,height:64,batch_size:1,color:0}},
  '2':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'safe-fixture'}},
};

function json(res,data,status=200){
  res.writeHead(status, {'content-type':'application/json'});
  res.end(JSON.stringify(data));
}

async function fixture(t){
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-r22-mcp-'));
  const legacy=path.join(home,'legacy'), data=path.join(home,'data');
  const _meta={'antigravity.google/root_conversation_id':'round22-device-owner'};
  const {contextId}=await new StudioContexts(legacy,{nativeHost:true}).resolve({_meta});
  const store=new PluginStore(data);
  const client=new Client({name:'round22-mcp-device-actions',version:'1'});
  t.after(async()=>{await client.close().catch(()=>{});await rm(home,{recursive:true,force:true});});
  await client.connect(new StdioClientTransport({command:process.execPath,cwd:repo,stderr:'pipe',
    args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:legacy,AGY_COMFYUI_DATA_DIR:data,
      AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_NATIVE_HOST:'1'}}));
  const raw=(name,args={})=>client.callTool({name:'comfyui_'+name,arguments:args,_meta},undefined,{timeout:8000});
  const payload=r=>r.structuredContent??JSON.parse(r.content[0].text);
  const call=async(name,args)=>{
    const result=await raw(name,args);
    assert.ok(!result.isError,result.content[0]?.text);
    return payload(result);
  };
  const fail=async(name,args,code)=>{
    const result=await raw(name,args);
    assert.equal(result.isError,true,result.content[0]?.text);
    if(code===null)return result.content[0]?.text;
    const data=payload(result);
    if(code!==undefined)assert.equal(data.code,code,result.content[0]?.text);
    return data;
  };
  return {client,call,fail,store,contextId};
}

async function device(t){
  const entries=new Set([promptId,second]);
  const calls=[];
  const historyWrites=[];
  const saves=[];
  const state={hold:undefined,failRead:false,failWrite:false,ignoreWrite:false,etag:undefined,outputNode:'2'};
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost'), pathname=url.pathname;
    if(req.method==='GET'){
      calls.push(req.url);
      if(state.hold?.matches(req.url)){
        const hold=state.hold;
        hold.reached.resolve();
        await hold.release.promise;
      }
      if(res.destroyed)return;
      if(pathname==='/system_stats')return json(res,{system:{os:'fixture'},devices:[]});
      if(pathname==='/queue')return json(res,{queue_pending:[],queue_running:[]});
      if(pathname==='/object_info')return json(res,{});
      if(pathname==='/api/v2/userdata')return json(res,['workflows/fixture.json']);
      if(pathname.startsWith('/api/userdata/'))return json(res,graph);
      if(pathname==='/view'){
        const m=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range??'');
        if(!m || url.searchParams.get('filename')!==picture)return json(res,{},404);
        const start=Number(m[1]), end=Math.min(Number(m[2]),mediaBytes.length-1);
        res.writeHead(206,{'content-type':'image/png','content-range':`bytes ${start}-${end}/${mediaBytes.length}`,
          ...(state.etag?{etag:state.etag}:{})});
        res.end(mediaBytes.subarray(start,end+1));return;
      }
      if(pathname==='/history'||pathname.startsWith('/history/')){
        if(state.failRead)return json(res,{status:'offline'},503);
        const only=pathname.startsWith('/history/')?decodeURIComponent(pathname.slice('/history/'.length)):undefined;
        const filtered=only===undefined?[...entries]:entries.has(only)?[only]:[];
        const limit=Number(url.searchParams.get('max_items')??100);
        return json(res,Object.fromEntries(filtered.slice(0,limit).map(id=>[id,{status:{status_str:'success',completed:true},
          outputs:{[state.outputNode]:{images:[{filename:picture,type:'output',subfolder:''}]}}}])));
      }
      return json(res,{},404);
    }
    if(req.method==='POST'&&(pathname==='/history'||pathname.startsWith('/api/userdata/'))){
      let body='';
      for await(const bytes of req)body+=bytes;
      if(pathname==='/history'){
        const data=JSON.parse(body);
        historyWrites.push(data);
        if(!state.ignoreWrite){
          if(data.clear===true)entries.clear();
          for(const id of data.delete??[])entries.delete(id);
        }
        if(state.failWrite)return json(res,{status:'could_not_acknowledge'},503);
        res.writeHead(200);res.end();return;
      }
      saves.push({name:decodeURIComponent(pathname.slice('/api/userdata/'.length)),overwrite:url.searchParams.get('overwrite')});
      return json(res,saves.at(-1).name);
    }
    return json(res,{},404);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{state.hold?.release.resolve();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const hold=(matches)=>{
    const ticket={matches,reached:Promise.withResolvers(),release:Promise.withResolvers()};
    state.hold=ticket;
    return ticket;
  };
  return {url:'http://127.0.0.1:'+server.address().port,entries,calls,historyWrites,saves,state,hold};
}

test('native stdio history distinguishes one exact prompt, device-wide scope, acknowledgement and readback', {timeout:20000}, async t=>{
  const {call,fail}=await fixture(t);
  const a=await device(t), b=await device(t);
  await call('connect',{url:a.url,autoDetect:false});
  const config={action:'clear_history',confirm:true,expectedComfyUrl:a.url};
  let result=await fail('control',{...config,promptId:''});
  assert.equal(result.receipt.reason,'invalid_history_target');
  result=await fail('control',{...config,workflowId:'not-a-prompt'});
  assert.equal(result.receipt.requestStatus,'not_sent');
  await fail('control',{...config,promptId,expectedComfyUrl:b.url},'COMFY_ENDPOINT_MISMATCH');
  assert.deepEqual(a.historyWrites,[]);

  a.state.ignoreWrite=true;
  const ignored=await call('control',{...config,promptId});
  assert.equal(ignored.scope,'one_prompt');
  assert.equal(ignored.receipt.endpoint,a.url);
  assert.equal(ignored.receipt.requestStatus,'acknowledged');
  assert.equal(ignored.receipt.verificationStatus,'inconclusive');
  assert.equal(ignored.deletedPromptId,undefined);
  assert.deepEqual([...a.entries],[promptId,second]);
  a.state.ignoreWrite=false;
  const exact=await call('control',{...config,promptId});
  assert.deepEqual(a.historyWrites,[{delete:[promptId]},{delete:[promptId]}]);
  assert.equal(exact.receipt.verificationStatus,'confirmed');
  assert.equal(exact.deletedPromptId,promptId);
  assert.deepEqual([...a.entries],[second]);
  assert.ok(a.calls.includes('/history/'+promptId));

  a.state.failRead=true;
  const ack=await call('ui_job_action',config);
  assert.equal(ack.scope,'device_history');
  assert.equal(ack.receipt.requestStatus,'acknowledged');
  assert.equal(ack.receipt.verificationStatus,'failed');
  assert.equal(ack.clearedAll,undefined);
  assert.deepEqual(a.historyWrites.at(-1),{clear:true});
  assert.ok(a.calls.includes('/history?max_items=1'));
  assert.equal(a.entries.size,0);

  a.entries.add(second);a.state.failWrite=true;a.state.failRead=false;
  const before=a.calls.filter(url=>url.startsWith('/history')).length;
  const ambiguous=await call('control',config);
  assert.equal(ambiguous.receipt.requestStatus,'unconfirmed');
  assert.equal(ambiguous.receipt.verificationStatus,'not_checked');
  assert.equal(ambiguous.clearedAll,undefined);
  assert.equal(a.calls.filter(url=>url.startsWith('/history')).length,before);
  assert.equal(a.historyWrites.length,4);
  assert.equal(b.historyWrites.length,0);
});

test('stdio native media omits unpinnable partial bytes and checks recorded output node before any fetch', {timeout:20000}, async t=>{
  const {store,contextId,call,fail}=await fixture(t);
  const a=await device(t);
  await call('connect',{url:a.url,autoDetect:false});
  const jobId='round22-native-output', outputId='round22-output-ref', now=new Date().toISOString();
  const row={id:outputId,nodeId:'2',filename:picture,subfolder:'',type:'output',kind:'image',mimeType:'image/png',createdAt:now};
  store.saveJob({id:jobId,promptId,clientId:'round22',comfyUrl:a.url,studioScope:contextId,mode:'async',status:'completed',
    createdAt:now,workflowName:'fixture',outputs:[row],progress:{isDeterminate:true,percent:100,label:'complete'}});
  store.saveAsset({...row,jobId,promptId,studioScope:contextId,workflowName:'fixture'});
  const args={jobId,outputId,limit:5};
  const viewCount=()=>a.calls.filter(url=>url.startsWith('/view?')).length;
  await fail('get_media',{...args,offset:5},'MEDIA_REVISION_REQUIRED');
  assert.equal(viewCount(),0);
  for(const etag of [undefined,'W/"weak"']){
    a.state.etag=etag;
    const denied=await fail('get_media',args,'MEDIA_CONTINUATION_UNVERIFIED');
    assert.equal(denied.total,mediaBytes.length);
    assert.equal(denied.data,undefined);
    assert.equal(denied.nextOffset,undefined);
  }
  const whole=await call('get_media',{...args,limit:100});
  assert.deepEqual(Buffer.from(whole.data,'base64'),mediaBytes);
  assert.equal(whole.nextOffset,undefined);
  assert.equal(whole.mediaRevision,undefined);
  a.state.etag='"content-v1"';
  const versioned=await call('get_media',args);
  assert.match(versioned.mediaRevision,/^[a-f0-9]{64}$/);
  assert.equal(versioned.nextOffset,5);
  assert.deepEqual(Buffer.from((await call('get_media',{...args,offset:versioned.nextOffset,mediaRevision:versioned.mediaRevision})).data,'base64'),
    mediaBytes.subarray(5,10));
  a.state.etag='"content-v2"';
  assert.match(await fail('get_media',{...args,offset:versioned.nextOffset,mediaRevision:versioned.mediaRevision},null),/媒体版本已变化/);
  const before=viewCount();
  a.state.outputNode='3';
  assert.match(await fail('get_media',args,null),/历史未确认/);
  assert.equal(viewCount(),before);
});

test('stdio userdata listing pins subsequent imports and sync; in-flight endpoint changes do not publish local copies', {timeout:20000}, async t=>{
  const {client,call,fail}=await fixture(t);
  const a=await device(t), b=await device(t);
  const tools=(await client.listTools()).tools;
  const importTool=tools.find(tool=>tool.name==='comfyui_import_workflow');
  assert.ok(importTool.inputSchema.properties.expectedComfyUrl);
  const resources=(await client.listResources()).resources;
  assert.equal(resources.length,2);
  for(const resource of resources){
    const read=await client.readResource({uri:resource.uri});
    assert.match(read.contents[0].text,/<!doctype html>/i);
  }
  await call('connect',{url:a.url,autoDetect:false});
  const info=await call('ui_workflow_action',{action:'list_comfy_userdata',expectedComfyUrl:a.url});
  assert.deepEqual(info.files,['fixture.json']);
  assert.equal(info.comfyUrl,a.url);
  await call('connect',{url:b.url,autoDetect:false});
  const before=b.calls.length;
  const source={fromComfyUserData:info.files[0],expectedComfyUrl:info.comfyUrl,autoValidate:false};
  await fail('import_workflow',source,'COMFY_ENDPOINT_MISMATCH');
  await fail('ui_workflow_action',{action:'import_comfy_userdata',userDataFile:info.files[0],expectedComfyUrl:info.comfyUrl},'COMFY_ENDPOINT_MISMATCH');
  await fail('ui_workflow_action',{action:'sync_all_comfy_userdata',expectedComfyUrl:info.comfyUrl},'COMFY_ENDPOINT_MISMATCH');
  await fail('ui_workflow_action',{action:'list_comfy_userdata',expectedComfyUrl:info.comfyUrl},'COMFY_ENDPOINT_MISMATCH');
  await fail('import_workflow',{workflowJson:graph,expectedComfyUrl:b.url},'USERDATA_IMPORT_OPTION_CONFLICT');
  assert.deepEqual(b.calls.slice(before).filter(url=>url.includes('userdata')),[]);

  await call('connect',{url:a.url,autoDetect:false});
  const one=a.hold(url=>url.startsWith('/api/userdata/'));
  const inFlight=fail('import_workflow',source,'COMFY_READBACK_CHANGED');
  await one.reached.promise;
  await call('connect',{url:b.url,autoDetect:false});
  one.release.resolve();
  await inFlight;
  assert.equal((await call('list_workflows')).total,0);

  await call('connect',{url:a.url,autoDetect:false});
  const listing=a.hold(url=>url.startsWith('/api/v2/userdata'));
  const staleSync=call('ui_workflow_action',{action:'sync_all_comfy_userdata',expectedComfyUrl:a.url});
  await listing.reached.promise;
  await call('connect',{url:b.url,autoDetect:false});
  listing.release.resolve();
  const partial=await staleSync;
  assert.equal(partial.interrupted,true);
  assert.equal(partial.importedCount,0);
  assert.equal(partial.comfyUrl,a.url);
  assert.equal((await call('list_workflows')).total,0);

  const sync=await call('ui_workflow_action',{action:'sync_all_comfy_userdata',expectedComfyUrl:b.url});
  assert.equal(sync.comfyUrl,b.url);
  assert.equal(sync.importedCount,1);
  const {workflows:[wf]}=await call('list_workflows');
  const save={action:'save_comfy_userdata',workflowId:wf.id,expectedWorkflowUpdatedAt:wf.updatedAt,expectedComfyUrl:b.url,confirm:true};
  const exported=await call('ui_workflow_action',{...save,overwrite:false});
  assert.equal(exported.comfyUrl,b.url);
  assert.equal(b.saves.at(-1).overwrite,'false');
  await call('ui_workflow_action',save);
  assert.equal(b.saves.at(-1).overwrite,null);
  const nativeSave={...save,action:'save_userdata_workflow',expectedComfyUrl:a.url};
  await fail('control',nativeSave,'COMFY_ENDPOINT_MISMATCH');
  assert.equal(a.saves.length,0);
  assert.equal(b.saves.length,2);
});
