import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock, PNG, until } from './scoped/engine/mock.mjs';
import { atomicWriteFile } from '../.test-dist/config/paths.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const bundle = resolve(process.env.AGY_RELIABILITY_BUNDLE ?? process.env.AGY_BUNDLE_DIR ?? root);
const owner = { 'antigravity.google/root_conversation_id': 'run-reliability-owner' };
const node = (required, output, output_node = false, optional = {}) => ({
  input: { required, optional }, output, output_node, python_module: 'nodes',
});
const image = ['IMAGE'], integer = ['INT'], floating = ['FLOAT'], string = ['STRING'];
const baseCatalog = {
  EmptyImage: node({ width: integer, height: integer, batch_size: integer, color: integer }, image),
  SaveImage: node({ images: image, filename_prefix: string }, [], true),
};
const sample = JSON.parse(await readFile(join(root, 'examples/01-local-smoke.api.json'), 'utf8'));

const faultPreload = `
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
const { renameSync, watch } = fs;
const open = fs.promises.open;
fs.promises.open = async function (file, ...args) {
  const handle = await open(file, ...args);
  const dir = process.env.AGY_COMFYUI_DATA_DIR;
  if (file === path.join(dir, 'held-source.png')) {
    const read = handle.read.bind(handle), close = handle.close.bind(handle);
    handle.read = async (...options) => {
      fs.writeFileSync(path.join(dir, 'read-started'), '');
      while (!fs.existsSync(path.join(dir, 'release-read'))) await pause(10);
      return read(...options);
    };
    handle.close = async () => {
      await close();
      fs.writeFileSync(path.join(dir, 'read-closed'), '');
    };
  }
  return handle;
};
fs.renameSync = function (from, to) {
  const marker = path.join(process.env.AGY_COMFYUI_DATA_DIR, 'fail-progress-write');
  const ackMarker = path.join(process.env.AGY_COMFYUI_DATA_DIR, 'fail-ack-write');
  if (to === path.join(process.env.AGY_COMFYUI_DATA_DIR, 'store.json') && fs.existsSync(ackMarker)) {
    const attempts = Number(fs.readFileSync(ackMarker, 'utf8'));
    if (attempts === 1) fs.unlinkSync(ackMarker);
    else fs.writeFileSync(ackMarker, String(attempts - 1));
    throw Object.assign(Error('fixture: acknowledged prompt store write denied'), { code:'EIO' });
  }
  if (to === path.join(process.env.AGY_COMFYUI_DATA_DIR, 'store.json') && fs.existsSync(marker)) {
    const next = JSON.parse(fs.readFileSync(from, 'utf8'));
    if (Object.values(next.jobs).some(job => job.progress?.step === 2)) {
      fs.unlinkSync(marker);
      throw Object.assign(Error('fixture: progress store rename denied'), { code:'EIO' });
    }
  }
  return renameSync(from, to);
};
fs.watch = function (dir, options, listener) {
  const watcher = watch(dir, options, listener);
  const marker = path.join(dir, 'fail-job-watcher');
  if (dir === process.env.AGY_COMFYUI_DATA_DIR && options?.persistent === false && fs.existsSync(marker)) {
    fs.unlinkSync(marker);
    setImmediate(() => watcher.emit('error', Object.assign(Error('fixture: job watcher lost'), { code:'ENOSPC' })));
  }
  return watcher;
};
`;

async function fixture(t, objectInfo, injectFaults = false, mockOptions = {}) {
  const home = await mkdtemp(join(tmpdir(), 'agy-run-reliability-'));
  const sim = await mock({ objectInfo, ...mockOptions });
  const data = join(home, 'device');
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: join(home, 'legacy'),
    AGY_COMFYUI_DATA_DIR: data, AGY_COMFYUI_NATIVE_HOST: '1', AGY_COMFYUI_NO_POINTER: '1',
    AGY_COMFYUI_PREFLIGHT: '1',
  };
  const client = new Client({ name: 'run-reliability', version: '1' });
  t.after(async () => {
    await client.close();
    await sim.stop();
    await rm(home, { recursive:true, force:true });
  });
  let args = [join(bundle, 'dist/mcp-server.mjs')];
  if (injectFaults) {
    const preload = join(home, 'fault-preload.mjs');
    await writeFile(preload, faultPreload);
    args = ['--import', preload, ...args];
  }
  const transport = new StdioClientTransport({ command:process.execPath, args, env, stderr:'pipe' });
  let stderr = '';
  transport.stderr.on('data', data => { stderr += data; });
  await client.connect(transport);
  const call = (name, args, options, meta = owner) => client.callTool(
    { name:'comfyui_' + name, arguments:args, _meta:meta }, undefined, { timeout:15000, ...options },
  );
  ok(await call('connect', { url:sim.base, autoDetect:false }));
  return { client, call, sim, home, data, env, stderr:() => stderr };
}

function ok(reply) {
  assert.ok(!reply.isError, reply.content[0]?.text);
  return reply.structuredContent ?? JSON.parse(reply.content[0].text);
}

test('atomic Windows replacement retries transient sharing errors and preserves the old file on permanent failure', async t=>{
  const directory=await mkdtemp(join(tmpdir(),'agy-atomic-retry-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const file=join(directory,'store.json');
  await writeFile(file,'old');
  const platform=Object.getOwnPropertyDescriptor(process,'platform'),rename=fs.renameSync;
  let attempts=0,persistent=false;
  try {
    Object.defineProperty(process,'platform',{...platform,value:'win32'});
    fs.renameSync=(from,to)=>{
      if(to===file&&(++attempts<=2||persistent))
        throw Object.assign(Error('fixture: Windows sharing violation'),{code:'EPERM'});
      return rename(from,to);
    };
    atomicWriteFile(file,'new');
    assert.equal(attempts,3);
    persistent=true;
    assert.throws(()=>atomicWriteFile(file,'uncommitted'),{code:'EPERM'});
    assert.equal(attempts,12);
  }finally{
    fs.renameSync=rename;
    Object.defineProperty(process,'platform',platform);
  }
  assert.equal(await readFile(file,'utf8'),'new');
  assert.deepEqual(await fs.promises.readdir(directory),['store.json']);
});

test('sync submission survives a progress write failure after POST and still returns the original result', {timeout:25000}, async t => {
  const f = await fixture(t, baseCatalog, true);
  const args = { workflowJson:sample, idempotencyKey:'sync-survives', mode:'sync', waitTimeoutSec:6 };
  const run = f.call('run_workflow', args);
  // Attach a handler immediately so a broken stdio process reports at the assertion below.
  void run.catch(() => {});
  await until(() => f.sim.posts.length === 1);
  const post = f.sim.posts[0];
  await until(() => f.sim.sockets.get(post.client_id)?.readyState === 1);
  const recovery = ok(await f.call('find_submission', { idempotencyKey:args.idempotencyKey }));
  assert.equal(recovery.found,true);
  const marker = join(f.data, 'fail-progress-write');
  await writeFile(marker,'fault');
  f.sim.event(post.id,'progress',{node:'1',value:2,max:5});
  await until(() => !existsSync(marker));
  f.sim.finish(post.id,{outputs:{}});
  assert.equal(ok(await run).job.id, recovery.jobIds[0]);
  assert.match(f.stderr(), /Could not apply WebSocket progress.*fixture: progress store rename denied/);
  assert.equal(ok(await f.call('get_job',{jobId:recovery.jobIds[0]})).job.status,'completed');
  assert.equal(f.sim.posts.length,1);
});

test('an accepted prompt keeps its job ID when both local acknowledgement writes fail', {timeout:25000}, async t => {
  const ack = Promise.withResolvers();
  t.after(() => ack.resolve());
  const f = await fixture(t, baseCatalog, true, { onSubmit: () => ack.promise });
  const run = f.call('run_workflow', { workflowJson:sample,mode:'async' });
  void run.catch(() => {});
  await until(() => f.sim.posts.length === 1);
  await writeFile(join(f.data,'fail-ack-write'),'3');
  ack.resolve();
  const receipt = ok(await run);
  assert.equal(receipt.pendingConfirmation,true);
  assert.match(receipt.job.id,/^job_/);
  assert.match(f.stderr(), /acknowledged prompt store write denied/);
  await until(async () => ok(await f.call('get_job',{jobId:receipt.job.id})).job.submissionStatus === 'accepted', 5000);
  assert.equal(f.sim.posts.length,1);
});

test('the exact-history connection closes when the last waiter leaves', {timeout:15000}, async t => {
  const reading = Promise.withResolvers(), disconnected = Promise.withResolvers();
  let calls = 0;
  const f = await fixture(t, baseCatalog, false, {
    onHistory: async (_id,_req,res) => {
      calls++;
      res.on('close',disconnected.resolve);
      reading.resolve();
      await disconnected.promise;
    },
  });
  const {job} = ok(await f.call('run_workflow',{workflowJson:sample,mode:'async'}));
  const one = new AbortController(), two = new AbortController();
  const first = assert.rejects(f.call('wait_job',{jobId:job.id},{signal:one.signal}));
  const second = assert.rejects(f.call('wait_job',{jobIds:[job.id]},{signal:two.signal}));
  await reading.promise;
  one.abort();
  await first;
  assert.equal(calls,1);
  assert.equal(await Promise.race([disconnected.promise.then(()=>true),new Promise(r=>setTimeout(()=>r(false),75))]),false);
  two.abort();
  await second;
  assert.equal(await Promise.race([disconnected.promise.then(()=>true),new Promise(r=>setTimeout(()=>r(false),1500))]),true);
  assert.equal(ok(await f.call('get_job',{jobId:job.id})).job.status,'queued');
  assert.equal(f.sim.posts.length,1);
});

test('canceling a local media read closes the file and never uploads it', {timeout:15000}, async t => {
  const f=await fixture(t,baseCatalog,true);
  const source=join(f.data,'held-source.png');
  await writeFile(source,PNG);
  const request=new AbortController();
  const canceled=assert.rejects(f.call('upload_media',{filePath:source},{signal:request.signal}));
  await until(()=>existsSync(join(f.data,'read-started')));
  assert.ok((await f.client.listTools()).tools.length>0,'MCP remains responsive during disk reads');
  request.abort();
  await canceled;
  await writeFile(join(f.data,'release-read'),'');
  await until(()=>existsSync(join(f.data,'read-closed')));
  assert.equal(f.sim.uploads.length,0);
});

test('three overrides, filesystem watcher failure, and one ordered wait with mixed outcomes', {timeout:25000}, async t => {
  const f = await fixture(t,baseCatalog,true);
  const run = ok(await f.call('run_workflow', {
    workflowJson:sample, mode:'async', idempotencyKey:'three-sweeps',
    paramOverrides:[{width:64},{width:72},{width:80}],
  }));
  const {jobIds} = run;
  assert.equal(jobIds.length,3);
  assert.deepEqual(f.sim.posts.map(post=>post.prompt['1'].inputs.width),[64,72,80]);
  const initial = ok(await f.call('watch_job',{jobId:jobIds[0],waitMs:0}));
  const marker = join(f.data,'fail-job-watcher');
  await writeFile(marker,'fault');
  const watch = f.call('watch_job',{jobId:jobIds[0],afterRevision:initial.revision,waitMs:1500});
  void watch.catch(() => {});
  await until(() => !existsSync(marker));
  const [first,middle,last] = f.sim.posts;
  f.sim.event(first.id,'progress',{node:'1',value:3,max:5});
  assert.equal(ok(await watch).job.id,jobIds[0]);
  assert.match(f.stderr(), /Directory watcher unavailable.*fixture: job watcher lost/);

  const foreign = await f.call('wait_job',{jobIds,timeoutSec:0.05},undefined,{'antigravity.google/root_conversation_id':'other-owner'});
  assert.equal(foreign.isError,true);
  assert.equal((await f.call('wait_job',{jobIds:[jobIds[0],jobIds[0]],timeoutSec:0.05})).isError,true);
  assert.equal((await f.call('wait_job',{jobId:jobIds[0],jobIds,timeoutSec:0.05})).isError,true);
  const partial = ok(await f.call('wait_job',{jobIds,timeoutSec:0.1}));
  assert.equal(partial.timedOut,true);
  assert.equal(partial.allTerminal,false);

  const waited = f.call('wait_job',{jobIds,timeoutSec:5});
  let resolved = false;
  void waited.then(()=>{resolved=true;},()=>{});
  f.sim.finish(last.id,{outputs:{}});
  await until(async () => ok(await f.call('get_job',{jobId:jobIds[2]})).job.status==='completed');
  assert.equal(resolved,false);
  f.sim.finish(first.id,{outputs:{}});
  f.sim.finish(middle.id,{outputs:{},status:'error'});
  const result = ok(await waited);
  assert.equal(result.timedOut,false);
  assert.equal(result.allTerminal,true);
  assert.equal(result.allCompleted,false);
  assert.deepEqual(result.jobs.map(({id,status})=>[id,status]),jobIds.map((id,i)=>[id,i===1?'failed':'completed']));
  const store=JSON.parse(await readFile(join(f.data,'store.json'),'utf8'));
  assert.equal(store.pendingWakeups.length,0);
  assert.ok(jobIds.every(id=>store.jobs[id].notifiedAgent));
  assert.equal(f.sim.posts.length,3);
});

test('exact foreground reads acknowledge terminal tasks without consuming unrelated reminders', {timeout:15000}, async t => {
  const f=await fixture(t,baseCatalog);
  const {jobIds}=ok(await f.call('run_workflow',{workflowJson:sample,mode:'async',batchCount:3}));
  const [statusJob,outputJob,remainingJob]=jobIds;
  for(const post of f.sim.posts) f.sim.finish(post.id,{outputs:{}});
  const snapshot=async()=>JSON.parse(await readFile(join(f.data,'store.json'),'utf8'));
  await until(async()=> (await snapshot()).pendingWakeups.length===3);
  const pending=async()=> (await snapshot()).pendingWakeups.map(wakeup=>wakeup.jobId).sort();
  ok(await f.call('watch_job',{jobIds,waitMs:0}));
  ok(await f.call('get_outputs',{includeImageBlocks:false}));
  assert.equal((await f.call('get_job',{jobId:statusJob},undefined,
    {'antigravity.google/root_conversation_id':'other-owner'})).isError,true);
  assert.deepEqual(await pending(),[...jobIds].sort());

  const status=ok(await f.call('get_job',{jobId:statusJob}));
  const outputs=ok(await f.call('get_outputs',{jobId:outputJob,includeImageBlocks:false}));
  assert.equal(status.job.status,'completed');
  assert.equal(outputs.jobId,outputJob);
  assert.equal(outputs.jobStatus,'completed');
  assert.deepEqual(await pending(),[remainingJob]);
  const store=await snapshot();
  assert.equal(store.jobs[statusJob].notifiedAgent,true);
  assert.equal(store.jobs[outputJob].notifiedAgent,true);
  assert.notEqual(store.jobs[remainingJob].notifiedAgent,true);
});

test('raw region-repair template discovers and uploads both local inputs, with device-only storage and exact output path', {timeout:25000}, async t => {
  const namedInputs=Array.from({length:60},(_,index)=>`fixture-${index}.png`);
  const catalog = {
    ...baseCatalog,
    LoadImage: node({image:[namedInputs]},image),
    LoadImageMask: node({image:[namedInputs],channel:[['red']]},['MASK']),
    ImageCrop: node({image,width:integer,height:integer,x:integer,y:integer},image),
    ImageScale: node({image,width:integer,height:integer,upscale_method:[['lanczos']],crop:[['disabled']]},image),
    ImageScaleBy: node({image,upscale_method:[['lanczos']],scale_by:floating},image),
    CheckpointLoaderSimple: node({ckpt_name:[['fixture.safetensors']]},['MODEL','CLIP','VAE']),
    CLIPTextEncode: node({clip:['CLIP'],text:string},['CONDITIONING']),
    VAEEncode: node({pixels:image,vae:['VAE']},['LATENT']),
    KSampler: node({
      model:['MODEL'],seed:integer,steps:integer,cfg:floating,sampler_name:[['euler']],scheduler:[['normal']],
      positive:['CONDITIONING'],negative:['CONDITIONING'],latent_image:['LATENT'],denoise:floating,
    },['LATENT']),
    VAEDecode: node({samples:['LATENT'],vae:['VAE']},image),
    ImageCompositeMasked: node({destination:image,source:image,x:integer,y:integer,resize_source:['BOOLEAN']},image,false,{mask:['MASK']}),
  };
  const f = await fixture(t,catalog);
  const cli = join(bundle,'dist/scoped/configure.mjs');
  const outputDir = join(f.home,'comfy-output');
  const folder = 'project/final';
  await mkdir(join(outputDir,folder),{recursive:true});
  await promisify(execFile)(process.execPath,[cli,'--output-dir',outputDir],{env:f.env});
  await promisify(execFile)(process.execPath,[cli,'--archive-outputs','device'],{env:f.env});
  const workflowJson = JSON.parse(await readFile(join(root,'examples/06-local-region-repair.api.json'),'utf8'));
  const installed=structuredClone(workflowJson);
  installed['1'].inputs.image=namedInputs[0];
  installed['11'].inputs.image=namedInputs[1];
  installed['4'].inputs.ckpt_name='fixture.safetensors';
  const imported=ok(await f.call('import_workflow',{workflowJson:installed,name:'Region coordinates'}));
  const coordinates=imported.workflow.params.filter(param=>['2.x','2.y','12.x','12.y'].includes(param.key));
  assert.deepEqual(new Set(coordinates.map(param=>param.key)),new Set(['2.x','2.y','12.x','12.y']));
  for(const param of coordinates)assert.deepEqual([param.valueType,param.min,param.step],['integer',0,1]);
  const previews=imported.workflow.params.filter(param=>param.loadAreaSlot);
  assert.equal(previews.length,2);
  assert.ok(previews.every(param=>param.choicesTruncated&&param.choicesCount===60&&param.choices.length<=8));
  assert.ok(!JSON.stringify(imported).includes(namedInputs.at(-1)));
  assert.ok((await f.call('get_queue',{toolSummary:'Check queue'})).content.length);
  assert.equal((await f.call('get_queue',{unexpectedArgument:true})).isError,true);
  const source = join(f.data,'source.png'), mask = join(f.data,'soft-mask.png');
  await writeFile(source,PNG);
  await writeFile(mask,await readFile(join(root,'examples/06-region-mask.png')));
  const params = {'4.ckpt_name':'fixture.safetensors','2.x':64,'12.x':64,'13.filename_prefix':'project/final/piece','14.scale_by':2};
  const loadArea = {'1.image':source,'11.image':mask};
  const requested = {workflowJson,params,loadArea};
  const outside=join(f.home,'ungranted.png');
  await writeFile(outside,PNG);
  const denied=ok(await f.call('validate_workflow',{...requested,loadArea:{...loadArea,'1.image':outside},includePlan:true}));
  assert.equal(denied.issues[0].code,'INVALID_LOAD_AREA');
  assert.match(denied.nextStep,/ComfyUI input.*Studio/);
  assert.match(denied.nextStep,/outputs\/<jobId>\/.*mask\.png.*comfyui_upload_media/);
  const quoted=ok(await f.call('validate_workflow',{...requested,params:{...params,'"12.x"':64}}));
  assert.equal(quoted.issues[0].code,'INVALID_OVERRIDE');
  assert.match(quoted.issues[0].message,/\{"12.x":64\}/);

  const direct={workflowJson:installed,params,outputNodes:['13']};
  const before=ok(await f.call('validate_workflow',{...direct,includePlan:true}));
  assert.ok(before.executionPlan.planRevision);
  namedInputs.reverse();
  namedInputs.push('unrelated.png');
  const after=ok(await f.call('validate_workflow',{...direct,includePlan:true}));
  assert.equal(after.executionPlan.planRevision,before.executionPlan.planRevision);
  const reviewed={...direct,expectedPlanRevision:before.executionPlan.planRevision,mode:'async'};
  const selectedMask=installed['11'].inputs.image;
  namedInputs.splice(namedInputs.indexOf(selectedMask),1);
  const missingMask=await f.call('run_workflow',reviewed);
  assert.equal(missingMask.isError,true);
  assert.match(missingMask.content[0].text,/11.*image/);
  namedInputs.push(selectedMask);
  const channels=catalog.LoadImageMask.input.required.channel[0];
  channels.push('alpha');
  const changedChannel=await f.call('run_workflow',reviewed);
  assert.equal(changedChannel.isError,true);
  assert.match(changedChannel.content[0].text,/WORKFLOW_PLAN_CHANGED/);
  channels.pop();
  assert.equal(f.sim.posts.length,0);

  const plan = ok(await f.call('validate_workflow',{...requested,includePlan:true,outputNodes:['13']}));
  assert.equal(plan.valid,true,JSON.stringify(plan.issues));
  assert.deepEqual(plan.executionPlan.mediaSlots.map(slot=>[slot.input,slot.inOutputBranch]),[['1.image',true],['11.image',true]]);
  assert.equal(f.sim.uploads.length,0);
  const outputNodes = ['13'];
  const result = ok(await f.call('run_workflow',{
    ...requested,outputNodes,expectedPlanRevision:plan.executionPlan.planRevision,
    expectedComfyUrl:plan.executionPlan.comfyUrl,mode:'async',
  }));
  assert.equal(f.sim.uploads.length,2);
  const post = f.sim.posts[0];
  assert.match(post.prompt['1'].inputs.image,/source\.png$/);
  assert.match(post.prompt['11'].inputs.image,/soft-mask\.png$/);
  assert.equal(post.prompt['13'].inputs.filename_prefix,params['13.filename_prefix']);
  assert.equal(post.prompt['14'].inputs.scale_by,2);
  assert.deepEqual(post.prompt['2'].inputs.image,['14',0]);
  assert.deepEqual(post.prompt['12'].inputs.destination,['14',0]);

  await writeFile(join(outputDir,folder,'piece_00001_.png'),PNG);
  f.sim.finish(post.id,{outputs:{13:{images:[{filename:'piece_00001_.png',subfolder:folder,type:'output'}]}}});
  const done = ok(await f.call('wait_job',{jobId:result.job.id,timeoutSec:5}));
  assert.equal(done.job.status,'completed');
  const [output] = done.job.outputs;
  assert.equal(output.localPath,undefined);
  assert.equal(existsSync(join(f.data,'outputs',done.job.id)),false);
  assert.equal(f.sim.requests.filter(line=>line==='GET /view').length,0);
  const resolved = ok(await f.call('output_path',{jobId:done.job.id,outputId:output.id}));
  assert.equal(resolved.path,join(outputDir,folder,'piece_00001_.png'));
  const viewCount=()=>f.sim.requests.filter(line=>line==='GET /view').length;
  for (const selection of [{jobId:done.job.id},{includeImageBlocks:true},{jobId:done.job.id,includeImageBlocks:false}]) {
    const list=await f.call('get_outputs',selection);
    assert.equal(ok(list).outputs[0].outputId,output.id);
    assert.equal(list.content.some(block=>block.type==='image'),false);
    assert.equal(viewCount(),0,'catalog browsing and metadata reads make no device media requests');
  }
  const exact = await f.call('get_outputs',{jobId:done.job.id,includeImageBlocks:true});
  assert.equal(ok(exact).outputs[0].outputId,output.id);
  assert.equal(exact.content[1]?.data,PNG.toString('base64'));
  assert.equal(viewCount(),1);
  const history=f.sim.history.get(post.id);
  const [number,pid,prompt,extraData,outputs]=history.prompt;
  f.sim.history.set(post.id,{...history,prompt:[number,pid,prompt,{...extraData,agy_job_id:'foreign'},outputs]});
  const mismatched=await f.call('get_outputs',{jobId:done.job.id,includeImageBlocks:true});
  assert.equal(ok(mismatched).inlineImageUnavailable,true);
  assert.equal(mismatched.content.some(block=>block.type==='image'),false);
  assert.equal(viewCount(),1,'matching filenames alone never authorize a device read');
  f.sim.history.set(post.id,history);
  const imageReply = ok(await f.call('get_media',{jobId:done.job.id,outputId:output.id}));
  assert.ok(Buffer.from(imageReply.data,'base64').equals(PNG));
  const directRun=ok(await f.call('run_workflow',reviewed));
  assert.equal(directRun.submitted,true);
  assert.equal(f.sim.posts[1].prompt['11'].inputs.image,selectedMask);
  assert.equal(f.sim.uploads.length,2);
});

test('a staged image plan survives unrelated input additions after its upload', {timeout:15000}, async t => {
  const files=['already-present.png'];
  const uploadedName='device-renamed.png';
  const f=await fixture(t,{...baseCatalog,LoadImage:node({image:[files]},image)},false,{
    uploadName:uploadedName,onUpload:()=>{files.push(uploadedName);},
  });
  const source=join(f.data,'local-source.png');
  await writeFile(source,PNG);
  const options={workflowJson:{
    '1':{class_type:'LoadImage',inputs:{image:'placeholder.png'}},
    '2':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'staged-input'}},
  },loadArea:{'1.image':source},startPaused:true};
  const checked=ok(await f.call('validate_workflow',{...options,includePlan:true}));
  assert.ok(checked.executionPlan.planRevision);
  const {batch}=ok(await f.call('run_workflow',{...options,mode:'async',idempotencyKey:'staged-image',
    expectedPlanRevision:checked.executionPlan.planRevision}));
  assert.equal(batch.entries[0].status,'staged');
  assert.equal(f.sim.uploads.length,1);
  assert.equal(f.sim.posts.length,0);
  files.unshift('new-unrelated.png');
  ok(await f.call('batch_control',{action:'resume',batchId:batch.id}));
  await until(()=>f.sim.posts.length===1,6000);
  assert.equal(f.sim.posts[0].prompt['1'].inputs.image,uploadedName);
});

test('the same local file uploads once and conflicting upload references never submit a prompt', {timeout:15000}, async t => {
  const f=await fixture(t,{...baseCatalog,LoadImage:node({image:[[]]},image)},false,{uploadName:'ambiguous.png'});
  const a=join(f.data,'source.png'), b=join(f.data,'patch.png');
  await writeFile(a,PNG);
  await writeFile(b,await readFile(join(root,'examples/06-region-mask.png')));
  const workflowJson={
    '1':{class_type:'LoadImage',inputs:{image:'placeholder.png'}},
    '2':{class_type:'LoadImage',inputs:{image:'placeholder.png'}},
    '3':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'a'}},
    '4':{class_type:'SaveImage',inputs:{images:['2',0],filename_prefix:'b'}},
  };
  const rejected=await f.call('run_workflow',{workflowJson,loadArea:{'1.image':a,'2.image':b},mode:'async'});
  assert.equal(rejected.isError,true);
  const failure=JSON.parse(rejected.content[0].text);
  assert.equal(failure.code,'LOAD_AREA_REFERENCE_CONFLICT');
  assert.equal(failure.submitted,false);
  assert.equal(f.sim.uploads.length,2);
  assert.equal(f.sim.posts.length,0);
  const receipt=ok(await f.call('run_workflow',{workflowJson,loadArea:{'1.image':a,'2.image':a},mode:'async'}));
  assert.equal(receipt.submitted,true);
  assert.equal(f.sim.uploads.length,3);
  assert.equal(f.sim.posts.length,1);
});
