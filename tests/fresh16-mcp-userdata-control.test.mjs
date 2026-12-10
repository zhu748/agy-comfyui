import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createComfyMcpRuntime } from '../src/mcp/server.ts';

const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);
const bounded=(name,run)=>test(name,{timeout:6000},run);
async function fixture(t) {
  const home=await mkdtemp(join(tmpdir(),'agy-mcp-desktop-list-'));
  const runtime=createComfyMcpRuntime({dataDir:home});
  const client=new Client({name:'MCP Desktop continuation',version:'1'});
  const [cw,sw]=InMemoryTransport.createLinkedPair();
  t.after(async()=>{
    await client.close();
    await runtime.shutdown();
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:70});
  });
  await runtime.server.connect(sw);
  await client.connect(cw);
  const call=(name,args,signal)=>client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:3500,signal});
  const ok=async(name,args)=>{
    const r=await call(name,args);
    assert.equal(r.isError??false,false,r.content[0]?.text);
    return unpack(r);
  };
  return {runtime,client,call,ok};
}

bounded('a deferred history write cannot be upgraded to a confirmed clear by a later empty snapshot',async t=>{
  const {runtime,call,ok}=await fixture(t);
  let writes=0,reads=0,status=202;
  const device=createServer((req,res)=>{
    if(req.url==='/system_stats')
      return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
        system:{os:'fixture',comfyui_version:'1'},devices:[],
      }));
    if(req.method==='POST'&&req.url==='/history'){
      writes++;
      return res.writeHead(status).end();
    }
    if(req.method==='GET'&&req.url==='/history?max_items=1'){
      reads++;
      return res.writeHead(200,{'content-type':'application/json'}).end('{}');
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve,reject)=>device.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{device.close(resolve);device.closeAllConnections();}));
  const endpoint='http://127.0.0.1:'+device.address().port;
  runtime.client.setEndpoint(endpoint,false);
  const request={action:'clear_history',confirm:true,expectedComfyUrl:endpoint};
  const deferred=await call('control',request);
  assert.equal(unpack(deferred).ok,false);
  assert.equal(unpack(deferred).receipt.requestStatus,'unconfirmed');
  assert.equal(unpack(deferred).receipt.verificationStatus,'not_checked');
  assert.equal(reads,0);
  status=204;
  const confirmed=await ok('control',request);
  assert.equal(confirmed.receipt.verificationStatus,'confirmed');
  assert.equal(confirmed.clearedAll,true);
  assert.equal(writes,2);
  assert.equal(reads,1);
});

bounded('Desktop filename pagination detects actual list changes, preserves exact relative names, and does not pin archive rows',async t=>{
  const {runtime,client,call,ok}=await fixture(t);
  let names=['z-last.json','actions/镜头.json','a.json'], status=200, requests=0;
  const device=createServer((req,res)=>{
    assert.equal(req.url,'/api/v2/userdata?path=workflows');
    requests++;
    res.writeHead(status,{'content-type':'application/json'});
    res.end(JSON.stringify(names.map(path=>({path,type:'file'}))));
  });
  await new Promise((resolve,reject)=>device.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{device.close(resolve);device.closeAllConnections();}));
  const endpoint='http://127.0.0.1:'+device.address().port;
  runtime.client.setEndpoint(endpoint,false);

  const tool=(await client.listTools()).tools.find(tool=>tool.name==='comfyui_list_workflows');
  assert.ok(tool.inputSchema.properties.comfyUserDataExpectedRevision);
  assert.match(tool.description,/does not validate any file contents/);
  const args={includeComfyUserData:true,comfyUserDataLimit:1,expectedComfyUrl:endpoint};
  const first=await ok('list_workflows',args);
  assert.deepEqual(first.comfyUserDataWorkflows,['a.json']);
  assert.match(first.comfyUserDataRevision,/^[a-f0-9]{64}$/);
  assert.equal(first.comfyUserDataNextOffset,1);
  const next={...args,comfyUserDataOffset:first.comfyUserDataNextOffset,comfyUserDataExpectedRevision:first.comfyUserDataRevision};
  names.reverse(); // Source ordering does not change the stable sorted listing.
  const second=await ok('list_workflows',next);
  assert.deepEqual(second.comfyUserDataWorkflows,['actions/镜头.json']);
  assert.equal(second.comfyUserDataRevision,first.comfyUserDataRevision);

  names[0]='0-earlier.json'; // Same length; shifts both pages.
  const stale=await call('list_workflows',next);
  assert.equal(stale.isError,true);
  assert.equal(unpack(stale).code,'USERDATA_CATALOG_CHANGED');
  assert.equal(unpack(stale).comfyUserDataWorkflows,undefined);

  status=503;
  const failed=await call('list_workflows',next);
  assert.equal(failed.isError,true);
  assert.equal(unpack(failed).code,'USERDATA_CATALOG_UNAVAILABLE');
  const unpinned=await ok('list_workflows',args);
  assert.equal(unpinned.comfyUserDataUnavailable,true);
  assert.equal(unpinned.comfyUserDataRevision,undefined);
  assert.deepEqual(unpinned.workflows,[]);
  const before=requests;
  const conflict=await call('list_workflows',{comfyUserDataExpectedRevision:first.comfyUserDataRevision});
  assert.equal(conflict.isError,true);
  assert.equal(unpack(conflict).code,'USERDATA_LIST_OPTION_CONFLICT');
  assert.equal(requests,before);
});

bounded('a delayed Desktop listing is discarded after a device switch and old revisions stay stale even after returning',async t=>{
  const {runtime,call,ok}=await fixture(t);
  const endpoint='http://127.0.0.1:8179', different='http://127.0.0.1:8189';
  runtime.client.setEndpoint(endpoint,false);
  const names=['one.json','two.json'];
  runtime.client.listUserDataWorkflows=async()=>names;
  const args={includeComfyUserData:true,comfyUserDataLimit:1,expectedComfyUrl:endpoint};
  const first=await ok('list_workflows',args);
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  t.after(()=>release.resolve());
  runtime.client.listUserDataWorkflows=async signal=>{
    entered.resolve(signal);
    await release.promise; // Bytes already buffered; cancellation cannot erase them.
    return names;
  };
  const next={...args,comfyUserDataOffset:1,comfyUserDataExpectedRevision:first.comfyUserDataRevision};
  const pending=call('list_workflows',next);
  const signal=await entered.promise;
  runtime.client.setEndpoint(different,false);
  runtime.client.setEndpoint(endpoint,false);
  release.resolve();
  const stale=await pending;
  assert.equal(signal.aborted,true);
  assert.equal(stale.isError,true);
  assert.equal(unpack(stale).code,'COMFY_READBACK_CHANGED');
  assert.equal(unpack(stale).comfyUserDataWorkflows,undefined);

  const old=await call('list_workflows',next);
  assert.equal(old.isError,true);
  assert.equal(unpack(old).code,'USERDATA_CATALOG_CHANGED');
  const again=await ok('list_workflows',args);
  assert.deepEqual(again.comfyUserDataWorkflows,first.comfyUserDataWorkflows);
  assert.notEqual(again.comfyUserDataRevision,first.comfyUserDataRevision);
});

bounded('control and Studio reconnect acknowledge a socket restart without waiting for or claiming foreground reconciliation',async t=>{
  const {runtime,ok,call}=await fixture(t);
  const endpoint='http://127.0.0.1:8187';
  runtime.client.setEndpoint(endpoint,false);
  let restarts=0, reconciles=0;
  runtime.ws.reconnectNow=()=>{restarts++;};
  runtime.jobManager.reconcileActiveJobs=async()=>{reconciles++;};
  for(const name of ['control','ui_settings_action']){
    const refused=await call(name,{action:'reconnect_ws',expectedComfyUrl:'http://127.0.0.1:8199'});
    assert.equal(refused.isError,true);
    assert.equal(unpack(refused).code,'COMFY_ENDPOINT_MISMATCH');
    assert.equal(unpack(refused).submitted,false);
  }
  assert.equal(restarts,0);
  for(const [name,args] of [['control',{expectedComfyUrl:endpoint}],['ui_settings_action',{expectedComfyUrl:endpoint}]]){
    const result=await ok(name,{...args,action:'reconnect_ws'});
    assert.equal(result.reconnectRequested,true);
    assert.equal(result.comfyUrl,endpoint);
    assert.equal(result.ws.connected,false);
  }
  assert.equal(restarts,2);
  assert.equal(reconciles,0);
});

for (const [name,action,queueKey,write] of [
  ['control','clear_pending_queue','queue_pending','clearPendingQueue'],
  ['ui_job_action','interrupt_current','queue_running','interruptActive'],
]) {
  bounded(name+' abandons a canceled '+action+' read before making the device write', async t=>{
    const {runtime,call}=await fixture(t);
    const read=Promise.withResolvers(), release=Promise.withResolvers(), done=Promise.withResolvers();
    t.after(()=>release.resolve());
    let writes=0;
    runtime.client[write]=async()=>{writes++;};
    runtime.client.getQueue=async signal=>{
      read.resolve(signal);
      await release.promise;
      return {queue_running:[],queue_pending:[],[queueKey]:[[1,'fixture-prompt-1',{}, {}, []]]};
    };
    const method=action==='clear_pending_queue'?'clearPendingQueueWithReceipt':'interruptActiveWithReceipt';
    const original=runtime.jobManager[method].bind(runtime.jobManager);
    runtime.jobManager[method]=async signal=>{
      const result=await original(signal);
      done.resolve(result);
      return result;
    };
    const controller=new AbortController();
    const pending=call(name,{action,confirm:true},controller.signal);
    const rejected=assert.rejects(pending);
    const signal=await read.promise;
    controller.abort();
    await rejected;
    await t.waitFor(()=>assert.equal(signal?.aborted,true));
    release.resolve();
    const {receipt}=await done.promise;
    assert.equal(writes,0);
    assert.equal(receipt.requestStatus,'not_sent');
    assert.equal(receipt.verificationStatus,'not_checked');
    assert.equal(receipt.reason,'request_aborted');
  });
}

bounded('the merged model catalog distinguishes a missing trusted conversation from an empty conversation', async t=>{
  const {ok}=await fixture(t);
  const result=await ok('list_jobs',{currentConversationOnly:true});
  assert.deepEqual(result.jobs,[]);
  assert.equal(result.conversationScopeAvailable,false);
  assert.match(result.message,/可信的当前会话/);
  const all=await ok('list_jobs',{});
  assert.equal(all.conversationScopeAvailable,undefined);
});

bounded('Desktop missing-directory evidence differs from an unavailable route, and capped listings advertise their window',async t=>{
  const {runtime,ok,call}=await fixture(t);
  let mode='v2-empty';
  const seen=[];
  const server=createServer((req,res)=>{
    seen.push(req.url);
    const v2=req.url==='/api/v2/userdata?path=workflows';
    const v1=req.url==='/api/userdata?dir=workflows&recurse=true';
    assert.ok(v1||v2);
    if (mode==='cap') {
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify(Array.from({length:205},(_,i)=>({path:String(i).padStart(3,'0')+'.json'}))));
      return;
    }
    res.writeHead(404,{'content-type':'text/plain'});
    res.end(mode==='v2-empty'&&v2?'Requested path not found':mode==='v1-empty'&&v1?'Directory not found':'404: Not Found');
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  runtime.client.setEndpoint('http://127.0.0.1:'+server.address().port,false);
  const args={includeComfyUserData:true,comfyUserDataLimit:1};
  const empty=await ok('list_workflows',args);
  assert.equal(empty.comfyUserDataListedCount,0);
  assert.match(empty.comfyUserDataRevision,/^[a-f0-9]{64}$/);
  assert.deepEqual(seen,['/api/v2/userdata?path=workflows']);
  mode='v1-empty';
  assert.equal((await ok('list_workflows',args)).comfyUserDataRevision,empty.comfyUserDataRevision);
  assert.deepEqual(seen.slice(1),['/api/v2/userdata?path=workflows','/api/userdata?dir=workflows&recurse=true']);
  mode='unavailable';
  const bad=await call('list_workflows',{...args,comfyUserDataExpectedRevision:empty.comfyUserDataRevision});
  assert.equal(bad.isError,true);
  assert.equal(unpack(bad).code,'USERDATA_CATALOG_UNAVAILABLE');
  mode='cap';
  const window=await ok('list_workflows',{...args,comfyUserDataOffset:199});
  assert.deepEqual(window.comfyUserDataWorkflows,['199.json']);
  assert.equal(window.comfyUserDataListedCount,200);
  assert.equal(window.comfyUserDataNextOffset,undefined);
  assert.equal(window.comfyUserDataMayBeTruncated,true);
});

bounded('public plan reports one exact cycle edge offline and online, but an unrelated cycle does not taint a selected output', async t=>{
  const {runtime,ok,call}=await fixture(t);
  const live={
    EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
    ImageInvert:{input:{required:{image:['IMAGE']}},output:['IMAGE'],python_module:'nodes'},
    SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
  };
  runtime.client.getObjectInfo=async()=>live;
  const workflowJson={
    '1':{class_type:'ImageInvert',inputs:{image:['2',0]}},
    '2':{class_type:'ImageInvert',inputs:{image:['1',0]}},
    '3':{class_type:'SaveImage',inputs:{images:['2',0],filename_prefix:'cyclic'}},
    '4':{class_type:'EmptyImage',inputs:{width:64,height:64,batch_size:1,color:0}},
    '5':{class_type:'SaveImage',inputs:{images:['4',0],filename_prefix:'valid'}},
  };
  const args={workflowJson,includePlan:true};
  const check=plan=>{
    assert.equal(plan.valid,false);
    assert.equal(plan.staticValid,false);
    const cycle=plan.issues.filter(issue=>issue.code==='GRAPH_CYCLE');
    assert.equal(cycle.length,1);
    assert.ok(['1','2'].includes(cycle[0].nodeId));
    assert.equal(cycle[0].inputName,'image');
  };
  check(await ok('validate_workflow',{...args,checkRemoteServer:false}));
  check(await ok('validate_workflow',args));
  check(await ok('validate_workflow',{...args,outputNodes:['3']}));
  const selected=await ok('validate_workflow',{...args,outputNodes:['5']});
  assert.equal(selected.valid,true,JSON.stringify(selected.issues));
  assert.deepEqual(selected.executionPlan.outputSelection.outputIds,['5']);
  const run=await call('run_workflow',{workflowJson,mode:'async'});
  assert.equal(run.isError,true);
  assert.equal(unpack(run).code,'GRAPH_CYCLE');
  assert.equal(unpack(run).submitted,false);
  assert.deepEqual(runtime.store.listJobs(),[]);
});
