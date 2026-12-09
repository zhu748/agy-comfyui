import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, truncate, writeFile, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock, descriptor, until, PNG } from './scoped/engine/mock.mjs';
import { PluginStore } from '../src/store/store.ts';
import { StudioContexts } from '../src/merged/context.ts';
import { reserveSubmission } from '../src/merged/submissions.ts';

process.env.AGY_COMFYUI_NO_POINTER='1';

const source = fileURLToPath(new URL('../', import.meta.url));
const bundle = process.env.AGY_BUNDLE_DIR || source;
const graph = JSON.parse(await readFile(join(source,'examples/01-local-smoke.api.json'), 'utf8'));
const objectInfo = {
  EmptyImage: {input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage: {input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};
const unpack = r => r.structuredContent ?? JSON.parse(r.content[0].text);

async function setup(t, options={}) {
  const home = await mkdtemp(join(tmpdir(),'agy-mcp-audit-'));
  const opts = {objectInfo,...options};
  const device = await mock(opts);
  const client = new Client({name:'audit',version:'1'});
  let stopped = false;
  const stopDevice = async () => { if (!stopped) {stopped=true; await device.stop();} };
  t.after(async () => {
    await client.close().catch(()=>{});
    await stopDevice();
    await rm(home,{recursive:true,force:true});
  });
  await client.connect(new StdioClientTransport({command:process.execPath,args:[join(bundle,'dist/mcp-server.mjs')],
    stderr:'pipe',env:{...process.env,AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',
      AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_DATA_DIR:join(home,'native'),AGY_COMFY_HOME:join(home,'legacy')}}));
  const raw = (name,args={},conversation='audit-thread',requestOptions) => client.callTool({
    name:'comfyui_'+name,arguments:args,_meta:{'antigravity.google/root_conversation_id':conversation},
  },undefined,requestOptions);
  const call = async (...args) => {const r=await raw(...args);assert.ok(!r.isError,r.content[0]?.text);return unpack(r);};
  await call('connect',{url:device.base,autoDetect:false});
  return {opts,device,stopDevice,raw,call,client,home};
}

test('an identical native MCP replay is read-only even if the device and original saved workflow are gone', {timeout:15000}, async t => {
  const {call,raw,device,stopDevice} = await setup(t);
  const {workflow} = await call('import_workflow',{name:'Replay original',workflowJson:graph,autoValidate:false});
  const a = {workflowId:workflow.id,idempotencyKey:'one-intent',mode:'async'};
  const original = await call('run_workflow',a);
  await call('delete_workflow',{workflowId:workflow.id,confirm:true});
  await stopDevice();
  const replay = await call('run_workflow',a);
  assert.equal(replay.job.id,original.job.id);
  assert.deepEqual(replay.jobIds,[original.job.id]);
  assert.equal(replay.replayed,true);
  assert.equal(replay.submitted,true);
  assert.equal(replay.pendingConfirmation,false);
  const different = await raw('run_workflow',{...a,params:{width:256}});
  assert.equal(different.isError,true);
  assert.match(different.content[0].text,/different generation parameters/);
  assert.equal(device.wirePrompts.length,1);
});

test('durable replay and lookup report one rejected or unconfirmed POST, never a confirmed submission', {timeout:15000}, async t => {
  const {call,raw,device,opts} = await setup(t,{
    badPrompt:true,
    onSubmit(state,id,_request,_req,res) {
      state.queue.delete(id);
      res.destroy();
    },
  });
  const rejected = {workflowJson:graph,idempotencyKey:'rejected',mode:'async'};
  const uncertain = {...rejected,idempotencyKey:'uncertain'};
  for (const [args, expected] of [[rejected,'rejected'],[uncertain,'unconfirmed']]) {
    const hardRejected = expected === 'rejected';
    opts.badPrompt=hardRejected;
    const first=await raw('run_workflow',args);
    assert.equal(!!first.isError,hardRejected,first.content[0].text);
    const before=unpack(first);
    const replay=await raw('run_workflow',args);
    assert.equal(!!replay.isError,hardRejected);
    const after=unpack(replay);
    const found=await call('find_submission',{idempotencyKey:args.idempotencyKey});
    assert.equal(after.replayed,true);
    for(const r of [before,after,found]) {
      assert.equal(r.job.id,before.job.id);
      assert.equal(r.job.submissionStatus,expected);
      assert.equal(r.submitted,false);
      assert.equal(r.pendingConfirmation,!hardRejected);
    }
  }
  assert.equal(device.wirePrompts.length,2);
});

test('canceling a two-run MCP call does not enqueue the second job or cancel the already submitted first', {timeout:15000}, async t => {
  const firstArrival = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const {call,raw,device} = await setup(t,{
    async onSubmit(state) {
      if (state.posts.length===1) { firstArrival.resolve(); await releaseFirst.promise; }
    },
  });
  const a={workflowJson:graph,mode:'async',batchCount:2,idempotencyKey:'cancel-during-call'};
  const controller = new AbortController();
  const pending = raw('run_workflow',a,'audit-thread',{signal:controller.signal});
  const canceled = assert.rejects(pending,/cancel|abort/i);
  try {
    await firstArrival.promise;
    controller.abort();
    await canceled;
    // A subsequent request on the same transport is processed after cancellation.
    await call('get_settings');
  } finally {
    releaseFirst.resolve();
  }
  const first = await until(async () => {
    const found=await call('find_submission',{idempotencyKey:a.idempotencyKey});
    return found.submitted && found;
  });
  const replay = await call('run_workflow',a);
  assert.equal(replay.replayed,true);
  assert.equal(replay.pendingConfirmation,true);
  assert.deepEqual(replay.jobIds,first.jobIds);
  assert.equal(replay.jobs.length,1);
  assert.equal(device.wirePrompts.length,1);
  assert.equal(device.cancelRoutes.length,0);
});

test('current-conversation jobs exclude linked legacy history; lost optional inline image preserves metadata', {timeout:15000}, async t => {
  const {call,raw,device,opts} = await setup(t);
  const {sessionKey} = await call('open_session');
  await call('connect',{sessionKey,url:device.base});
  const {workflow} = await call('import_workflow',{sessionKey,name:'Older workspace',graph});
  const older = await call('run_workflow',{sessionKey,workflowId:workflow.id,idempotencyKey:'legacy-intent'});
  const current = await call('run_workflow',{workflowJson:graph,idempotencyKey:'current-intent',mode:'async'});
  await call('restore_legacy',{sessionKey,confirm:true});
  assert.deepEqual(new Set((await call('list_jobs')).jobs.map(x=>x.id)),new Set([older.job.id,current.job.id]));
  const page = await call('list_jobs',{currentConversationOnly:true,limit:1});
  assert.equal(page.total,1);
  assert.deepEqual(page.jobs.map(x=>x.id),[current.job.id]);
  assert.equal((await call('list_jobs',{currentConversationOnly:true},'other-thread')).total,0);

  device.finish(older.job.promptId,{outputs:{2:{images:[descriptor('now-unreadable.png')]}}});
  const meta = await until(async () => {
    const job=await call('get_job',{sessionKey,jobId:older.job.id});
    return job.job.status==='succeeded' && job.job.outputs[0];
  });
  // The device still retains history but refuses subsequent /view requests.
  opts.redirect = '/missing';
  const r=await raw('get_outputs',{sessionKey,jobId:older.job.id,includeImage:true});
  assert.ok(!r.isError,r.content[0]?.text);
  assert.equal(unpack(r).inlineImageUnavailable,true);
  assert.equal(unpack(r).outputs[0].id,meta.id);
  assert.equal(r.content.some(x=>x.type==='image'),false);
});

test('validation uses effective saved defaults and makes static vs live evidence explicit', {timeout:15000}, async t => {
  const {call,raw,device}=await setup(t);
  const {workflow}=await call('import_workflow',{name:'Choose one',workflowJson:graph,autoValidate:false});
  const before=device.requests.length;
  const offline=await call('validate_workflow',{workflowId:workflow.id,checkRemoteServer:false,outputNodes:['2']});
  assert.equal(offline.staticValid,true);
  assert.equal(offline.valid,false);
  assert.equal(offline.liveValidated,false);
  assert.equal(offline.outputSelectionValidated,false);
  assert.equal(device.requests.length,before);
  const broken=structuredClone(graph);broken['2'].inputs.images=['777',0];
  assert.equal((await call('validate_workflow',{workflowJson:broken,checkRemoteServer:false})).staticValid,false);
  await call('update_workflow',{workflowId:workflow.id,params:{'2.filename_prefix':true}});
  const verified=await call('get_workflow',{workflowId:workflow.id,includePromptGraph:true});
  const expected=await call('validate_workflow',{workflowJson:verified.apiPrompt});
  const observed=await call('validate_workflow',{workflowId:workflow.id});
  assert.equal(expected.valid,false);
  assert.equal(observed.valid,expected.valid);
  assert.deepEqual(observed.issues,expected.issues);
  for(const tool of ['validate_workflow','run_workflow']){
    const mixed=await raw(tool,{workflowId:workflow.id,workflowJson:graph});
    assert.equal(mixed.isError,true);
  }
  assert.equal(device.posts.length,0);
});

test('native historical chat ownership applies to job, archive and lookup routes', {timeout:15000}, async t => {
  const {call,raw,home}=await setup(t);
  const store=new PluginStore(join(home,'native'));
  const at=new Date().toISOString();
  const j={id:'job_old_native',promptId:'old-native-prompt',clientId:'early-plugin',mode:'async',
    workflowName:'earlier demo',conversationId:'audit-thread',status:'completed',createdAt:at,
    progress:{label:'completed'},outputs:[]};
  store.saveJob(j);
  store.saveAsset({id:'archive-row',jobId:j.id,promptId:j.promptId,filename:'earlier.png',
    subfolder:'',type:'output',kind:'image',mimeType:'image/png',createdAt:at,conversationId:j.conversationId});
  assert.ok((await call('list_jobs')).jobs.some(x=>x.id===j.id));
  assert.equal((await call('get_outputs',{includeImage:false})).total,1);
  assert.equal((await raw('get_job',{jobId:j.id},'another-chat')).isError,true);
  assert.equal((await call('list_jobs',{},'another-chat')).total,0);
  assert.equal((await call('get_outputs',{includeImage:false},'another-chat')).total,0);
  assert.equal((await call('open_panel',{},'another-chat')).summary.assetCount,0);
  assert.equal((await raw('get_outputs',{includeImage:true,includeImageBlocks:false})).isError,true);
});

test('canonical workflow pages cross the linked archive boundary and snapshot advertises applied controls', {timeout:15000}, async t => {
  const {call,client}=await setup(t);
  const {sessionKey}=await call('open_session');
  const expected=[];
  for(const name of ['native one','native two','native three']){
    const {workflow}=await call('import_workflow',{name,workflowJson:graph,autoValidate:false});
    expected.unshift(workflow.id);
  }
  for(const name of ['legacy one','legacy two']){
    await call('import_workflow',{sessionKey,name,graph});
  }
  const legacy=await call('list_workflows',{sessionKey});
  await call('restore_legacy',{sessionKey,confirm:true});
  const p1=await call('list_workflows',{limit:2}),p2=await call('list_workflows',{limit:2,offset:p1.nextOffset}),
    p3=await call('list_workflows',{limit:2,offset:p2.nextOffset});
  assert.equal(p1.total,5);
  assert.equal(p2.total,5);
  assert.equal(p3.nextOffset,undefined);
  assert.deepEqual([...p1.workflows,...p2.workflows,...p3.workflows].map(w=>w.id),
    [...expected,...legacy.workflows.map(w=>w.id)]);
  const ads=(await client.listTools()).tools;
  assert.ok(ads.find(x=>x.name==='comfyui_snapshot').inputSchema.properties.jobLimit);
  const snap=await call('snapshot',{jobLimit:1,assetLimit:1,includePreviews:false});
  assert.equal(snap.jobOffset,0);
  assert.equal(snap.jobNextOffset,undefined);
});

test('a delayed old endpoint cannot overwrite connection evidence; queue history request is bounded', {timeout:15000}, async t => {
  const {call,raw,device}=await setup(t);
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  let readLimit,failHistory=false;
  const slow=createServer(async(req,res)=>{
    const u=new URL(req.url,'http://localhost');
    if(u.pathname==='/system_stats'){
      entered.resolve();await release.promise;
      res.setHeader('Content-Type','application/json');res.end(JSON.stringify({system:{os:'slow'},devices:[]}));
    }else if(u.pathname==='/queue'){
      res.setHeader('Content-Type','application/json');res.end(JSON.stringify({queue_running:[],queue_pending:[]}));
    }else if(u.pathname==='/history'){
      readLimit=u.searchParams.get('max_items');
      res.setHeader('Content-Type','application/json');res.statusCode=failHistory?503:200;res.end('{}');
    }else{res.statusCode=404;res.end();}
  });
  await new Promise(r=>slow.listen(0,'127.0.0.1',r));
  t.after(()=>{release.resolve();slow.closeAllConnections();return new Promise(r=>slow.close(r));});
  const url='http://127.0.0.1:'+slow.address().port;
  const stale=raw('connect',{url,autoDetect:false});
  await entered.promise;
  try{assert.equal((await call('connect',{url:device.base,autoDetect:false})).url,device.base);}
  finally{release.resolve();}
  assert.ok((await stale).isError);
  assert.equal((await call('get_settings')).settings.comfyUrl,device.base);

  await call('connect',{url,autoDetect:false});
  const complete=await call('get_queue',{historyLimit:3});
  assert.equal(readLimit,'3');assert.equal(complete.historyUnavailable,undefined);
  failHistory=true;
  const incomplete=await call('get_queue',{historyLimit:5});
  assert.equal(readLimit,'5');assert.equal(incomplete.historyUnavailable,true);
});

test('native retry replay reads the original reservation after source pruning and batch reservations report pending', {timeout:15000}, async t => {
  const {call,raw,device,home,stopDevice}=await setup(t);
  const {job}=await call('run_workflow',{workflowJson:graph,mode:'async'});
  device.finish(job.promptId,{outputs:{}});
  await call('wait_job',{jobId:job.id,timeoutSec:4});
  const a={jobId:job.id,idempotencyKey:'same-retry'};
  const replayable=await call('retry_job',a);
  device.finish(replayable.job.promptId,{outputs:{}});
  await call('wait_job',{jobId:replayable.job.id,timeoutSec:4});
  new PluginStore(join(home,'native')).pruneOldJobs(1);
  assert.equal((await raw('get_job',{jobId:job.id})).isError,true);
  await stopDevice();
  assert.equal((await call('retry_job',a)).job.id,replayable.job.id);
  assert.equal(device.posts.length,2);

  const coords=new StudioContexts(join(home,'legacy'),{nativeHost:true});
  const {contextId}=await coords.resolve({_meta:{'antigravity.google/root_conversation_id':'audit-thread'}});
  const batchId='batch_'+'1'.repeat(32),key='retry-batch-unconfirmed';
  const reservation=await reserveSubmission(join(home,'native'),contextId,key,{operation:'retry-batch',batchId},2);
  const replay=await call('batch_control',{action:'retry_failed',batchId,confirm:true,idempotencyKey:key});
  assert.equal(replay.pendingConfirmation,true);
  assert.deepEqual(replay.jobIds,reservation.jobIds);
  assert.equal((await raw('batch_control',{action:'retry_failed',batchId,confirm:true,idempotencyKey:key,jobId:job.id})).isError,true);
});

test('receipt chooses an available raster and uploads reject oversized files or malformed data before sending', {timeout:15000}, async t => {
  const {call,raw,device,home}=await setup(t);
  const {job}=await call('run_workflow',{workflowJson:graph,mode:'async'});
  device.finish(job.promptId,{outputs:{2:{images:[descriptor('disappears.png'),descriptor('survives.png')]}}});
  const done=await call('wait_job',{jobId:job.id,timeoutSec:4});
  assert.equal(done.job.outputs.length,2);
  const {receipt}=await call('create_receipt',{jobId:job.id});
  await unlink(done.job.outputs[0].localPath);
  const share=await raw('read_completion',{receipt,includeImage:true},'another-chat');
  assert.equal(share.isError,undefined);
  assert.deepEqual(Buffer.from(share.content.find(x=>x.type==='image').data,'base64'),PNG);
  const assets=await raw('get_outputs',{jobId:job.id,includeImage:true});
  assert.equal(assets.content.filter(x=>x.type==='image').length,1);
  assert.equal(unpack(assets).total,2);

  const big=join(home,'native','oversized.png');
  await writeFile(big,PNG);
  await truncate(big,128*1024*1024+1);
  assert.equal((await raw('upload_media',{filePath:big})).isError,true);
  assert.equal((await raw('upload_media',{filename:'bad.png',base64:'Zg!!!='})).isError,true);
  assert.equal(device.uploads.length,0);
});
