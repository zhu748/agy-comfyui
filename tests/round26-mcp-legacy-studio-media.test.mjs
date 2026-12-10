import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock,descriptor} from './scoped/engine/mock.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const graph=JSON.parse(await readFile(join(root,'examples/01-local-smoke.api.json'),'utf8'));
const objectInfo={
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};

async function fixture(t,options){
  const home=await mkdtemp(join(tmpdir(),'agy-r26-guarded-'));
  const device=await mock({objectInfo,...options});
  const client=new Client({name:'r26-linked-studio-media',version:'1'});
  t.after(async()=>{await client.close().catch(()=>{});await device.stop();await rm(home,{recursive:true,force:true});});
  const entry=process.env.AGY_MCP_MEDIA_TEST_ENTRY??join(root,'dist/mcp-server.mjs');
  await client.connect(new StdioClientTransport({command:process.execPath,
    args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],cwd:root,stderr:'pipe',
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFYUI_NATIVE_HOST:'',AGY_COMFYUI_PREFLIGHT:'1',
      AGY_COMFYUI_NO_POINTER:'1',AGY_COMFY_HOME:join(home,'private'),AGY_COMFYUI_DATA_DIR:join(home,'native')},
  }));
  async function call(name,args={}){
    const r=await client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:5000});
    assert.equal(!!r.isError,false,r.content[0]?.text);
    return r.structuredContent??JSON.parse(r.content[0].text);
  }
  const {sessionKey}=await call('open_session');
  await call('connect',{sessionKey,url:device.base});
  const {workflow}=await call('import_workflow',{sessionKey,name:'Linked outputs',graph});
  await call('restore_legacy',{sessionKey,confirm:true});
  return {call,device,workflow,sessionKey};
}

test('linked Studio never stitches different representations of one mutable output', {timeout:16000}, async t=>{
  const initial=Buffer.alloc(260*1024,0x61), later=Buffer.alloc(initial.length,0x62);
  const large=Buffer.alloc(440*1024,0x63);
  const ranges=[];
  const {call,device,workflow}=await fixture(t,{onView(req,res,url){
    const file=url.searchParams.get('filename');
    const revision=file==='large.png'?large:ranges.some(x=>x.file===file)?later:initial;
    const range=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range??'');
    assert.ok(range);
    const start=Number(range[1]),end=Math.min(Number(range[2]),revision.length-1);
    ranges.push({file,start,end});
    res.writeHead(206,{'content-range':`bytes ${start}-${end}/${revision.length}`,'content-length':end-start+1});
    res.end(revision.subarray(start,end+1));
    return true;
  }});
  const {job}=await call('run_workflow',{workflowId:workflow.id,mode:'async'});
  device.finish(job.promptId,{outputs:{2:{images:[descriptor('changing.png'),descriptor('large.png')]}}});
  assert.equal((await call('wait_job',{jobId:job.id,timeoutSec:3})).job.status,'completed');
  const {assets}=await call('get_outputs',{jobId:job.id,includeImage:false});
  const read=filename=>call('ui_job_media',{mode:'asset',jobId:job.id,assetId:assets.find(a=>a.filename===filename).id});
  const image=await read('changing.png');
  assert.equal(image.sizeBytes,initial.length);
  assert.deepEqual(ranges,[{file:'changing.png',start:0,end:initial.length-1}],
    'the device can change contents between requests, even with a stable MIME and size');
  assert.ok(Buffer.from(image.dataUrl.split(',')[1],'base64').equals(initial));
  const skipped=await read('large.png');
  assert.equal(skipped.tooLargeForInline,true);
  assert.equal(skipped.sizeBytes,large.length);
  assert.equal(skipped.dataUrl,undefined);
  assert.deepEqual(ranges.slice(1),[{file:'large.png',start:0,end:384*1024-1}]);
  assert.equal(device.posts.length,1,'media readback must not submit work');
});

test('a reserved linked legacy job is not called queued before ComfyUI acknowledges it', {timeout:16000}, async t=>{
  const reached=Promise.withResolvers(),release=Promise.withResolvers();
  const {call,device,workflow,sessionKey}=await fixture(t,{async onSubmit(){reached.resolve();await release.promise;}});
  const idempotencyKey='one-legacy-prompt';
  const pending=call('run_workflow',{workflowId:workflow.id,mode:'async',idempotencyKey});
  // Drain the first operation even if pre-ack validation fails, so test teardown
  // cannot hide a duplicate/late submission behind a dropped SDK connection.
  try{
    await reached.promise;
    const explicit=await call('find_submission',{sessionKey,idempotencyKey});
    const id=explicit.job.id;
    assert.equal(explicit.job.status,'submitting','the retained compatibility API still exposes its actual internal status');
    const lookup=await call('find_submission',{idempotencyKey});
    assert.equal(lookup.found,true);
    assert.equal(lookup.job.id,id);
    assert.equal(lookup.pendingConfirmation,true);
    assert.equal(lookup.job.status,'unresolved');
    const exact=await call('get_job',{jobId:id});
    assert.equal(exact.job.status,'unresolved');
    assert.equal((await call('list_jobs',{status:'queued'})).total,0);
    assert.deepEqual((await call('list_jobs',{status:'unresolved'})).jobs.map(j=>j.id),[id]);
    assert.equal((await call('ui_state',{jobStatus:'unresolved'})).jobs[0].id,id);
  }finally{release.resolve();await pending;}
  const {job}=await pending;
  assert.equal(job.status,'queued','only the completed write produces an accepted queue record');
  assert.equal((await call('find_submission',{idempotencyKey})).job.id,job.id);
  assert.equal((await call('find_submission',{idempotencyKey})).pendingConfirmation,undefined);
  assert.equal(device.posts.length,1);
});
