// Chromium against the built Studio and inline-card entrypoints. The mocked
// parent orders replies without opening or logging into an AGY workspace.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { image } from './ui/media-fixtures.mjs';

const root=process.env.AGY_TEST_PLUGIN_ROOT || process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../',import.meta.url));
let executable;
for (const path of [process.env.AGY_CHROMIUM,chromium.executablePath(),'/usr/bin/chromium'].filter(Boolean)) {
  try {
    await access(path);
    if (process.platform==='win32' || spawnSync(path,['--version'],{timeout:4000}).status===0) {executable=path;break;}
  } catch {}
}
const opts={timeout:30000,skip:executable?false:'No Chromium (set AGY_CHROMIUM)'};
const reply=(body)=>({content:[{type:'text',text:JSON.stringify(body)}],structuredContent:body});
const api='http://127.0.0.1:8188';
const job=(status,revision,extra={})=>({
  id:'studio-job-24',workflowName:'Partial output fixture',status,revision,
  outputs:[],createdAt:'2026-06-02T01:00:00.000Z',progress:{percent:10,isDeterminate:true,label:'Progress observation'},...extra,
});
const state=(settings={},jobs=[])=>reply({
  ws:{connected:true},settings:{language:'zh-CN',comfyUrl:api,notifyMode:'none',...settings},jobs,assets:[],logs:[],workflows:[],
});

async function fixture(t,{handler,initial={},file='studio.html'}) {
  const html=await readFile(join(root,'dist/ui',file),'utf8');
  const bridge=await readFile(new URL('./ui/pipeline-host.mjs',import.meta.url),'utf8');
  const server=createServer((req,res)=>{
    res.setHeader('content-type',req.url==='/bridge'?'text/javascript':'text/html;charset=utf-8');
    res.end(req.url==='/bridge'?bridge:req.url==='/studio'?html:'<!doctype html><meta charset="utf-8"><iframe sandbox="allow-scripts" style="width:100%;height:96vh"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const browser=await chromium.launch({headless:true,executablePath:executable});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1050,height:880}});
  page.setDefaultTimeout(6500);
  const errors=[],calls=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('initialScene',()=>reply(initial));
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('proxyTool',(_id,{name,arguments:args})=>{calls.push({name,args});return handler(name,args);});
  await page.goto('http://127.0.0.1:'+server.address().port);
  const notify=(method,params)=>page.evaluate(({method,params})=>document.querySelector('iframe').contentWindow.postMessage({jsonrpc:'2.0',method,params},'*'),{method,params});
  return {page,calls,f:page.frameLocator('iframe'),notify,errors};
}

const terminal=job('failed',1,{pendingTerminalOutputs:true,error:{message:'An upstream node failed'}});
const output={id:'recovered-output',type:'output',filename:'partial.png',kind:'image',mimeType:'image/png'};
const recovered=job('failed',2,{error:terminal.error,outputs:[output]});

test('Studio partial-output readback is explicit, pins the job and outcome, and gives the Agent truthful image context',opts,async t=>{
  let readbacks=0;
  const {page,f,calls,errors}=await fixture(t,{handler(name,args){
    if(name==='comfyui_ui_state')return state({},[terminal]);
    if(name==='comfyui_get_job'){
      assert.equal(args.jobId,terminal.id);
      if(!args.reconcile)return reply({job:terminal});
      readbacks++;
      return reply({job:readbacks===1?terminal:readbacks===2?{...recovered,status:'completed'}:recovered,
        readback:readbacks===1 ? {status:'inconclusive',reason:'terminal_outputs_not_verified',endpoint:api}
          : {status:'observed',source:'device_history',observedStatus:'failed',endpoint:api}});
    }
    if(name==='comfyui_get_outputs'){
      assert.equal(args.jobId,terminal.id);
      return reply({jobId:terminal.id,assets:[]});
    }
    if(name==='comfyui_get_media'){
      assert.equal(args.jobId,terminal.id);
      assert.equal(args.outputId,output.id);
      return reply({total:Buffer.from(image,'base64').length,offset:0,mime:'image/png',data:image});
    }
    if(name==='comfyui_create_receipt'){
      assert.equal(args.jobId,terminal.id);
      return reply({receipt:'1'.repeat(48)});
    }
    throw Error('Unexpected tool '+name);
  }});
  await f.getByRole('button',{name:'任务详情',exact:true}).click();
  const details=f.getByRole('dialog',{name:'任务详情'});
  const check=details.getByRole('button',{name:'核对原设备的部分输出'});
  await check.waitFor();
  assert.equal(readbacks,0);
  await details.getByRole('button',{name:'重新读取输出及投递状态'}).click();
  await t.waitFor(()=>assert.equal(calls.filter(c=>c.name==='comfyui_get_job').length,2));
  assert.equal(readbacks,0);
  await check.click();
  await details.getByText('原设备仍未提供可核实的部分输出；未重新提交任务。',{exact:true}).waitFor();
  await check.click();
  await details.getByText('回读任务编号或终止状态不符；未采用该结果。',{exact:true}).waitFor();
  assert.equal(await details.getByRole('button',{name:'查看 partial.png'}).count(),0);
  await check.click();
  await details.getByText('部分输出（任务未成功完成） (1)',{exact:true}).waitFor();
  await details.locator('.pill.failed').waitFor();
  assert.equal(await check.count(),0);
  await details.getByRole('button',{name:'查看 partial.png'}).click();
  await f.locator('.lightbox-stage img').evaluate(img=>img.decode());
  await f.getByRole('button',{name:'将所选图片附到当前对话…'}).click();
  await f.getByRole('button',{name:'确认发送所选图片'}).click();
  await t.waitFor(async()=>assert.equal(await page.evaluate(()=>window.records.messages.length),1));
  const [{content}]=await page.evaluate(()=>window.records.messages);
  assert.match(content[0].text,/运行失败；附件是已取得的部分输出/);
  assert.doesNotMatch(content[0].text,/已完成/);
  assert.deepEqual(content[1],{type:'image',mimeType:'image/png',data:image});
  assert.equal(readbacks,3);
  assert.ok(calls.every(c=>!c.args.idempotencyKey), 'readback never dispatches');
  assert.deepEqual(errors,[]);
});

test('inline card explicitly recovers one authorized partial image without marking the job successful',opts,async t=>{
  const {f,calls,errors}=await fixture(t,{file:'inline-card.html',initial:{job:terminal},handler(name,args){
    if(name==='comfyui_get_job'){
      assert.deepEqual(args,{jobId:terminal.id,reconcile:true});
      return reply({job:recovered,readback:{status:'observed',source:'device_history',observedStatus:'failed',endpoint:api}});
    }
    if(name==='comfyui_ui_job_media'){
      assert.deepEqual(args,{jobId:terminal.id,assetId:output.id,mode:'asset'});
      return reply({dataUrl:'data:image/png;base64,'+image});
    }
    throw Error('Unexpected tool '+name);
  }});
  const check=f.getByRole('button',{name:'核对原设备的部分输出'});
  await check.waitFor();
  assert.deepEqual(calls,[]);
  await check.click();
  await f.getByText('部分输出（任务未成功完成）',{exact:true}).waitFor();
  await f.locator('.inline-media-stage img').evaluate(img=>img.decode());
  await f.locator('.pill.failed').waitFor();
  assert.equal(await check.count(),0);
  assert.deepEqual(calls.map(call=>call.name),['comfyui_get_job','comfyui_ui_job_media']);
  assert.deepEqual(errors,[]);
});

test('a progress-only inline result does not expose a partial-output probe or image',opts,async t=>{
  const {f,calls,errors}=await fixture(t,{file:'inline-card.html',
    initial:{job:{...terminal,outputs:[output]},progressOnly:true},
    handler(name){throw Error('Unexpected tool '+name);}});
  await f.locator('.pill.failed').waitFor();
  assert.equal(await f.getByRole('button',{name:'核对原设备的部分输出'}).count(),0);
  assert.equal(await f.locator('.inline-media-stage').count(),0);
  assert.deepEqual(calls,[]);
  assert.deepEqual(errors,[]);
});

test('Studio Queue, Job Details, and inline card distinguish device history from cached and unavailable results',opts,async t=>{
  const unresolved=job('unresolved',1,{workflowName:'Exact receipt fixture'});
  const receipt=(result,readback)=>reply({job:result,readback});
  const wrongDevice={status:'not_checked',reason:'original_device_not_selected',endpoint:api};
  const unavailable={status:'unavailable',reason:'device_read_failed',endpoint:api};
  const queue={status:'observed',source:'device_queue',observedStatus:'queued',endpoint:api};
  const history={status:'observed',source:'device_history',observedStatus:'completed',endpoint:api};
  for (const surface of ['queue','details','card']) {
    const script=[
      [wrongDevice,unresolved,'当前未连接原 ComfyUI 设备；未核对设备。请切回原设备，不要重新提交。'],
      [unavailable,unresolved,'无法读取原 ComfyUI 设备；结果未核实，未重新提交。'],
      [undefined,unresolved,'服务未返回可核实的设备回执。任务快照不等于设备核对；未重新提交。'],
      // Even when the stored job has not absorbed a queue sample yet, that
      // sample proves only the pending stage, never a terminal outcome.
      [queue,unresolved,'设备队列显示原任务仍在等待；不是完成凭证，未重新提交。'],
      [history,job('completed',2),'已核对原任务；未重新提交。结果来自设备历史。'],
    ];
    const fixtureResult=await fixture(t,{file:surface==='card'?'inline-card.html':'studio.html',
      initial:surface==='card'?{job:unresolved}:undefined,
      handler(name,args) {
        if(name==='comfyui_ui_state')return state({},[unresolved]);
        if(name==='comfyui_get_outputs')return reply({jobId:unresolved.id,assets:[]});
        assert.equal(name,'comfyui_get_job');
        assert.equal(args.jobId,unresolved.id);
        if(!args.reconcile)return reply({job:unresolved});
        const [readback,outcome]=script.shift();
        return receipt(outcome,readback);
      },
    });
    const {f,calls,errors}=fixtureResult;
    if(surface==='details')await f.getByRole('button',{name:'任务详情',exact:true}).click();
    const panel=surface==='details'?f.getByRole('dialog',{name:'任务详情'}):f;
    const probe=panel.getByRole('button',{name:'核对原任务结果',exact:true});
    for (const [, , message] of [...script]) {
      await probe.click();
      await panel.getByText(message,{exact:true}).waitFor({timeout:3500});
    }
    assert.ok(calls.filter(c=>c.args.reconcile).length===5, surface);
    assert.ok(!calls.some(c=>c.args.idempotencyKey), surface);
    assert.deepEqual(errors,[], surface);
    await fixtureResult.page.close();
  }
});

test('host retarget retires the previous job preview and a pending attachment',opts,async t=>{
  const next= {...recovered,id:'next-job',workflowName:'Next job',
    outputs:[{...output,id:'next-output',filename:'next.png'}]};
  const wanted=Promise.withResolvers(), release=Promise.withResolvers(), returned=Promise.withResolvers();
  t.after(()=>release.resolve());
  const {page,f,calls,errors,notify}=await fixture(t,{
    initial:{focusJobId:recovered.id},
    async handler(name,args){
      if(name==='comfyui_ui_state')return state({},[recovered,next]);
      if(name==='comfyui_get_job')return reply({job:args.jobId===recovered.id?recovered:next});
      if(name==='comfyui_get_outputs')return reply({jobId:args.jobId,assets:[]});
      if(name==='comfyui_get_media'){
        assert.deepEqual([args.jobId,args.outputId],args.jobId===recovered.id
          ?[recovered.id,output.id]:[next.id,'next-output']);
        return reply({total:Buffer.from(image,'base64').length,offset:0,mime:'image/png',data:image});
      }
      if(name==='comfyui_create_receipt'){
        if(args.jobId===recovered.id){wanted.resolve();await release.promise;returned.resolve();}
        else assert.equal(args.jobId,next.id);
        return reply({receipt:'2'.repeat(48)});
      }
      throw Error('Unexpected tool '+name);
    },
  });
  const send=async filename=>{
    await f.getByRole('button',{name:'查看 '+filename,exact:true}).click();
    await f.getByRole('dialog',{name:filename}).locator('img').evaluate(img=>img.decode());
    await f.getByRole('button',{name:'将所选图片附到当前对话…'}).click();
    await f.getByRole('button',{name:'确认发送所选图片'}).click();
  };
  await send('partial.png');
  await wanted.promise;
  await notify('ui/notifications/tool-result',reply({focusJobId:next.id}));
  await f.getByRole('button',{name:'查看 next.png',exact:true}).waitFor();
  assert.equal(await f.locator('dialog[aria-label="partial.png"]').count(),0,
    'retargeting must dismiss the old job preview, not leave it behind the new dialog');
  await send('next.png');
  await t.waitFor(async()=>assert.equal(await page.evaluate(()=>window.records.messages.length),1));
  const [message]=await page.evaluate(()=>window.records.messages);
  assert.match(message.content[0].text,new RegExp(next.id));
  assert.deepEqual(message.content[1],{type:'image',mimeType:'image/png',data:image});
  assert.deepEqual(calls.filter(c=>c.name==='comfyui_create_receipt').map(c=>c.args.jobId),[recovered.id,next.id]);
  release.resolve();
  await returned.promise;
  await notify('ui/notifications/tool-result',reply({initialTab:'assets'}));
  await f.locator('.tab-btn.active').filter({hasText:'生成资产'}).waitFor();
  await f.locator('dialog[aria-label="next.png"]').waitFor({state:'detached'});
  await f.locator('dialog[aria-label="任务详情"]').waitFor({state:'detached'});
  assert.equal(await page.evaluate(()=>window.records.messages.length),1);
  assert.deepEqual(errors,[]);
});
