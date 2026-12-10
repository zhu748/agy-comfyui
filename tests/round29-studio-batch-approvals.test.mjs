import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root=process.env.AGY_TEST_PLUGIN_ROOT || process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../',import.meta.url));
let executable;
for(const path of [process.env.AGY_CHROMIUM,chromium.executablePath(),'/usr/bin/chromium'].filter(Boolean)){
  try {
    await access(path);
    if(process.platform==='win32' || spawnSync(path,['--version'],{timeout:4000}).status===0){executable=path;break;}
  } catch {}
}
const opts={timeout:25000,skip:!executable && 'No Chromium (set AGY_CHROMIUM)'};
const batchId='batch_'+'a'.repeat(32);
const recordedBatchId='batch_'+'b'.repeat(32);
const jobs=['1','2','3'].map(ch=>'job_'+ch.repeat(32));
const rows=(statuses,more={})=>({id:batchId,name:'Source batch',createdAt:'2026-01-01',paused:false,canceled:false,
  waitingForDevice:false,entries:statuses.map((status,index)=>({jobId:jobs[index],status})),...more});
const reply=structuredContent=>({structuredContent});
const button=(f,name)=>f.getByRole('button',{name,exact:true});
const confirmRetry='确认重跑失败项', retry='重跑失败项';
const cancel='取消批次', confirmCancel='确认取消批次';
const lookup='找回原重跑批次';

async function fixture(t, scene, handle){
  const html=await readFile(join(root,'dist/ui/studio.html'),'utf8');
  const bridge=await readFile(new URL('./ui/pipeline-host.mjs',import.meta.url),'utf8');
  const server=createServer((req,res)=>{
    res.setHeader('content-type',req.url==='/bridge'?'text/javascript':'text/html; charset=utf-8');
    res.end(req.url==='/bridge'?bridge:req.url==='/studio'?html:
      '<!doctype html><iframe sandbox="allow-scripts" style="width:100%;height:95vh"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const browser=await chromium.launch({headless:true,executablePath:executable});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1000,height:850}});
  page.setDefaultTimeout(6000);
  const errors=[],calls=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.exposeFunction('initialScene',()=>reply({initialTab:'queue'}));
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('proxyTool',(_id,{name,arguments:args})=>{
    if(name==='comfyui_ui_state'){
      const value=scene();
      return reply({ws:{connected:true},settings:{language:'zh-CN',comfyUrl:'http://127.0.0.1:8188'},
        jobs:[],assets:[],workflows:[],logs:[],batches:Array.isArray(value)?value:[value]});
    }
    calls.push([name,args]);
    return handle(name,args);
  });
  await page.goto('http://127.0.0.1:'+server.address().port);
  const f=page.frameLocator('iframe');
  const refresh=()=>page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
    jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[{type:'text',text:'{}'}]},
  },'*'));
  return {f,calls,errors,refresh};
}

test('batch confirmation cannot survive a tab return or a same-count change of failed jobs',opts,async t=>{
  let batch=rows(['failed','completed','staged']);
  const {f,calls,errors,refresh}=await fixture(t,()=>batch,(name,args)=>{
    assert.equal(name,'comfyui_batch_control');
    assert.equal(args.action,'retry_failed');
    return reply({batch:{id:recordedBatchId}});
  });
  await button(f,cancel).click();
  await button(f,confirmCancel).waitFor();
  const tabs=f.locator('.tab-btn');
  await tabs.nth(2).click();
  await tabs.nth(0).click();
  await f.getByText('Source batch',{exact:true}).waitFor();
  assert.equal(await button(f,confirmCancel).count(),0);
  assert.deepEqual(calls,[]);

  await button(f,retry).click();
  await button(f,confirmRetry).waitFor();
  batch=rows(['completed','failed','staged'],{name:'Changed membership'});
  await refresh();
  await f.getByText('Changed membership',{exact:true}).waitFor();
  assert.equal(await button(f,confirmRetry).count(),0);
  await button(f,retry).click();
  await button(f,confirmRetry).waitFor();
  assert.deepEqual(calls,[],'a new target requires a new explicit confirmation');
  await button(f,confirmRetry).click();
  await f.getByText('已核实重跑批次：'+recordedBatchId,{exact:true}).waitFor();
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0][1],{action:'retry_failed',batchId,confirm:true,idempotencyKey:calls[0][1].idempotencyKey,expectedFailedJobIds:[jobs[1]]});
  assert.ok(calls[0][1].idempotencyKey);
  assert.deepEqual(errors,[]);
});

test('pause cannot mint a new key for a previously unacknowledged batch retry',opts,async t=>{
  let batch=rows(['failed','staged']);
  const {f,calls,errors}=await fixture(t,()=>batch,(_name,args)=>{
    if(args.action==='pause'){
      batch={...batch,paused:true};
      return reply({batch});
    }
    return reply({pendingConfirmation:true,batchId:recordedBatchId});
  });
  await button(f,retry).click();
  await button(f,confirmRetry).click();
  await f.getByText('重跑批次仍待核对，已保留原提交键。',{exact:true}).waitFor();
  await button(f,'暂停提交').click();
  await button(f,'恢复提交').waitFor();
  await button(f,retry).click();
  await button(f,confirmRetry).click();
  await t.waitFor(()=>assert.equal(calls.length,3));
  assert.ok(calls[0][1].idempotencyKey);
  assert.equal(calls[2][1].idempotencyKey,calls[0][1].idempotencyKey,'the earlier retry must not be turned into a new write');
  assert.deepEqual(errors,[]);
});

test('a confirmed batch retry waiting for an RPC slot is not dispatched after leaving its Queue visit',opts,async t=>{
  const release=Promise.withResolvers();
  t.after(()=>release.resolve());
  const batches=[
    rows(['failed']),
    ...['c','d','e'].map(ch=>rows(['staged'],{id:'batch_'+ch.repeat(32),name:'Blocking batch '+ch})),
  ];
  const {f,calls,errors}=await fixture(t,()=>batches,async (_name,args)=>{
    if(args.action==='pause'){
      await release.promise;
      return reply({batch:{id:args.batchId,paused:true}});
    }
    return reply({batch:{id:recordedBatchId}});
  });
  await button(f,retry).click();
  for(const ch of ['c','d','e']){
    const card=f.locator('.batch-card').filter({has:f.getByText('Blocking batch '+ch,{exact:true})});
    await button(card,'暂停提交').click();
  }
  await t.waitFor(()=>assert.equal(calls.filter(([,args])=>args.action==='pause').length,3));
  await button(f,confirmRetry).click();
  assert.deepEqual(calls.map(([,args])=>args.action),['pause','pause','pause'],'the retry must still be waiting for a slot');
  await f.locator('.tab-btn').nth(2).click();
  await f.locator('.tab-btn').nth(0).click();
  release.resolve();
  await t.waitFor(async()=>assert.equal(await button(f,retry).isEnabled(),true));
  assert.deepEqual(calls.map(([,args])=>args.action),['pause','pause','pause']);
  assert.equal(await button(f,lookup).count(),0,'no key was dispatched');
  assert.deepEqual(errors,[]);
});

test('unconfirmed batch retry survives pause, uses read-only original-key recovery, then clears on recorded batch evidence',opts,async t=>{
  let batch=rows(['failed','completed','staged']), lookups=0;
  const {f,calls,errors}=await fixture(t,()=>batch,(name,args)=>{
    if(name==='comfyui_find_submission'){
      if(++lookups===1)return reply({found:true,pendingConfirmation:true,jobIds:[jobs[0]]});
      return reply({found:true,batch:{id:recordedBatchId}});
    }
    assert.equal(name,'comfyui_batch_control');
    if(args.action==='retry_failed')return reply({pendingConfirmation:true,batchId:recordedBatchId});
    assert.equal(args.action,'pause');
    batch={...batch,paused:true};
    return reply({batch});
  });
  await button(f,retry).click();
  await button(f,confirmRetry).click();
  const stillUnconfirmed=f.getByText('重跑批次仍待核对，已保留原提交键。',{exact:true});
  await stillUnconfirmed.waitFor();
  const key=calls[0][1].idempotencyKey;
  await f.getByText(key,{exact:true}).waitFor();
  await button(f,'暂停提交').click();
  await button(f,'恢复提交').waitFor();
  await button(f,lookup).click();
  await stillUnconfirmed.waitFor();
  await f.getByText(key,{exact:true}).waitFor();
  await button(f,retry).click();
  await button(f,confirmRetry).click();
  await t.waitFor(()=>assert.equal(calls.filter(([,args])=>args.action==='retry_failed').length,2));
  await button(f,lookup).click();
  await f.getByText('已核实重跑批次：'+recordedBatchId,{exact:true}).waitFor();
  assert.equal(await button(f,lookup).count(),0);
  assert.deepEqual(calls,[
    ['comfyui_batch_control',{action:'retry_failed',batchId,confirm:true,idempotencyKey:key,expectedFailedJobIds:[jobs[0]]}],
    ['comfyui_batch_control',{action:'pause',batchId}],
    ['comfyui_find_submission',{idempotencyKey:key}],
    ['comfyui_batch_control',{action:'retry_failed',batchId,confirm:true,idempotencyKey:key,expectedFailedJobIds:[jobs[0]]}],
    ['comfyui_find_submission',{idempotencyKey:key}],
  ]);
  assert.deepEqual(errors,[]);
});

test('a failed-job set conflict is a verified no-write and requires a fresh target confirmation',opts,async t=>{
  let batch=rows(['failed','completed','staged']),attempts=0;
  const {f,calls,errors}=await fixture(t,()=>batch,(_name,args)=>{
    assert.equal(args.action,'retry_failed');
    if(++attempts===1){
      assert.deepEqual(args.expectedFailedJobIds,[jobs[0]]);
      batch=rows(['completed','failed','staged'],{name:'Current failed targets'});
      return {isError:true,structuredContent:{code:'BATCH_RETRY_TARGET_CHANGED',submitted:false,actualFailedJobIds:[jobs[1]]}};
    }
    assert.deepEqual(args.expectedFailedJobIds,[jobs[1]]);
    return reply({batch:{id:recordedBatchId}});
  });
  await button(f,retry).click();
  await button(f,confirmRetry).click();
  await f.getByText(/失败任务列表已变化，未登记重跑/).waitFor();
  await f.getByText('Current failed targets',{exact:true}).waitFor();
  assert.equal(await button(f,lookup).count(),0);
  assert.equal(await button(f,confirmRetry).count(),0);
  await button(f,retry).click();
  await button(f,confirmRetry).click();
  await f.getByText('已核实重跑批次：'+recordedBatchId,{exact:true}).waitFor();
  assert.notEqual(calls[0][1].idempotencyKey,calls[1][1].idempotencyKey);
  assert.deepEqual(errors,[]);
});

test('changed failed targets do not reuse or replace a still-uncertain retry key',opts,async t=>{
  let batch=rows(['failed','completed','staged']);
  const {f,calls,errors,refresh}=await fixture(t,()=>batch,(_name,args)=>{
    assert.deepEqual(args.expectedFailedJobIds,[jobs[0]]);
    return reply({pendingConfirmation:true,batchId:recordedBatchId});
  });
  await button(f,retry).click();
  await button(f,confirmRetry).click();
  await button(f,lookup).waitFor();
  const key=calls[0][1].idempotencyKey;
  batch=rows(['completed','failed','staged'],{name:'Changed failed targets'});
  await refresh();
  await f.getByText('Changed failed targets',{exact:true}).waitFor();
  await button(f,retry).click();
  await button(f,confirmRetry).click();
  await f.getByText(/请先用原提交键找回/).waitFor();
  await f.getByText(key,{exact:true}).waitFor();
  assert.equal(calls.length,1,"the earlier submission is recoverable but no retry was sent against different IDs");
  assert.deepEqual(errors,[]);
});
