import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock, descriptor, until } from './scoped/engine/mock.mjs';

const root=process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('..',import.meta.url));
const graph=JSON.parse(await readFile(path.join(root,'examples/01-local-smoke.api.json')));
const objectInfo={
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};
async function scoped(t,options={}) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'agy-r22-scoped-'));
  const device=await mock({objectInfo,...options});
  const env={...process.env,HOME:dir,USERPROFILE:dir,AGY_COMFY_HOME:path.join(dir,'scoped'),
    AGY_COMFYUI_DATA_DIR:path.join(dir,'native'),AGY_COMFYUI_PLUGIN_DATA:path.join(dir,'plugin'),
    AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NATIVE_HOST:''};
  let c,sessionKey;
  const open=async()=>{
    c=new Client({name:'failed-output-readback',version:'1'});
    await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'dist/mcp-server.mjs')],env,stderr:'pipe'}));
  };
  t.after(async()=>{await c?.close();await device.stop();await rm(dir,{recursive:true,force:true,maxRetries:3});});
  await open();
  async function call(n,args={}) {
    const r=await c.callTool({name:'comfyui_'+n,arguments:{...(sessionKey?{sessionKey}:{}),...args}});
    assert.ok(!r.isError,r.content[0]?.text);return r.structuredContent;
  }
  sessionKey=(await call('open_session')).sessionKey;
  await call('connect',{url:device.base});
  const {workflow}=await call('import_workflow',{name:'Device terminal readback',graph});
  return {device,call,run:async key=>(await call('run_workflow',{workflowId:workflow.id,idempotencyKey:key})).job,
    restart:async()=>{await c.close();await open();}};
}
for (const [outcome,event] of [['failed','execution_error'],['cancelled','execution_interrupted']]) {
  test(`scoped ${outcome}: read exact delayed device output after restart, without retrying or losing the terminal reason`, async t=>{
    const {device,call,run,restart}=await scoped(t);
    const job=await run(outcome),id=job.id,pid=job.promptId;
    device.event(pid,event,{node_id:'2',exception_type:'DeviceFailure',exception_message:'fixture diagnostic'});
    const terminal=(await call('wait_job',{jobId:id,timeoutMs:2000})).job;
    assert.equal(terminal.status,outcome);assert.ok(terminal.error);assert.equal(terminal.outputs.length,0);
    await restart();
    const read=async()=>(await call('get_outputs',{jobId:id,includeImage:false})).outputs.map(o=>o.filename);
    assert.deepEqual(await read(),[]);
    const desc=descriptor('retained-before-exit.png');
    device.finish(pid,{notify:false,status:'error',outputs:{2:{images:[desc],text:['one surviving caption']}}});
    const entry=device.history.get(pid),meta=entry.prompt[3],client=meta.client_id;
    entry.status.messages=[[event,{prompt_id:pid}]];
    delete meta.client_id;
    assert.deepEqual(await read(),[],'old or foreign evidence without both owner markers cannot add new failure assets');
    meta.client_id=client;
    entry.status.messages=[[event,{prompt_id:'unrelated-prompt'}]];
    assert.deepEqual(await read(),[],'conflicting prompt identity in a terminal message');
    entry.status={status_str:'success',completed:true,messages:[['execution_success',{prompt_id:pid}]]};
    assert.deepEqual(await read(),[],'a different terminal outcome cannot enrich the recorded failure');
    entry.status={status_str:'error',completed:false,messages:[[event,{prompt_id:pid}]]};
    assert.deepEqual(await read(),[desc.filename]);
    await restart();
    const before=device.requests.length;
    assert.deepEqual(await read(),[desc.filename]);
    assert.equal((await call('get_job',{jobId:id,textView:{nodeId:'2'}})).textView.text,'one surviving caption');
    const observed=(await call('get_job',{jobId:id})).job;
    assert.equal(observed.status,outcome);assert.equal(observed.error,terminal.error);
    assert.equal(device.requests.length,before,'a checked terminal record and text are local reads');
    assert.equal(device.posts.length,1);
  });
}
test('an ordinary scoped HTTP rejection has no execution outputs to poll',async t=>{
  const {device,call,run}=await scoped(t,{badPrompt:true});
  const job=await run('rejected');
  assert.equal(job.status,'failed');
  const before=device.requests.length;
  assert.deepEqual((await call('get_outputs',{jobId:job.id})).outputs,[]);
  assert.equal(device.requests.length,before);
});

// The original device may publish an incomplete or internally inconsistent
// record. Neither its text nor its files may become durable evidence until
// the record is coherent. A later explicit read must remain possible.
test('scoped history with competing terminal signals cannot publish media, text or a terminal state', async t=>{
  const {device,call,run,restart}=await scoped(t);
  const job=await run('mixed-history'), pid=job.promptId;
  const expected=descriptor('verified-after-correction.png');
  const event=kind=>[kind,{prompt_id:pid}];
  const conflicts=[
    {status_str:'success',completed:false,messages:[]},
    {status_str:'error',completed:true,messages:[]},
    {status_str:'error',completed:false,messages:[event('execution_error'),event('execution_interrupted')]},
    {status_str:'error',completed:false,messages:[event('execution_success')]},
  ];
  device.finish(pid,{notify:false,outputs:{2:{images:[descriptor('unverified.png')],text:['not attributable']}}});
  const row=device.history.get(pid);
  const recheck=async()=>{
    // A real WS progress observation reactivates the job. Unknown records
    // alone deliberately do not trigger an unbounded history poll per connect.
    device.event(pid,'executing',{node:'2'});
    await until(async()=>(await call('get_job',{jobId:job.id})).job.status==='running');
    const reads=device.requests.filter(x=>x==='GET /history/'+pid).length;
    await call('connect',{url:device.base});
    assert.ok(device.requests.filter(x=>x==='GET /history/'+pid).length>reads);
  };
  for(const status of conflicts){
    row.status=status;
    await recheck();
    const view=(await call('get_job',{jobId:job.id})).job;
    assert.equal(view.status,'unknown',JSON.stringify(status));
    assert.deepEqual(view.outputs,[]);
    assert.equal((await call('get_job',{jobId:job.id,textView:{}})).textView.total,0);
  }
  // Explicitly supplied empty identity values are contradictory, unlike
  // genuinely absent optional markers in accepted older device records.
  row.status={status_str:'success',completed:true,messages:[event('execution_success')]};
  for(const [target,key] of [[row.prompt,1],[row.prompt[3],'client_id'],[row.prompt[3],'agy_comfyui_job_id']]){
    const original=target[key];target[key]='';
    await recheck();
    assert.deepEqual((await call('get_job',{jobId:job.id})).job.outputs,[]);
    target[key]=original;
  }
  row.outputs={2:{images:[expected],text:['verified']}};
  await recheck();
  const recovered=(await call('get_job',{jobId:job.id})).job;
  assert.equal(recovered.status,'succeeded');assert.deepEqual(recovered.outputs.map(x=>x.filename),[expected.filename]);
  await restart();
  assert.equal((await call('get_job',{jobId:job.id,textView:{nodeId:'2'}})).textView.text,'verified');
  assert.equal(device.posts.length,1);
});

test('scoped terminal enrichment does not seal a contradictory cancel/error map',async t=>{
  const {device,call,run}=await scoped(t);
  const job=await run('mixed-terminal-enrichment'),pid=job.promptId;
  device.event(pid,'execution_interrupted');
  assert.equal((await call('wait_job',{jobId:job.id,timeoutMs:2000})).job.status,'cancelled');
  device.finish(pid,{notify:false,status:'error',outputs:{2:{images:[descriptor('unverified.png')],text:['wrong']}}});
  const row=device.history.get(pid);
  row.status.messages=[['execution_error',{prompt_id:pid}],['execution_interrupted',{prompt_id:pid}]];
  const read=async()=>(await call('get_outputs',{jobId:job.id})).outputs.map(x=>x.filename);
  assert.deepEqual(await read(),[]);
  row.status.messages.shift();row.outputs={2:{images:[descriptor('read-later.png')],text:['earlier output']}};
  assert.deepEqual(await read(),['read-later.png']);
  assert.equal((await call('get_job',{jobId:job.id,textView:{nodeId:'2'}})).textView.text,'earlier output');
  assert.equal((await call('get_job',{jobId:job.id})).job.status,'cancelled');assert.equal(device.posts.length,1);
});
