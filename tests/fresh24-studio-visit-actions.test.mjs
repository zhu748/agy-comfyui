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
  return {page,f:page.frameLocator('iframe'),calls,downloads,errors};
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

test('queued Studio memory controls cannot drift to a different device',opts,async t=>{
  const release=defer(t),started=defer(t);let endpoint='http://127.0.0.1:8188';
  const batches=['d','e','f'].map(c=>({id:'batch_'+c.repeat(32),name:'Busy '+c,createdAt:'2026-01-01',
    paused:false,canceled:false,waitingForDevice:false,entries:[{jobId:'job_'+c.repeat(32),status:'staged'}]}));
  const {f,calls,errors}=await fixture(t,{snapshot:()=>({activeComfyUrl:endpoint,batches}),tool:async(name,args)=>{
    if(name==='comfyui_batch_control'){await release.promise;return reply({batch:{id:args.batchId,paused:true}});}
    started.resolve();
    return reply({ok:true,action:args.action,comfyUrl:endpoint,receipt:{requestStatus:'acknowledged',verificationStatus:'not_checked'}});
  }});
  for(const c of ['d','e','f'])await visible(f.locator('.batch-card').filter({hasText:'Busy '+c}),'暂停提交').click();
  await t.waitFor(()=>assert.equal(calls.length,3));
  const memory=visible(f,'释放显存');
  await memory.click();
  endpoint='http://127.0.0.1:8189';
  // Change the server endpoint before the old click can leave the iframe queue.
  // The queued click must still carry the previously displayed endpoint.
  release.resolve();
  await started.promise;
  assert.deepEqual(calls.at(-1),['comfyui_ui_job_action',{action:'free_memory',expectedComfyUrl:'http://127.0.0.1:8188'}]);
  assert.deepEqual(errors,[]);
});

test('memory control only reports an exact acknowledgement and holds a single flight',opts,async t=>{
  const sent=defer(t),release=defer(t);let wrong=true;
  const endpoint='http://127.0.0.1:8188';
  const {f,calls,errors}=await fixture(t,{tool:async(name,args)=>{
    assert.equal(name,'comfyui_ui_job_action');
    if(wrong){sent.resolve();await release.promise;}
    return reply({ok:true,action:args.action,comfyUrl:wrong?'http://127.0.0.1:8189':endpoint,
      receipt:{requestStatus:'acknowledged',verificationStatus:'not_checked'}});
  }});
  const cache=visible(f,'仅清缓存'),memory=visible(f,'释放显存');
  await cache.click();await sent.promise;
  assert.equal(await memory.isEnabled(),false);
  assert.equal(await cache.isEnabled(),false);
  assert.equal(calls.length,1);
  release.resolve();
  await f.getByText('未核实所选设备的内存操作响应；请先核对原设备。',{exact:true}).waitFor();
  wrong=false;
  await memory.click();
  await f.getByText('ComfyUI 已响应内存操作请求；未验证显存或内存实际释放。',{exact:true}).waitFor();
  assert.deepEqual(calls.map(([,a])=>a),[
    {action:'free_memory_only',expectedComfyUrl:endpoint},{action:'free_memory',expectedComfyUrl:endpoint}
  ]);
  assert.deepEqual(errors,[]);
});

test('an unrelated settings receipt cannot clear or claim to save the edited draft',opts,async t=>{
  let timeout=300, confirms=false;
  const {f,calls,errors}=await fixture(t,{start:'settings',snapshot:()=>({
    settings:{language:'zh-CN',defaultTimeoutSec:timeout},
  }),tool:(name,args)=>{
    assert.equal(name,'comfyui_ui_settings_action');
    if(confirms)timeout=args.settings.defaultTimeoutSec;
    return reply({ok:true,settings:{defaultTimeoutSec:timeout}});
  }});
  const field=f.getByRole('spinbutton');
  const save=visible(f,'保存设置');
  await field.fill('42');
  await save.click();
  await f.getByText('未核实这些设置已保存。已保留草稿，请先检查服务端设置。',{exact:true}).waitFor();
  assert.equal(await field.inputValue(),'42');
  assert.equal(await f.getByText('设置已保存。',{exact:true}).count(),0);
  confirms=true;
  await save.click();
  await f.getByText('设置已保存。',{exact:true}).waitFor();
  assert.deepEqual(calls.map(([,a])=>a),Array(2).fill({action:'save',settings:{defaultTimeoutSec:42}}));
  assert.equal(await field.inputValue(),'42');
  assert.deepEqual(errors,[]);
});

test('workflow import is keyboard-modal, deactivates the underlying Studio and restores focus on Escape',opts,async t=>{
  const {f,calls,errors}=await fixture(t,{start:'workflows',tool(){
    assert.fail('Opening and closing import without submitting must not dispatch a tool');
  }});
  const opener=visible(f,'导入 JSON');
  await opener.click();
  const dialog=f.getByRole('dialog',{name:'导入 ComfyUI 工作流 JSON'});
  await dialog.waitFor();
  await t.waitFor(async()=>assert.equal(await dialog.evaluate(el=>el.contains(document.activeElement)),true));
  // Focus must not walk out into the Studio queue/device controls.
  const close=dialog.getByRole('button',{name:'关闭导入窗口',exact:true});
  await close.press('Shift+Tab');
  await t.waitFor(async()=>assert.equal(await dialog.evaluate(el=>el.contains(document.activeElement) ||
    document.activeElement===document.body),true));
  const toolbar=f.locator('.topbar .btn').first();
  await toolbar.evaluate(el=>el.focus());
  assert.equal(await toolbar.evaluate(el=>el===document.activeElement),false,'underlying controls are inert, not only visually covered');
  await close.press('Escape');
  await dialog.waitFor({state:'detached'});
  assert.equal(await opener.evaluate(el=>el===document.activeElement),true);
  assert.deepEqual(calls,[]);
  assert.deepEqual(errors,[]);
});

test('asset lightbox is modal over job details, preserving the exact output and focus on close',opts,async t=>{
  const output={id:'output_1',filename:'sample.png',kind:'image',type:'output',subfolder:'',sizeBytes:68,mimeType:'image/png'};
  const job={id:'job_'+ 'b'.repeat(32), status:'completed', workflowId:flow.id, workflowName:'Nested asset job',
    createdAt:'2026-12-10T08:00:00Z', progress:{percent:100,label:'Complete'}, outputs:[output]};
  const {f,calls,errors}=await fixture(t,{snapshot:()=>({jobs:[job]}),tool:(name,args)=>{
    if(name==='comfyui_get_job')return reply({job});
    if(name==='comfyui_get_outputs')return reply({jobId:job.id,assets:[]});
    assert.equal(name,'comfyui_get_media');
    assert.equal(args.jobId,job.id);
    assert.equal(args.outputId,output.id);
    const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jp1sAAAAASUVORK5CYII=';
    return reply({mime:'image/png',total:Buffer.from(data,'base64').length,offset:0,data});
  }});
  const opener=visible(f,'任务详情');
  await opener.click();
  const details=f.getByRole('dialog',{name:'任务详情'});
  const asset=details.getByRole('button',{name:'查看 sample.png',exact:true});
  await asset.click();
  const lightbox=f.getByRole('dialog',{name:'sample.png',exact:true});
  await lightbox.waitFor();
  const close=lightbox.getByRole('button',{name:'关闭预览',exact:true});
  await t.waitFor(async()=>assert.equal(await close.evaluate(el=>document.activeElement===el),true));
  await close.press('Escape');
  await lightbox.waitFor({state:'detached'});
  assert.equal(await asset.evaluate(el=>document.activeElement===el),true);
  assert.equal(calls.filter(([name])=>name==='comfyui_get_job').length,1,'closing preview does not remount/re-read job details');
  const closeDetails=details.getByRole('button',{name:'关闭任务详情',exact:true});
  await closeDetails.press('Escape');
  await details.waitFor({state:'detached'});
  assert.equal(await opener.evaluate(el=>document.activeElement===el),true);
  assert.deepEqual(errors,[]);
});

test('pressing Enter on the workflow preset control opens the native file chooser',opts,async t=>{
  let workflows=[flow];
  const imported={...flow,id:'chosen_zip',name:'Keyboard-selected preset'};
  const bytes=Buffer.from('UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==','base64');
  const {f,page,calls,errors}=await fixture(t,{start:'workflows',snapshot:()=>({workflows}),tool:(name,args)=>{
    assert.equal(name,'comfyui_ui_workflow_action');
    assert.deepEqual(args,{action:'import_zip',zipBase64:bytes.toString('base64'),overwrite:false});
    workflows=[flow,imported];
    return reply({ok:true,workflow:imported});
  }});
  const input=visible(f,'导入 .zip 预设');
  const [chooser]=await Promise.all([page.waitForEvent('filechooser',{timeout:6000}),input.press('Enter')]);
  await chooser.setFiles({name:'fixture.zip',mimeType:'application/zip',buffer:bytes});
  await f.getByRole('button',{name:/Keyboard-selected preset/}).waitFor();
  assert.equal(calls.length,1);
  assert.deepEqual(errors,[]);
});

test('queued WebSocket reconnect cannot survive a Settings visit, but a new click pins its device',opts,async t=>{
  const release=defer(t);
  const endpoint='http://127.0.0.1:8188';
  const batches=['a','b','c'].map(c=>({id:'batch_'+c.repeat(32),name:'Active '+c,createdAt:'2026-01-01',
    paused:false,canceled:false,waitingForDevice:false,entries:[{jobId:'job_'+c.repeat(32),status:'staged'}]}));
  const {f,calls,errors}=await fixture(t,{snapshot:()=>({batches}),tool:async(name,args)=>{
    if(name==='comfyui_batch_control'){await release.promise;return reply({batch:{id:args.batchId,paused:true}});}
    assert.equal(name,'comfyui_ui_settings_action');
    return reply({ok:true,action:'reconnect_ws',reconnectRequested:true,comfyUrl:endpoint,ws:{connected:false}});
  }});
  const tabs=f.locator('.tab-btn');
  for(const c of ['a','b','c'])await visible(f.locator('.batch-card').filter({hasText:'Active '+c}),'暂停提交').click();
  await t.waitFor(()=>assert.equal(calls.length,3));
  await tabs.nth(3).click();
  const reconnect=visible(f,'重连 WS');
  await reconnect.click();
  assert.equal(calls.length,3);
  await tabs.nth(2).click();
  await tabs.nth(3).click();
  release.resolve();
  await t.waitFor(async()=>assert.equal(await reconnect.isEnabled(),true));
  await reconnect.click();
  await f.getByText('已请求原设备 WebSocket 重连；尚未核实连接已建立。',{exact:true}).waitFor();
  assert.deepEqual(calls.filter(([,args])=>args.action==='reconnect_ws'),[
    ['comfyui_ui_settings_action',{action:'reconnect_ws',expectedComfyUrl:endpoint}],
  ]);
  assert.deepEqual(errors,[]);
});
