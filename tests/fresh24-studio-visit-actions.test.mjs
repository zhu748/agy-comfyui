import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root=process.env.AGY_TEST_PLUGIN_ROOT||process.env.AGY_BUNDLE_DIR||fileURLToPath(new URL('../',import.meta.url));
let executable;
for(const p of [process.env.AGY_CHROMIUM,chromium.executablePath(),'/usr/bin/chromium'].filter(Boolean)){
  try{await access(p);if(process.platform==='win32'||spawnSync(p,['--version'],{timeout:4000}).status===0){executable=p;break;}}catch{}
}
const opts={timeout:26000,skip:!executable&&'No Chromium (set AGY_CHROMIUM)'};
const reply=structuredContent=>({structuredContent});
const flow={id:'flow_a',name:'Source workflow',category:'image',sourceFormat:'api',tags:[],params:[],loadArea:[],
  skillFiles:[],nodeCount:1,updatedAt:'2026-12-10T08:00:00Z'};
const key='5'.repeat(32);
const visible=(f,name)=>f.getByRole('button',{name,exact:true});
const defer=t=>{const r=Promise.withResolvers();t.after(()=>r.resolve());return r;};

async function fixture(t, {start='queue', snapshot, tool}) {
  const html=await readFile(join(root,'dist/ui/studio.html'),'utf8');
  const host=(await readFile(new URL('./ui/pipeline-host.mjs',import.meta.url),'utf8'))
    .replace('serverTools: {}, message:', 'serverTools: {}, downloadFile: {}, message:')
    .replace("    if (method === 'ui/message') {",`
    if (method === 'ui/download-file') {
      await window.downloadRelay(params);
      emit({ id, result: {} });
      return;
    }
    if (method === 'ui/message') {`);
  const server=createServer((req,res)=>{
    res.setHeader('content-type',req.url==='/bridge'?'text/javascript':'text/html;charset=utf-8');
    res.end(req.url==='/bridge'?host:req.url==='/studio'?html:
      '<!doctype html><meta charset="utf-8"><iframe sandbox="allow-scripts" style="width:100%;height:96vh"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((r,j)=>server.once('error',j).listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));
  const browser=await chromium.launch({executablePath:executable});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1050,height:900}});
  page.setDefaultTimeout(6000);
  const errors=[],calls=[],downloads=[];
  page.on('pageerror',err=>errors.push(err.message));
  await page.exposeFunction('initialScene',()=>reply({initialTab:start,focusWorkflowId:flow.id}));
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('downloadRelay',params=>downloads.push(params));
  await page.exposeFunction('proxyTool',(_id,{name,arguments:args})=>{
    if(name==='comfyui_ui_state')return reply({ws:{connected:true},settings:{language:'zh-CN'},
      activeComfyUrl:'http://127.0.0.1:8188',jobs:[],assets:[],workflows:[flow],logs:[],...snapshot?.()});
    calls.push([name,args]);
    return tool(name,args);
  });
  await page.goto('http://127.0.0.1:'+server.address().port);
  return {f:page.frameLocator('iframe'),calls,downloads,errors};
}

test('legacy link queued behind three other RPCs cannot carry an old code into a later settings visit',opts,async t=>{
  const release=defer(t);let linkedLegacy=false;
  const batches=['a','b','c'].map(c=>({id:'batch_'+c.repeat(32),name:'Busy '+c,createdAt:'2026-01-01',
    paused:false,canceled:false,waitingForDevice:false,entries:[{jobId:'job_'+c.repeat(32),status:'staged'}]}));
  const {f,calls,errors}=await fixture(t,{snapshot:()=>({linkedLegacy,batches}),tool:async(name,args)=>{
    if(name==='comfyui_batch_control'){await release.promise;return reply({batch:{id:args.batchId,paused:true}});}
    assert.equal(name,'comfyui_ui_settings_action');
    assert.equal(args.action,'link_legacy');
    linkedLegacy=true;
    return reply({linkedLegacy,submitted:false});
  }});
  for(const c of ['a','b','c'])await visible(f.locator('.batch-card').filter({hasText:'Busy '+c}),'暂停提交').click();
  await t.waitFor(()=>assert.equal(calls.length,3));
  const tabs=f.locator('.tab-btn');
  await tabs.nth(3).click();
  const legacy=f.getByText('恢复旧版数据（可选）',{exact:true});
  await legacy.click();
  await f.getByLabel('旧版会话码').fill(key);
  const link=visible(f,'恢复此会话的记录');
  await link.click();
  assert.equal(calls.length,3,'confirmed click is waiting for the iframe RPC queue');
  await tabs.nth(2).click();
  await tabs.nth(3).click();
  await legacy.click();
  release.resolve();
  await t.waitFor(async()=>assert.equal(await link.isEnabled(),true));
  assert.deepEqual(calls.map(([,a])=>a.action),['pause','pause','pause'],'retired visit never transmits the old code');
  await f.getByLabel('旧版会话码').fill(key);
  await link.click();
  await f.getByText('已关联旧记录。',{exact:true}).waitFor();
  await f.getByText('旧记录已在同一套列表中显示；未重新运行任务。',{exact:true}).waitFor();
  assert.equal(calls.at(-1)[1].sessionKey,key);
  assert.deepEqual(errors,[]);
});

test('legacy link with neither expected receipt nor current state evidence does not claim it succeeded',opts,async t=>{
  const {f,calls,errors}=await fixture(t,{start:'settings',tool:(name,args)=>{
    assert.equal(name,'comfyui_ui_settings_action');
    assert.equal(args.action,'link_legacy');
    return reply({ok:true});
  }});
  await f.getByText('恢复旧版数据（可选）',{exact:true}).click();
  const field=f.getByLabel('旧版会话码');
  await field.fill(key);
  await visible(f,'恢复此会话的记录').click();
  await f.getByText(/未核实旧版资料关联结果/).waitFor();
  assert.equal(await field.inputValue(),key,'a contradictory reply is not evidence to clear the retry input');
  assert.equal(await f.getByText(/旧记录已在同一套列表中显示/).count(),0);
  assert.equal(calls.length,1);
  assert.deepEqual(errors,[]);
});

test('Studio only hands a preset ZIP to the host for the workflow visit that requested it',opts,async t=>{
  const issued=defer(t), release=defer(t);let exports=0;
  const {f,downloads,errors}=await fixture(t,{start:'workflows',tool:async(name,args)=>{
    assert.equal(name,'comfyui_ui_workflow_action');
    assert.deepEqual(args,{action:'export_zip',workflowId:flow.id});
    const first=++exports===1;
    if(first){issued.resolve();await release.promise;}
    return reply({ok:true,filename:first?'expired.zip':'verified.zip',base64:'UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA=='});
  }});
  const exportZip=visible(f,'导出 .zip'),tabs=f.locator('.tab-btn');
  await exportZip.click();
  await issued.promise;
  await tabs.nth(2).click();
  await tabs.nth(1).click();
  await exportZip.waitFor();
  release.resolve();
  await exportZip.click();
  await t.waitFor(()=>assert.ok(downloads.some(x=>x.contents[0].resource.uri.endsWith('/verified.zip'))));
  assert.deepEqual(downloads.map(x=>x.contents[0].resource.uri),['ui://agy-comfyui/exports/verified.zip']);
  assert.equal(exports,2);
  assert.deepEqual(errors,[]);
});
