import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = process.env.AGY_TEST_PLUGIN_ROOT || process.env.AGY_BUNDLE_DIR ||
  fileURLToPath(new URL('../', import.meta.url));
let executable;
for (const path of [process.env.AGY_CHROMIUM, chromium.executablePath(), '/usr/bin/chromium'].filter(Boolean)) {
  try {
    await access(path);
    if (process.platform==='win32' || spawnSync(path,['--version'],{timeout:4000}).status===0) {
      executable=path;
      break;
    }
  } catch {}
}

const entry = (jobId, status) => ({jobId,status});
const diag = (state, reason, nextAction, refs={}) => ({state,reason,nextAction,...refs});
const batch = (name, entries, diagnostics, flags={}) => ({
  id:name,name,entries,diagnostics,paused:false,canceled:false,waitingForDevice:false,...flags,
});

test('Studio reports real batch blockers and only acts on an explicitly chosen original target', {
  timeout:30000, skip:executable ? false : 'No Chromium (set AGY_CHROMIUM)',
}, async t=>{
  const html=await readFile(join(root,'dist/ui/studio.html'),'utf8');
  const bridge=await readFile(new URL('./ui/pipeline-host.mjs',import.meta.url));
  const server=createServer((req,res)=>{
    res.setHeader('content-type',req.url==='/bridge'?'text/javascript':'text/html;charset=utf-8');
    res.end(req.url==='/bridge'?bridge:req.url==='/studio'?html:
      '<!doctype html><meta charset="utf-8"><iframe style="width:100%;height:98vh" sandbox="allow-scripts"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const browser=await chromium.launch({headless:true,executablePath:executable});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1024,height:900}});
  page.setDefaultTimeout(5000);
  const errors=[],calls=[];
  page.on('pageerror',e=>errors.push(e.message));
  const batches=[
    batch('claimed', [entry('claimed-target','unconfirmed'),entry('claimed-next','staged'),entry('claimed-fail','failed')],
      diag('unconfirmed','claim_without_job','verify_submission',{blockingJobId:'claimed-target'}),{paused:true}),
    batch('unresolved', [entry('unresolved-target','unresolved'),entry('unresolved-fail','failed')],
      diag('unconfirmed','submission_unresolved','verify_submission',{blockingJobId:'unresolved-target'})),
    batch('other-device', [entry('other-target','unresolved'),entry('other-next','staged'),entry('other-failed','failed')],
      diag('wrong_endpoint','endpoint_mismatch','switch_endpoint'),{waitingForDevice:true}),
    batch('no-websocket', [entry('waiting-next','staged')],
      diag('missing_ws','websocket_disconnected','restore_websocket')),
    batch('busy', [entry('active-target','running'),entry('active-next','staged')],
      diag('active_job','job_in_flight','wait_for_job',{blockingJobId:'active-target'})),
    batch('waiting', [entry('ready-next','staged')],
      diag('dispatchable','ready_to_dispatch','wait_for_dispatch',{nextJobId:'ready-next'})),
    batch('finished', [entry('finished-failure','failed')],diag('done','all_entries_terminal','none')),
    batch('stopped', [entry('cancelled-target','canceled')],diag('canceled','batch_canceled','none'),{canceled:true}),
    batch('old-server', [entry('older-next','staged')],undefined,{paused:true}),
  ];
  const jobOf=id=>({
    id,workflowName:'Exact '+id,status:id==='active-target'?'running':'unresolved',
    outputs:[],progress:{label:'waiting'},createdAt:'2026-06-01T00:00:00.000Z',
  });
  await page.exposeFunction('initialScene',()=>({content:[{type:'text',text:'{}'}]}));
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('proxyTool',async(_id,{name,arguments:args})=>{
    const ok=data=>({content:[{type:'text',text:JSON.stringify(data)}]});
    if(name==='comfyui_ui_state')return ok({ws:{connected:true},settings:{language:'zh-CN'},jobs:[],assets:[],logs:[],workflows:[],batches});
    calls.push([name,args]);
    if(name==='comfyui_get_job' && ['active-target','unresolved-target'].includes(args.jobId))return ok({job:jobOf(args.jobId)});
    if(name==='comfyui_batch_control' && args.action==='resume' && args.batchId==='old-server')return ok({batch:batches.at(-1)});
    if(name==='comfyui_batch_control' && args.action==='retry_failed' && args.batchId==='finished')
      return ok({replayed:true,pendingConfirmation:true,batchId:'reserved-retry'});
    throw Error('Unexpected operation '+name);
  });
  await page.goto('http://127.0.0.1:'+server.address().port);
  const f=page.frameLocator('iframe');
  const card=name=>f.locator('.batch-card').filter({has:f.getByText(name,{exact:true})});
  const claimed=card('claimed');
  await claimed.getByText(/不能据此认定未入队/).waitFor();
  assert.equal(await claimed.getByText('claimed-target',{exact:true}).count(),1);
  for(const button of ['恢复提交','重跑失败项','核对原任务','查看原任务']){
    assert.equal(await claimed.getByRole('button',{name:button,exact:true}).count(),0,button);
  }
  await card('other-device').getByText(/手动连接原设备/).waitFor();
  await card('other-device').getByText('other-target',{exact:true}).waitFor();
  assert.equal(await card('other-device').getByRole('button',{name:'核对原任务'}).count(),0);
  assert.equal(await card('other-device').getByRole('button',{name:'重跑失败项'}).count(),0);
  await card('no-websocket').getByText(/WebSocket 未连接/).waitFor();
  await card('waiting').getByText(/就绪不代表已经入队/).waitFor();
  await card('waiting').getByText('ready-next',{exact:true}).waitFor();
  await card('finished').getByRole('button',{name:'重跑失败项'}).waitFor();
  await card('stopped').getByText(/不再派发新条目/).waitFor();
  await card('old-server').getByText('已暂停',{exact:true}).waitFor();
  assert.deepEqual(calls,[],'passive rendering cannot change endpoint, query a guessed job, or re-submit');

  await card('busy').getByRole('button',{name:'查看原任务'}).click();
  const dialog=f.getByRole('dialog',{name:'任务详情'});
  await dialog.getByText('Exact active-target',{exact:true}).waitFor();
  await dialog.getByRole('button',{name:'关闭任务详情'}).click();
  await card('unresolved').getByRole('button',{name:'核对原任务'}).click();
  await t.waitFor(()=>assert.ok(calls.some(([name,request])=>name==='comfyui_get_job' &&
    request.jobId==='unresolved-target' && request.reconcile===true)));
  assert.deepEqual(calls.slice(0,2),[
    ['comfyui_get_job',{jobId:'active-target'}],
    ['comfyui_get_job',{jobId:'unresolved-target',reconcile:true}],
  ]);
  await card('old-server').getByRole('button',{name:'恢复提交'}).click();
  await t.waitFor(()=>assert.deepEqual(calls.at(-1),['comfyui_batch_control',{action:'resume',batchId:'old-server'}]));
  const finished=card('finished');
  await finished.getByRole('button',{name:'重跑失败项',exact:true}).click();
  const confirm=finished.getByRole('button',{name:'确认重跑失败项',exact:true});
  await confirm.click();
  await f.getByText('重跑批次仍待核对，已保留原提交键。',{exact:true}).waitFor();
  const prior=calls.at(-1)[1].idempotencyKey;
  assert.ok(prior);
  await confirm.click();
  await t.waitFor(()=>{
    const retries=calls.filter(([,request])=>request.action==='retry_failed');
    assert.equal(retries.length,2);
    assert.deepEqual(retries.map(([,request])=>request.idempotencyKey),[prior,prior]);
  });
  assert.deepEqual(errors,[]);
});
