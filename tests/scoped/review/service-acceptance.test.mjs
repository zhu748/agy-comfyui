import { publishedTool, executable } from '../integrated-map.mjs';
// Independent, normal user workflows against the actual installed entrypoints.
// No real host, model, image, `agentapi`, network service or personal config is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock, until, snooze } from '../engine/mock.mjs';

const source = fileURLToPath(new URL('../../../', import.meta.url));
const bundle = process.env.AGY_BUNDLE_DIR || source;
const dist = n => executable(bundle,n);
const workflow = JSON.parse(await readFile(path.join(bundle,'examples','01-local-smoke.api.json'),'utf8'));
const info = {
  EmptyImage: {
    input:{required:{width:['INT',{min:1,max:8192}],height:['INT',{min:1,max:8192}],batch_size:['INT',{min:1,max:64}],color:['INT',{min:0,max:16777215}]}},
    output:['IMAGE'],output_node:false,python_module:'nodes'
  },
  SaveImage: {input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'}
};
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r});return {promise,resolve};}
function env(home){
  const safe=Object.fromEntries(['PATH','Path','SystemRoot','ComSpec','TMP','TEMP','TMPDIR'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  return {...safe,HOME:home,USERPROFILE:home,LOCALAPPDATA:home,XDG_DATA_HOME:home,AGY_COMFY_HOME:path.join(home,'data')};
}
async function fixture(t, options={}){
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-independent-accept-'));
  const e=env(home),m=await mock({objectInfo:info,...options});
  let c, transport, side; const extras=[], clients=[];
  async function freshClient(){
    c=new Client({name:'independent-release-acceptance',version:'1'},{capabilities:{}});
    transport=new StdioClientTransport({command:process.execPath,args:[dist('server')],env:e,stderr:'pipe'});
    clients.push(c); await c.connect(transport);
  }
  t.after(async()=>{
    if(side&&side.exitCode===null&&side.signalCode===null){
      const closed=once(side,'exit');side.kill();await closed;
    }
    await Promise.allSettled(clients.map(client=>client.close()));for(const mock of extras)await mock.stop();await m.stop();
    await rm(home,{recursive:true,force:true});
  });
  await freshClient();
  async function raw(k,a={},options){
    return c.callTool({name:publishedTool(k),arguments:a},undefined,options);
  }
  async function call(k,a={},options){
    const r=await raw(k,a,options);if(r.isError)throw Error(k+': '+r.content[0].text);return r.structuredContent;
  }
  const {sessionKey}=await call('open_session');
  const use=(k,a={},opts)=>call(k,{sessionKey,...a},opts);
  await use('connect',{url:m.base});
  const {workflow:w}=await use('import_workflow',{name:'本地回归色卡',graph:workflow});
  const begin=async (key,opts={})=>(await use('run_workflow',{workflowId:w.id,mode:'async',idempotencyKey:key,...opts})).job;
  const config=(...args)=>{
    const p=spawnSync(process.execPath,[dist('configure'),'--session',sessionKey,...args],{env:e,encoding:'utf8'});
    assert.equal(p.status,0,p.stderr);return JSON.parse(p.stdout);
  };
  async function sidecar(project){
    const bin=path.join(home,'fake-host');await mkdir(bin,{recursive:true});
    const logfile=path.join(bin,'deliveries.jsonl');
    const stub="const m=process.argv.find(x=>x.startsWith('ComfyUI 本地任务 '))||'';const id=m.match(/ComfyUI 本地任务 ([A-Za-z0-9_-]+)/)?.[1];if(!id)process.exitCode=2;else require('node:fs').appendFileSync(process.env.AGY_REVIEW_LOG,JSON.stringify({id})+'\\n');";
    if(process.platform==='win32'){
      // Use an ordinary local Node exe as an inert receiver, never host's agentapi.
      await copyFile(process.execPath,path.join(bin,'agentapi.exe'));
      await writeFile(path.join(bin,'new-conversation'),stub);
      await writeFile(path.join(bin,'send-message'),stub);
    }else{
      await writeFile(path.join(bin,'agentapi'),'#!/usr/bin/env node\n'+stub+'\n',{mode:0o700});
    }
    const cfg=path.join(bin,'config.json');
    await writeFile(cfg,JSON.stringify({sidecars:{'agy-comfyui/comfyui-watcher':{enabled:true,projectId:project}}}));
    const vars={...e,AGY_REVIEW_LOG:logfile,AGY_COMFY_HOST_CONFIG:cfg,PATH:bin+path.delimiter+path.dirname(process.execPath)};
    delete vars.Path; // one case-insensitive Path key on Windows
    side=spawn(process.execPath,[dist('sidecar')],{env:vars,cwd:bin,stdio:'ignore',windowsHide:true});
    await until(async()=>(await use('get_settings')).settings.sidecarConnected,23000);
    return async()=>{
      try{return (await readFile(logfile,'utf8')).trim().split('\n').filter(Boolean).map(v=>JSON.parse(v).id)}
      catch(e){if(e.code==='ENOENT')return [];throw e;}
    };
  }
  async function replaceCrashedOwner(){
    const spawnedPid=transport.pid;
    assert.ok(Number.isInteger(spawnedPid)&&spawnedPid>1 && spawnedPid!==process.pid);
    // This comes from the SDK transport we just started in this fixture's temp HOME.
    process.kill(spawnedPid,'SIGKILL');
    await freshClient();
  }
  return {home,e,m,extras,use,begin,config,raw,sidecar,sessionKey,replaceCrashedOwner};
}

test('rejected multi-field settings leave the old Comfy endpoint in force, including for the next real submission',{timeout:20000},async t=>{
  const f=await fixture(t),other=await mock({objectInfo:info});f.extras.push(other);
  // Both destinations are harmless local fixtures. The second field lacks the required
  // operator binding, so the whole update must have no effects.
  const bad=await f.raw('update_settings',{sessionKey:f.sessionKey,baseUrl:other.base,notificationMode:'existing-session'});
  assert.equal(bad.isError,true,'unpermitted notification settings should be rejected');
  const snap=await f.use('snapshot');
  const job=await f.begin('after-rejected-settings');
  const where={reported:snap.settings.baseUrl===f.m.base?'original':'other',socket:snap.connection.baseUrl===f.m.base?'original':'other',originalPosts:f.m.posts.length,otherPosts:other.posts.length};
  assert.deepEqual(where,{reported:'original',socket:'original',originalPosts:1,otherPosts:0});
  f.m.finish(job.promptId);await f.use('wait_job',{jobId:job.id});
});

test('opting into MCP progress does not truncate the terminal results of a normal image batch',{timeout:20000},async t=>{
  const f=await fixture(t);const job=await f.begin('batch-with-progress');const first=deferred();
  const ack=f.use('wait_job',{jobId:job.id,timeoutMs:5000},{onprogress:()=>first.resolve()});
  await Promise.race([first.promise,snooze(2200).then(()=>{throw Error('No initial MCP progress')})]);
  const images=Array.from({length:12},(_,i)=>({type:'output',subfolder:'studio',filename:'card-'+String(i).padStart(2,'0')+'.png'}));
  f.m.finish(job.promptId,{outputs:{'2':{images}}});
  const a=(await ack).job,b=(await f.use('wait_job',{jobId:job.id,timeoutMs:5000})).job;
  assert.equal(a.status,'succeeded');assert.equal(b.outputs.length,12);
  assert.deepEqual(a.outputs.map(o=>o.filename),b.outputs.map(o=>o.filename),'subscribe-to-progress must not silently replace the full result by the 10-item UI summary');
});

test('turning notifications off during slow submit, then on again, never re-arms the intervening job',{timeout:30000},async t=>{
  const submitted=deferred(),allow=deferred();let firstCall=true;
  const f=await fixture(t,{onSubmit:async()=>{if(firstCall){firstCall=false;submitted.resolve();await allow.promise}}});
  const project='fixture-consent';
  f.config('--new-project',project);await f.use('update_settings',{notificationMode:'new-session'});
  const slow=f.begin('slow-notification-consent');
  await submitted.promise;
  try{await f.use('update_settings',{notificationMode:'off'})}finally{allow.resolve()}
  const old=await slow;f.m.finish(old.promptId);await f.use('wait_job',{jobId:old.id,timeoutMs:4000});
  await f.use('update_settings',{notificationMode:'new-session'});
  const delivered=await f.sidecar(project);
  const fresh=await f.begin('current-consent');f.m.finish(fresh.promptId);
  await until(async()=>(await delivered()).includes(fresh.id),10000);
  const ids=await delivered();
  assert.deepEqual({old:ids.filter(id=>id===old.id).length,fresh:ids.filter(id=>id===fresh.id).length},{old:0,fresh:1});
});


test('if the coordinator exits between Comfy accepting POST and sending its acknowledgement, the permitted job is recovered and notified exactly once', {timeout:50000}, async t=>{
  const accepted=deferred(),release=deferred(); let first=true;
  const f=await fixture(t,{onSubmit:async(_state,id)=>{if(first){first=false;accepted.resolve(id);await release.promise;}}});
  const project='fixture-recovery'; f.config('--new-project',project);
  await f.use('update_settings',{notificationMode:'new-session'});
  const original=f.begin('submit-before-owner-exit').then(x=>({x}),error=>({error}));
  const promptId=await accepted.promise;
  const jobId=f.m.posts[0].extra_data.agy_comfyui_job_id;
  try{await f.replaceCrashedOwner()}finally{release.resolve()}
  assert.ok((await original).error,'defunct stdio caller must not manufacture a response');
  f.m.finish(promptId,{notify:false});
  const delivered=await f.sidecar(project);
  await until(async()=>(await f.use('get_job',{jobId})).job.status==='succeeded',15000);
  assert.equal((await f.begin('submit-before-owner-exit')).id,jobId);
  assert.equal(f.m.posts.length,1,'the recovery must use history, not submit the image workflow twice');
  const control=await f.begin('post-restart-control');f.m.finish(control.promptId);
  await until(async()=>(await delivered()).includes(control.id),10000);
  const ids=await delivered();
  assert.deepEqual({recovered:ids.filter(id=>id===jobId).length,control:ids.filter(id=>id===control.id).length},{recovered:1,control:1});
  assert.equal(f.m.posts.length,2); // original + the explicit positive control only
});

test('changing the configured notification target does not carry an old Studio switch over to the new project', {timeout:25000}, async t=>{
  const f=await fixture(t);
  f.config('--new-project','project-before');await f.use('update_settings',{notificationMode:'new-session'});
  f.config('--new-project','project-after'); // only the operator half of the new two-step grant
  const shown=(await f.use('get_settings')).settings.notificationMode;
  const beforeConsent=await f.begin('not-yet-approved-new-target');f.m.finish(beforeConsent.promptId);
  await f.use('wait_job',{jobId:beforeConsent.id,timeoutMs:5000});
  await f.use('update_settings',{notificationMode:'new-session'});const delivered=await f.sidecar('project-after');
  const afterConsent=await f.begin('approved-new-target');f.m.finish(afterConsent.promptId);
  await until(async()=>(await delivered()).includes(afterConsent.id),10000);const ids=await delivered();
  assert.deepEqual({shown,unapproved:ids.filter(id=>id===beforeConsent.id).length,approved:ids.filter(id=>id===afterConsent.id).length},{shown:'off',unapproved:0,approved:1});
});
