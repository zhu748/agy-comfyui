import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root=process.env.AGY_TEST_PLUGIN_ROOT || process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../',import.meta.url));
let executable;
for(const path of [process.env.AGY_CHROMIUM,chromium.executablePath(),'/usr/bin/chromium'].filter(Boolean)){
  try{await access(path);if(process.platform==='win32'||spawnSync(path,['--version'],{timeout:4000}).status===0){executable=path;break;}}catch{}
}
const opts={timeout:30000,skip:executable?false:'No Chromium (set AGY_CHROMIUM)'};
const [a,b]=['http://127.0.0.1:8188','http://127.0.0.1:8189'];
const receipt='qar1.'+'a'.repeat(64);
const reply=body=>({content:[{type:'text',text:JSON.stringify(body)}],structuredContent:body});
const state=url=>({ws:{connected:true},settings:{language:'zh-CN',comfyUrl:url},jobs:[],assets:[],logs:[],workflows:[]});
const queue=(url,other={})=>({url,running:[],pending:[],pendingCount:0,runningCount:0,history:[],...other});
const prompt=(promptId,other={})=>({promptId,queueNumber:11,nodeCount:2,...other});
const attached={id:'bound-job',workflowName:'Attached fixture',status:'queued',progress:{label:'waiting'},createdAt:'2026-06-01T12:00:00.000Z',outputs:[]};

async function fixture(t,handler){
  const html=await readFile(join(root,'dist/ui/studio.html'),'utf8');
  const bridge=await readFile(new URL('./ui/pipeline-host.mjs',import.meta.url));
  const server=createServer((req,res)=>{
    res.setHeader('content-type',req.url==='/bridge'?'text/javascript':'text/html;charset=utf-8');
    res.end(req.url==='/bridge'?bridge:req.url==='/studio'?html:'<!doctype html><meta charset="utf-8"><iframe sandbox="allow-scripts" style="width:100%;height:96vh"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const browser=await chromium.launch({headless:true,executablePath:executable});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1040,height:900}});
  page.setDefaultTimeout(6000);
  const calls=[],errors=[],aborts=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('initialScene',()=>reply({}));
  await page.exposeFunction('abortRelay',id=>{aborts.push(id);});
  await page.exposeFunction('proxyTool',(id,{name,arguments:args})=>{calls.push([name,args,id]);return handler(name,args);});
  await page.goto('http://127.0.0.1:'+server.address().port);
  const f=page.frameLocator('iframe');
  return {f,page,calls,errors,aborts};
}
const open=f=>f.getByRole('button',{name:'设备队列与历史',exact:true});
const panel=f=>f.getByRole('region',{name:'设备队列与历史',exact:true});

test('Studio device queue is a bounded, endpoint-bound snapshot; missing history and old data cannot be mistaken for current device state',opts,async t=>{
  let device=a,reads=0;
  const {f,page,calls,errors}=await fixture(t,async(name,args)=>{
    if(name==='comfyui_ui_state')return reply(state(device));
    if(name==='comfyui_get_queue'){
      assert.deepEqual(args,{includeHistory:true,historyLimit:12});
      if(++reads===1)return reply(queue(a,{
        pendingCount:127,pending:[prompt('old-prompt')],historyUnavailable:true,
      }));
      if(reads===2)return reply(queue(a,{pendingCount:1,pending:[prompt('wrong-device')]}));
      return reply(queue(b,{pendingCount:1,pending:[prompt('current-prompt-exact',{attachReceipt:receipt})],
        history:[{promptId:'prior-prompt',knownJobId:attached.id,statusStr:'success',outputsCount:1}]}));
    }
    if(name==='comfyui_attach_job'){
      assert.deepEqual(args,{promptId:'current-prompt-exact',attachReceipt:receipt});
      return reply({job:{...attached,promptId:args.promptId}});
    }
    if(name==='comfyui_get_job'){assert.equal(args.jobId,attached.id);return reply({job:attached});}
    throw Error('Unexpected operation '+name);
  });
  await f.getByText(a,{exact:true}).first().waitFor();
  assert.equal(reads,0);
  await open(f).click();
  const drawer=panel(f);
  await drawer.getByText('等待中 127',{exact:true}).waitFor();
  await drawer.getByText(/有界样本：运行中 0 项，等待中 1 项/).waitFor();
  await drawer.getByText(/未能读取最近历史，不代表历史为空/).waitFor();
  await drawer.getByText(/非实时/).waitFor();
  assert.equal(reads,1);
  const showDevice=async endpoint=>{
    device=endpoint;
    await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
      jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[{type:'text',text:'{}'}]},
    },'*'));
    await f.getByText(endpoint,{exact:true}).first().waitFor();
  };
  await showDevice(b);
  await drawer.getByText(/原快照已失效/).waitFor();
  assert.equal(await drawer.getByText(/old-prompt/).count(),0);
  assert.equal(await drawer.getByRole('button',{name:'接管',exact:true}).count(),0);
  assert.equal(reads,1,'changing endpoint does not poll live device history');
  await showDevice(a);
  await drawer.getByText(/原快照已失效/).waitFor();
  assert.equal(await drawer.getByText(/old-prompt/).count(),0,'switching away and back cannot revive an old snapshot');
  await showDevice(b);
  const refresh=drawer.getByRole('button',{name:'刷新设备快照',exact:true});
  await refresh.click();
  await drawer.getByText(/未展示其他设备的队列/).waitFor();
  assert.equal(await drawer.getByText(/wrong-device/).count(),0);
  await refresh.click();
  await drawer.getByText('等待中 1',{exact:true}).waitFor();
  await drawer.getByText('最近历史 (1)',{exact:true}).click();
  await drawer.getByRole('button',{name:'查看任务',exact:true}).waitFor();
  await drawer.getByRole('button',{name:'接管',exact:true}).click();
  await f.getByRole('dialog',{name:'任务详情'}).getByText('Attached fixture',{exact:true}).waitFor();
  assert.deepEqual(calls.filter(([name])=>name==='comfyui_attach_job').map(([,args])=>args),[{promptId:'current-prompt-exact',attachReceipt:receipt}]);
  assert.deepEqual(errors,[]);
});

test('closing or leaving a pending queue read never reopens it; older unlabeled data remains inspectable but not actionable',opts,async t=>{
  const wait=[];
  let finishAttachment;
  let reads=0;
  const {f,page,calls,errors,aborts}=await fixture(t,async(name,args)=>{
    if(name==='comfyui_ui_state')return reply(state(a));
    if(name==='comfyui_attach_job'){
      assert.equal(args.promptId,'attach-after-refresh');
      assert.equal(args.attachReceipt,receipt);
      return await new Promise(resolve=>{finishAttachment=resolve;});
    }
    assert.equal(name,'comfyui_get_queue');
    if(++reads<3)return await new Promise(r=>{wait.push(r);});
    if(reads===3)return reply({running:[],pending:[prompt('legacy-prompt')]});
    return reply(queue(a,{pendingCount:1,pending:[prompt('attach-after-refresh',{attachReceipt:receipt})]}));
  });
  const drawer=panel(f);
  await open(f).click();
  await drawer.getByText('正在读取设备队列…',{exact:true}).waitFor();
  await t.waitFor(()=>assert.equal(wait.length,1));
  await drawer.getByRole('button',{name:'关闭设备队列',exact:true}).click();
  await drawer.waitFor({state:'hidden'});
  await t.waitFor(()=>assert.ok(aborts.includes(calls.find(([name])=>name==='comfyui_get_queue')?.[2])));
  wait[0](reply(queue(a,{pendingCount:1,pending:[prompt('late-first')]})));
  await open(f).click();
  await t.waitFor(()=>assert.equal(wait.length,2));
  await f.getByRole('button',{name:/工作流管理/}).click();
  wait[1](reply(queue(a,{pendingCount:1,pending:[prompt('late-second')]})));
  await f.getByRole('button',{name:/任务队列/}).click();
  await drawer.waitFor({state:'hidden'});
  assert.equal(reads,2);
  await open(f).click();
  await drawer.getByText(/未核实快照所属设备/).waitFor();
  await drawer.getByText(/legacy-prompt/).waitFor();
  assert.equal(await drawer.getByRole('button',{name:'接管',exact:true}).isDisabled(),true);
  assert.equal(await drawer.getByText(/late-first|late-second/).count(),0);
  await drawer.getByRole('button',{name:'刷新设备快照',exact:true}).click();
  await drawer.getByRole('button',{name:'接管',exact:true}).click();
  await t.waitFor(()=>assert.equal(typeof finishAttachment,'function'));
  await f.getByRole('button',{name:/工作流管理/}).click();
  await f.getByRole('button',{name:/任务队列/}).click();
  finishAttachment(reply({job:{...attached,promptId:'attach-after-refresh'}}));
  await page.waitForTimeout(150);
  assert.equal(await f.getByRole('dialog',{name:'任务详情'}).count(),0,'late attach must not hijack later navigation');
  assert.equal(await f.getByLabel('ComfyUI prompt_id').inputValue(),'','drawer selections are not copied into the manual field');
  assert.deepEqual(errors,[]);
});

test('R11 attach/import refuses stale or foreign queue receipts for the same prompt ID and never falls back; typed manual attach is separate',opts,async t=>{
  let device=a,reads=0;
  const identical='same-prompt-id';
  const fixed=(value)=>'qar1.'+value.repeat(64);
  const [onA,onB,foreign]=['a','b','f'].map(fixed);
  const attempted=[];
  const {f,page,errors}=await fixture(t,async(name,args)=>{
    if(name==='comfyui_ui_state')return reply(state(device));
    if(name==='comfyui_get_queue'){
      if(++reads===1)return reply(queue(a,{pendingCount:1,pending:[prompt(identical,{attachReceipt:onA})]}));
      if(reads===2)return reply(queue(b,{pendingCount:1,pending:[prompt(identical,{attachReceipt:onB})]}));
      return reply(queue(b,{pendingCount:1,pending:[prompt(identical)],
        history:[{promptId:identical,statusStr:'success',attachReceipt:foreign}]}));
    }
    if(name==='comfyui_attach_job'){
      attempted.push(args);
      if(args.attachReceipt)return {...reply({
        code:'QUEUE_ATTACH_RECEIPT_STALE',attached:false,error:'opaque stale or foreign receipt',
      }),isError:true};
      assert.deepEqual(args,{promptId:identical,expectedComfyUrl:b});
      return reply({job:{...attached,promptId:identical}});
    }
    if(name==='comfyui_get_job')return reply({job:attached});
    throw Error('Unexpected operation '+name);
  });
  const drawer=panel(f);
  await f.getByText(a,{exact:true}).first().waitFor();
  await open(f).click();
  await drawer.getByRole('button',{name:'接管',exact:true}).waitFor();
  assert.deepEqual(attempted,[]);
  assert.equal(await f.getByText(onA).count(),0,'the opaque receipt is not displayed');
  device=b;
  await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
    jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[{type:'text',text:'{}'}]},
  },'*'));
  await drawer.getByText(/原快照已失效/).waitFor();
  assert.equal(await drawer.getByRole('button',{name:'接管',exact:true}).count(),0);
  const refresh=drawer.getByRole('button',{name:'刷新设备快照',exact:true});
  await refresh.click();
  await drawer.getByRole('button',{name:'接管',exact:true}).click();
  const refusal=f.getByText(/设备回执已过期，或与当前设备／视图不符/);
  await refusal.waitFor();
  await drawer.getByText(/原快照已失效/).waitFor();
  assert.deepEqual(attempted,[{promptId:identical,attachReceipt:onB}]);
  assert.equal(reads,2,'a receipt refusal neither refreshes nor retries automatically');
  await refresh.click();
  await drawer.getByText(/部分条目没有设备绑定回执/).waitFor();
  assert.equal(await drawer.getByRole('button',{name:'接管',exact:true}).isDisabled(),true);
  await drawer.getByText('最近历史 (1)',{exact:true}).click();
  await drawer.getByRole('button',{name:'导入结果',exact:true}).click();
  await t.waitFor(()=>assert.equal(attempted.length,2));
  await drawer.getByText(/原快照已失效/).waitFor();
  assert.deepEqual(attempted[1],{promptId:identical,attachReceipt:foreign});
  const manual=f.getByLabel('ComfyUI prompt_id');
  assert.equal(await manual.inputValue(),'','a refusal never populates the manual path');
  await manual.fill(identical);
  assert.equal(attempted.length,2);
  await f.getByRole('button',{name:'接管现有任务',exact:true}).click();
  await f.getByRole('dialog',{name:'任务详情'}).getByText('Attached fixture',{exact:true}).waitFor();
  assert.deepEqual(attempted[2],{promptId:identical,expectedComfyUrl:b});
  assert.deepEqual(errors,[]);
});

test('R11 a late receipt refusal must not invalidate a newer snapshot from the same device',opts,async t=>{
  let reads=0,finish;
  const older='qar1.'+'1'.repeat(64), newer='qar1.'+'2'.repeat(64);
  const {f,page,calls,errors}=await fixture(t,async(name,args)=>{
    if(name==='comfyui_ui_state')return reply(state(a));
    if(name==='comfyui_get_queue')return reply(queue(a,{pendingCount:1,pending:[
      prompt(++reads===1?'old-request':'new-request',{attachReceipt:reads===1?older:newer}),
    ]}));
    if(name==='comfyui_attach_job'){
      assert.deepEqual(args,{promptId:'old-request',attachReceipt:older});
      return await new Promise(resolve=>{finish=resolve;});
    }
    throw Error('Unexpected operation '+name);
  });
  const drawer=panel(f);
  await f.getByText(a,{exact:true}).first().waitFor();
  await open(f).click();
  await drawer.getByRole('button',{name:'接管',exact:true}).click();
  await t.waitFor(()=>assert.equal(typeof finish,'function'));
  await drawer.getByRole('button',{name:'刷新设备快照',exact:true}).click();
  await drawer.getByText(/new-request/).waitFor();
  finish({...reply({code:'QUEUE_ATTACH_RECEIPT_STALE',attached:false,error:'older receipt'}),isError:true});
  await t.waitFor(async()=>assert.equal(await drawer.getByRole('button',{name:'接管',exact:true}).isEnabled(),true));
  assert.equal(await drawer.getByText(/原快照已失效/).count(),0);
  assert.equal(await f.getByText(/设备回执已过期/).count(),0);
  assert.equal(calls.filter(([name])=>name==='comfyui_attach_job').length,1);
  assert.equal(await page.evaluate(()=>window.records.messages.length),0);
  assert.deepEqual(errors,[]);
});

test('R11 verified post-commit association survives a failed readback, but malformed evidence never claims success',opts,async t=>{
  let device=a,finish;
  const {f,page,calls,errors}=await fixture(t,async(name,args)=>{
    if(name==='comfyui_ui_state')return reply(state(device));
    if(name==='comfyui_get_queue')return reply(queue(device,{pendingCount:1,pending:[
      prompt(device===a?'original-prompt':'second-prompt',{attachReceipt:receipt}),
    ]}));
    if(name==='comfyui_attach_job'){
      if(args.promptId==='original-prompt'){
        return await new Promise(resolve=>{finish=resolve;});
      }
      return {...reply({code:'QUEUE_ATTACH_READBACK_CHANGED',attached:true,error:'missing committed job ID'}),isError:true};
    }
    throw Error('Unexpected operation '+name);
  });
  await f.getByText(a,{exact:true}).first().waitFor();
  const drawer=panel(f), attach=drawer.getByRole('button',{name:'接管',exact:true});
  await open(f).click();
  await attach.click();
  await t.waitFor(()=>assert.equal(typeof finish,'function'));
  device=b;
  await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
    jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[{type:'text',text:'{}'}]},
  },'*'));
  await drawer.getByText(/原快照已失效/).waitFor();
  finish({...reply({code:'QUEUE_ATTACH_READBACK_CHANGED',attached:true,jobId:'job_on_original_device',
    error:'readback moved to another device'}),isError:true});
  await f.getByText(/已在原设备关联任务 job_on_original_device.*请回到原设备核对这条任务，不要再次接管/).waitFor();
  assert.equal(await f.getByRole('dialog',{name:'任务详情'}).count(),0);
  assert.equal(calls.filter(([name])=>name==='comfyui_get_job').length,0);
  await drawer.getByRole('button',{name:'刷新设备快照',exact:true}).click();
  await attach.click();
  await f.getByText(/未能核实快照接管结果.*请核对原设备与任务/).waitFor();
  assert.equal(await f.getByText(/已在原设备关联任务/).count(),0);
  assert.equal(calls.filter(([name])=>name==='comfyui_attach_job').length,2);
  assert.deepEqual(errors,[]);
});

test('R13 Studio distinguishes scoped queue and history samples from true order or complete history',opts,async t=>{
  let reads=0;
  const {f,calls,errors}=await fixture(t,async(name,args)=>{
    if(name==='comfyui_ui_state')return reply(state(a));
    assert.equal(name,'comfyui_get_queue');
    assert.deepEqual(args,{includeHistory:true,historyLimit:12});
    if(++reads===1)return reply(queue(a,{
      runningCount:23,runningTruncated:true,running:[prompt('active-row',{queueNumber:3})],
      pendingCount:151,pendingTruncated:true,pendingOrderVerified:false,
      pending:[
        prompt('coerced-number',{queueNumber:7,nodeCount:125,classTypesSampled:true,
          classTypes:['KSampler','<img src=x onerror=alert(1)>','CheckpointLoaderSimple',...Array.from({length:13},(_,i)=>'Type'+i)]}),
        prompt('no-usable-number',{queueNumber:null}),
      ],
      historyLimitReached:true,historyTruncated:true,history:[{promptId:'history-row',statusStr:'success',outputsCount:1}],
    }));
    if(reads===2)return reply(queue(a,{
      pendingCount:1,pending:[prompt('valid-priority',{queueNumber:-2.5})],
      historyLimitReached:true,
      history:Array.from({length:12},(_,i)=>({promptId:'limited-'+i,statusStr:'success',outputsCount:0})),
    }));
    if(reads===3)return reply(queue(a,{history:[{statusStr:'success'},null]}));
    return reply(queue(a,{pendingCount:1,pending:[prompt('legacy-prompt',{queueNumber:11})]}));
  });
  const drawer=panel(f);
  const refresh=drawer.getByRole('button',{name:'刷新设备快照',exact:true});
  await open(f).click();
  await drawer.getByText('运行中 23',{exact:true}).waitFor();
  await drawer.getByText('等待中 151',{exact:true}).waitFor();
  await drawer.getByText(/有界样本：运行中 1 项，等待中 2 项/).waitFor();
  await drawer.getByText(/等待顺序未核实/).waitFor();
  await drawer.getByText(/active-row · 设备队列编号 3/).waitFor();
  await drawer.getByText(/coerced-number \(125 节点\)/).waitFor();
  assert.equal(await drawer.getByText(/设备队列编号 7|#7/).count(),0);
  await drawer.getByText('返回的节点类型样本（可能省略部分类型）',{exact:true}).click();
  await drawer.getByText(/KSampler · <img src=x onerror=alert\(1\)> · CheckpointLoaderSimple/).waitFor();
  assert.equal(await drawer.locator('img').count(),0);
  assert.equal(await drawer.getByText(/Type12/).count(),0);
  await drawer.getByText(/历史列表被裁剪/).waitFor();
  assert.equal(await drawer.getByText(/可能还有更早的条目/).count(),0);
  await drawer.getByText('最近历史 (1)',{exact:true}).click();
  await drawer.getByText(/history-row · success \(1 媒体输出\)/).waitFor();

  await refresh.click();
  await drawer.getByText(/valid-priority · 设备队列编号 -2.5/).waitFor();
  await drawer.getByText(/历史达到读取上限，可能还有更早的条目/).waitFor();
  assert.equal(await drawer.getByText(/等待顺序未核实|历史列表被裁剪/).count(),0);

  await refresh.click();
  await drawer.getByText('此历史快照没有可显示的条目。',{exact:true}).waitFor();
  await drawer.getByText('部分历史条目无法显示。',{exact:true}).waitFor();
  assert.equal(await drawer.getByText('最近历史窗口内没有条目。',{exact:true}).count(),0);

  await refresh.click();
  await drawer.getByText(/legacy-prompt · 设备队列编号 11/).waitFor();
  await drawer.getByText('最近历史窗口内没有条目。',{exact:true}).waitFor();
  assert.equal(await drawer.getByText(/节点类型样本|有界样本|历史达到读取上限|等待顺序未核实/).count(),0);
  assert.equal(reads,4,'showing class types and history must not make another device request');
  assert.deepEqual(calls.map(([name])=>name).filter(name=>name!=='comfyui_ui_state'),Array(4).fill('comfyui_get_queue'));
  assert.deepEqual(errors,[]);
});
