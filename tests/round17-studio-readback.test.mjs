// Chromium against the built MCP Apps entry points; the parent host and tools
// are deterministic fixtures so stale list, exact readback and policy changes
// can be ordered without assumptions about a real device.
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
  id:'studio-job-17',workflowName:'Readback fixture',status,revision,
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
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('initialScene',()=>reply(initial));
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('proxyTool',(_id,{name,arguments:args})=>handler(name,args));
  await page.goto('http://127.0.0.1:'+server.address().port);
  const notify=(method,params)=>page.evaluate(({method,params})=>document.querySelector('iframe').contentWindow.postMessage({jsonrpc:'2.0',method,params},'*'),{method,params});
  return {f:page.frameLocator('iframe'),notify,errors};
}

test('Studio exact job readback supersedes a stale list and clears outdated archive entries',opts,async t=>{
  const list=job('running',3,{notificationDelivery:{status:'attempted'}});
  let reads=0;
  const {f,errors}=await fixture(t,{initial:{focusJobId:list.id},handler(name,args){
    if(name==='comfyui_ui_state')return state({},[list]);
    if(name==='comfyui_get_job'){
      assert.equal(args.jobId,list.id);
      return reply({job:job('completed',3+ ++reads,{notificationDelivery:{status:'accepted'}})});
    }
    if(name==='comfyui_get_outputs'){
      assert.equal(args.jobId,list.id);
      return reply({jobId:list.id,assets:reads===1?[{id:'old-output',jobId:list.id,filename:'earlier.png',kind:'image'}]:[]});
    }
    throw Error('Unexpected tool '+name);
  }});
  const details=f.getByRole('dialog',{name:'任务详情'});
  await details.getByText('宿主已接受；不代表 Agent 已继续执行',{exact:false}).waitFor();
  await details.locator('.pill.completed').waitFor();
  const old=details.getByRole('button',{name:/earlier\.png/});
  await old.waitFor();
  await details.getByRole('button',{name:'重新读取输出及投递状态'}).click();
  await old.waitFor({state:'detached'});
  assert.equal(reads,2);
  assert.deepEqual(errors,[]);
});

test('Studio settings require fresh approval after a notification target change and serialize saves',opts,async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  t.after(release.resolve);
  let settings={};
  const writes=[];
  const {f,errors}=await fixture(t,{handler:async(name,args)=>{
    if(name==='comfyui_ui_state')return state(settings);
    assert.equal(name,'comfyui_ui_settings_action');
    assert.equal(args.action,'save');
    writes.push(args.settings);
    started.resolve();
    await release.promise;
    settings={...settings,...args.settings};
    return reply({ok:true,settings});
  }});
  await f.getByRole('button',{name:'设置',exact:true}).click();
  const mode=f.getByLabel(/任务完成通知策略/);
  const save=f.getByRole('button',{name:'保存设置',exact:true});
  const confirm=f.getByRole('button',{name:'确认保存完成通知策略'});
  await mode.selectOption('sidecar_send_message');
  await save.click();
  await confirm.waitFor();
  await mode.selectOption('sidecar_new_conversation');
  await confirm.waitFor({state:'detached'});
  assert.deepEqual(writes,[]);
  await mode.selectOption('sidecar_send_message');
  await save.click();
  await f.getByText(/可能续接原对话/).waitFor();
  await mode.selectOption('sidecar_new_conversation');
  await confirm.waitFor({state:'detached'});
  await save.click();
  await f.getByText(/可能启动新对话/).waitFor();
  await confirm.click();
  await started.promise;
  assert.equal(await mode.isDisabled(),true);
  assert.equal(await save.isDisabled(),true);
  assert.equal(await confirm.isDisabled(),true);
  release.resolve();
  await f.getByText('设置已保存。',{exact:true}).waitFor();
  assert.deepEqual(writes,[{notifyMode:'sidecar_new_conversation'}]);
  assert.equal(await mode.inputValue(),'sidecar_new_conversation');
  assert.deepEqual(errors,[]);
});

test('inline card drops private preview and error on a same-job progress-only update',opts,async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  t.after(()=>release.resolve());
  const current=job('running',4,{
    preview:{dataUrl:'data:image/png;base64,iVBORw0KGgo='},error:{message:'previous full-view diagnostic'},
  });
  const restricted=job('unresolved',5,{progress:{percent:null,isDeterminate:false,label:'Progress-only observation'}});
  delete restricted.outputs;
  delete restricted.workflowName;
  const {f,errors}=await fixture(t,{file:'inline-card.html',initial:{job:current},async handler(name,args){
    assert.equal(name,'comfyui_watch_job');
    assert.equal(args.jobId,current.id);
    started.resolve();
    await release.promise;
    return reply({job:restricted,progressOnly:true,revision:5});
  }});
  await started.promise;
  await f.locator('.inline-media-stage img').waitFor();
  await f.getByText(/previous full-view diagnostic/).waitFor();
  release.resolve();
  await f.getByText('Progress-only observation',{exact:true}).waitFor();
  assert.equal(await f.locator('.inline-media-stage').count(),0);
  assert.equal(await f.getByText(/previous full-view diagnostic/).count(),0);
  assert.equal(await f.getByRole('button',{name:'核对原任务结果'}).count(),0);
  assert.deepEqual(errors,[]);
});

test('Studio requires saved-settings receipt and accepted post-save snapshot to agree',opts,async t=>{
  let settings={},attempt=0;
  const writes=[];
  const {f,errors}=await fixture(t,{handler(name,args){
    if(name==='comfyui_ui_state')return state(settings);
    assert.equal(name,'comfyui_ui_settings_action');
    assert.equal(args.action,'save');
    writes.push(args.settings);
    // A different process has already superseded the first receipt, so
    // the requested setting cannot yet be confirmed in the visible state.
    if(++attempt>1)settings={...settings,...args.settings};
    return reply({ok:true,settings:args.settings});
  }});
  await f.getByRole('button',{name:'设置',exact:true}).click();
  const mode=f.getByLabel(/任务完成通知策略/);
  const save=f.getByRole('button',{name:'保存设置',exact:true});
  const confirm=f.getByRole('button',{name:'确认保存完成通知策略'});
  await mode.selectOption('sidecar_new_conversation');
  await save.click();
  await confirm.click();
  const stale=f.getByText(/未核实这些设置已保存/), saved=f.getByText('设置已保存。',{exact:true});
  await stale.or(saved).waitFor();
  assert.equal(await saved.count(),0,'the stale snapshot must not produce a success claim');
  assert.equal(await mode.inputValue(),'sidecar_new_conversation','unverified write retains the draft');
  await save.click();
  await confirm.click();
  await f.getByText('设置已保存。',{exact:true}).waitFor();
  assert.deepEqual(writes,[{notifyMode:'sidecar_new_conversation'},{notifyMode:'sidecar_new_conversation'}]);
  assert.deepEqual(errors,[]);
});
