// Real Chromium, test MCP Apps host. No signed-in Antigravity context.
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
for(const candidate of [process.env.AGY_CHROMIUM,chromium.executablePath(),'/usr/bin/chromium'].filter(Boolean)){
  try{
    await access(candidate);
    if(process.platform==='win32'||spawnSync(candidate,['--version'],{timeout:4000}).status===0){executable=candidate;break;}
  }catch{}
}
const opts={timeout:20000,skip:executable?false:'No Chromium (set AGY_CHROMIUM)'};
const reply=(body,isError=false)=>({content:[{type:'text',text:JSON.stringify(body)}],structuredContent:body,...(isError?{isError:true}:{})});

async function fixture(t,{handler,initial={},file='studio.html'}){
  const html=await readFile(join(root,'dist/ui',file),'utf8');
  const bridge=(await readFile(new URL('./ui/pipeline-host.mjs',import.meta.url),'utf8'))
    .replace("  if (e.source", `  if(e.source===app.contentWindow && e.data?.id==='close-fixture' && 'result' in e.data){
    records.teardownAcknowledged=true;
    return;
  }
  if (e.source`)
    .replace("if (method === 'ui/message') {", `if(method==='ui/notifications/size-changed'){
      (records.sizes??=[]).push(params);
      return;
    }
    if(method==='com.google.antigravity/toggle-aux-pane'){
      (records.files??=[]).push(params);
      emit({id,result:{}});
      return;
    }
    if (method === 'ui/message') {`)
    .replace('emit({ id, result });',`emit({ id, result });
    if(['comfyui_create_receipt','comfyui_output_path'].includes(params.name))emit({method:'ui/notifications/host-context-changed',params:{theme:'dark'}});`);
  const server=createServer((req,res)=>{
    res.setHeader('content-type',req.url==='/bridge'?'text/javascript':'text/html;charset=utf-8');
    res.end(req.url==='/bridge'?bridge:req.url==='/studio'?html:
      '<!doctype html><meta charset="utf-8"><iframe sandbox="allow-scripts" style="width:100%;height:96vh"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const browser=await chromium.launch({headless:true,executablePath:executable});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:540,height:750}});
  page.setDefaultTimeout(5000);
  const errors=[],calls=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.exposeFunction('initialScene',()=>reply(initial));
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('proxyTool',(_id,{name,arguments:args})=>{
    calls.push({name,args});return handler(name,args);
  });
  await page.goto('http://127.0.0.1:'+server.address().port);
  return {page,f:page.frameLocator('iframe'),errors,calls};
}
const job=(id,status='completed')=>({id,workflowName:'Workflow '+id,status,outputs:[],
  createdAt:'2026-12-10T08:00:00Z',progress:{percent:100,isDeterminate:true,label:'Observed progress'}});
const asset=(id)=>({id,jobId:'original-job',filename:id+'.png',workflowName:'Selected asset flow',kind:'image'});
const scene=(data={})=>({ws:{connected:true},settings:{language:'en'},jobs:[],assets:[],logs:[],workflows:[],...data});

test('inline size follows the mounted card and stops when host teardown is acknowledged',opts,async t=>{
  const original={...job('inline','failed'),error:{message:'Wrapped error evidence. '.repeat(120)}};
  const {page,f,errors,calls}=await fixture(t,{file:'inline-card.html',initial:{job:original},handler:()=>assert.fail('terminal launch must not poll')});
  await f.getByText('Workflow inline',{exact:true}).waitFor();
  const actual=(await f.locator('.inline-wrap').boundingBox()).height;
  assert.ok(actual>200,actual);
  await t.waitFor(async()=>assert.equal(await page.evaluate(()=>window.records.sizes?.at(-1)?.height),Math.min(620,Math.ceil(actual))));
  assert.equal(await page.evaluate(()=>window.records.sizes.at(-1).width),460);
  await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
    jsonrpc:'2.0',id:'close-fixture',method:'ui/resource-teardown',params:{},
  },'*'));
  await t.waitFor(async()=>assert.equal(await page.evaluate(()=>window.records.teardownAcknowledged),true));
  const sizeCount=await page.evaluate(()=>window.records.sizes.length);
  await page.setViewportSize({width:350,height:750});
  await t.waitFor(async()=>assert.ok((await f.locator('.inline-wrap').boundingBox()).width<350));
  // Let after-layout size notifications cross the frame boundary.
  await f.locator('html').evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await page.evaluate(()=>window.records.sizes.length),sizeCount);
  assert.deepEqual(calls,[]);assert.deepEqual(errors,[]);
});

test('paging shows only the requested job and asset pages, and retires an old asset delete confirmation',opts,async t=>{
  const jobs=Promise.withResolvers(),assets=Promise.withResolvers();
  t.after(()=>{jobs.resolve();assets.resolve();});
  const {f,errors,calls}=await fixture(t,{handler:async(name,args)=>{
    if(name==='comfyui_ui_job_media')return reply({});
    assert.equal(name,'comfyui_ui_state');
    if(args.jobOffset)await jobs.promise;
    if(args.assetOffset)await assets.promise;
    return reply(scene({
      jobs:[job(args.jobOffset?'page-two':'page-one')],jobOffset:args.jobOffset||0,jobTotal:42,jobNextOffset:args.jobOffset?undefined:40,
      assets:args.assetOffset?[asset('asset-two')]:[asset('asset-one')],assetOffset:args.assetOffset||0,
      assetTotal:62,assetNextOffset:args.assetOffset?undefined:60,
    }));
  }});
  await f.getByText('Workflow page-one',{exact:true}).waitFor();
  await f.getByRole('button',{name:'下一页任务'}).click();
  await f.getByText('Reading the requested page…',{exact:true}).waitFor();
  assert.equal(await f.getByText('Workflow page-one',{exact:true}).count(),0);
  jobs.resolve();
  await f.getByText('Workflow page-two',{exact:true}).waitFor();
  await f.getByRole('button',{name:/Assets/}).click();
  await f.getByRole('button',{name:'asset-one.png',exact:true}).waitFor();
  await f.getByRole('button',{name:'Delete',exact:true}).click();
  await f.getByRole('button',{name:'Confirm Delete?',exact:true}).waitFor();
  await f.getByRole('button',{name:'下一页资产'}).click();
  await f.getByText('Reading the requested page…',{exact:true}).waitFor();
  assert.equal(await f.getByRole('button',{name:'asset-one.png',exact:true}).count(),0);
  assert.equal(await f.getByRole('button',{name:'Confirm Delete?',exact:true}).count(),0);
  assets.resolve();
  await f.getByRole('button',{name:'asset-two.png',exact:true}).waitFor();
  await f.getByRole('button',{name:'上一页资产'}).click();
  await f.getByRole('button',{name:'asset-one.png',exact:true}).waitFor();
  assert.equal(await f.getByRole('button',{name:'Confirm Delete?',exact:true}).count(),0);
  assert.equal(calls.filter(c=>c.name==='comfyui_ui_job_action').length,0);
  assert.deepEqual(errors,[]);
});

test('closing then reopening the same output cannot carry an earlier attachment approval into a new visit',opts,async t=>{
  const requested=Promise.withResolvers(),release=Promise.withResolvers();
  t.after(release.resolve);
  const {f,page,errors,calls}=await fixture(t,{handler:async(name,args)=>{
    if(name==='comfyui_ui_state')return reply(scene({assets:[asset('selected')]}));
    if(name==='comfyui_ui_job_media')return reply({});
    if(name==='comfyui_get_media')return reply({total:Buffer.from(image,'base64').length,offset:0,mime:'image/png',data:image});
    assert.equal(name,'comfyui_create_receipt');assert.equal(args.jobId,'original-job');
    requested.resolve();await release.promise;
    return reply({receipt:'1'.repeat(48)});
  }});
  await f.getByRole('button',{name:/Assets/}).click();
  const thumb=f.getByRole('button',{name:'selected.png',exact:true});
  await thumb.click();
  const attach=f.getByRole('button',{name:'将所选图片附到当前对话…',exact:true});
  await attach.click();
  await f.getByRole('button',{name:'确认发送所选图片',exact:true}).click();
  await requested.promise;
  await attach.press('Escape');
  await thumb.click();
  await attach.waitFor();
  release.resolve();
  await t.waitFor(async()=>assert.equal(await f.locator('html').getAttribute('data-theme'),'dark'));
  // The only reads are the two lightbox previews, not the attachment's 650 KiB read.
  assert.equal(calls.filter(c=>c.name==='comfyui_get_media').length,2);
  assert.deepEqual(await page.evaluate(()=>window.records.messages),[]);
  assert.deepEqual(errors,[]);
});

test('a failed requested list stays distinct from an empty page and retries its exact search', opts, async t=>{
  let failed=true;
  const {f,calls,errors}=await fixture(t,{handler(name,args){
    if(name==='comfyui_ui_job_media')return reply({});
    assert.equal(name,'comfyui_ui_state');
    if(args.assetSearch==='new' && failed)return reply({error:'Could not read this search.'},true);
    return reply(scene({assets:[asset(args.assetSearch==='new'?'new-output':'old-output')],assetTotal:1}));
  }});
  await f.getByRole('button',{name:/Assets/}).click();
  await f.getByRole('button',{name:'old-output.png',exact:true}).waitFor();
  await f.getByPlaceholder('搜索文件名、模型或工作流...').fill(' new ');
  await f.getByText('Could not read this search.',{exact:false}).waitFor();
  assert.equal(await f.getByRole('button',{name:'old-output.png',exact:true}).count(),0);
  failed=false;
  await f.getByRole('button',{name:'Retry list',exact:true}).click();
  await f.getByRole('button',{name:'new-output.png',exact:true}).waitFor();
  assert.equal(await f.getByText('Could not read this search.',{exact:false}).count(),0);
  assert.ok(calls.filter(x=>x.args.assetSearch==='new' && (x.args.assetOffset??0)===0).length>=2);
  assert.deepEqual(errors,[]);
});

test('gallery previews drain after missing images and never reuse a same-ID row from another job',opts,async t=>{
  const replacement=Promise.withResolvers(), unchanged=Promise.withResolvers();
  t.after(()=>{replacement.resolve();unchanged.resolve();});
  let changed=false;
  const initial=[
    {...asset('gone'),jobId:'first'},
    {...asset('oversized'),jobId:'second'},
    {...asset('kept'),jobId:'third'},
  ];
  const fresh={...initial[2],filename:'replacement.png',jobId:'new-owner'};
  const dataUrl='data:image/png;base64,'+image;
  const {f,page,calls,errors}=await fixture(t,{handler:async(name,args)=>{
    if(name==='comfyui_ui_state'){
      if(args.watchMs && !changed)await unchanged.promise;
      return reply(scene({revision:changed?'changed':'initial',assets:changed?[fresh]:initial}));
    }
    assert.equal(name,'comfyui_ui_job_media');
    if(args.assetId==='gone')return reply({error:'not available'},true);
    if(args.assetId==='oversized')return reply({tooLargeForInline:true});
    if(changed)await replacement.promise;
    return reply({dataUrl});
  }});
  await f.getByRole('button',{name:/Assets/}).click();
  const thumb=f.getByRole('button',{name:'kept.png',exact:true});
  await thumb.locator('img').waitFor({timeout:2800});
  const mediaCalls=()=>calls.filter(c=>c.name==='comfyui_ui_job_media').map(c=>c.args);
  changed=true;
  await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
    jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{structuredContent:{}},
  },'*'));
  const next=f.getByRole('button',{name:'replacement.png',exact:true});
  await next.waitFor();
  assert.equal(await next.locator('img').count(),0,'avoid displaying the earlier job’s bytes under the replacement row');
  await t.waitFor(()=>assert.ok(mediaCalls().some(c=>c.jobId==='new-owner')));
  assert.deepEqual(mediaCalls(),[...initial,fresh].map(row=>({assetId:row.id,jobId:row.jobId,mode:'asset'})));
  replacement.resolve();
  await next.locator('img').evaluate(el=>el.decode());
  assert.deepEqual(errors,[]);
});

test('text handoff to the agent follows the displayed queue page, not just the tab',opts,async t=>{
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  t.after(release.resolve);
  const output={id:'sample',kind:'image',filename:'sample.png'};
  const jobs=[{...job('old'),outputs:[output]},{...job('new'),outputs:[output]}];
  const {f,page,calls,errors}=await fixture(t,{handler:async(name,args)=>{
    if(name==='comfyui_ui_state'){
      const offset=args.jobOffset||0;
      return reply(scene({jobs:[jobs[offset?1:0]],jobOffset:offset,jobTotal:41,jobNextOffset:offset?null:40}));
    }
    assert.equal(name,'comfyui_create_receipt');
    if(args.jobId==='old'){
      entered.resolve();
      await release.promise;
    }
    return reply({receipt:'1'.repeat(48)});
  }});
  const send=f.getByRole('button',{name:'Send to Chat',exact:true});
  const messages=()=>page.evaluate(()=>window.records.messages);
  await send.click();
  await entered.promise;
  await f.getByRole('button',{name:'下一页任务'}).click();
  await f.getByText('Workflow new',{exact:true}).waitFor();
  release.resolve();
  // The host deliberately changes the theme after relaying the pending
  // receipt; wait for the response to cross the iframe boundary.
  await t.waitFor(async()=>assert.equal(await f.locator('html').getAttribute('data-theme'),'dark'));
  assert.deepEqual(await messages(),[]);
  await send.click();
  await t.waitFor(async()=>assert.equal((await messages()).length,1));
  assert.match((await messages())[0].content[0].text,/ComfyUI 任务 new/);
  assert.deepEqual(calls.filter(c=>c.name==='comfyui_create_receipt').map(c=>c.args.jobId),['old','new']);
  assert.deepEqual(errors,[]);
});

test('an exact file lookup cannot open an earlier first output after the row has changed',opts,async t=>{
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  t.after(release.resolve);
  let replaced=false;
  const output=name=>({id:name,kind:'image',filename:name+'.png',localPath:'/authorized/'+name+'.png'});
  const {f,page,calls,errors}=await fixture(t,{handler:async(name,args)=>{
    if(name==='comfyui_ui_state'){
      const selected=replaced?'replacement':'previous';
      return reply(scene({jobs:[{...job('same-job'),workflowName:selected,outputs:[output(selected)]}]}));
    }
    assert.equal(name,'comfyui_output_path');
    if(args.outputId==='previous'){
      entered.resolve();await release.promise;
    }
    return reply({path:output(args.outputId).localPath});
  }});
  const files=()=>page.evaluate(()=>window.records.files??[]);
  const open=f.getByRole('button',{name:'Open File in Antigravity',exact:true});
  await open.click();
  await entered.promise;
  replaced=true;
  await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
    jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{structuredContent:{}},
  },'*'));
  await f.getByText('replacement',{exact:true}).waitFor();
  release.resolve();
  await t.waitFor(async()=>assert.equal(await f.locator('html').getAttribute('data-theme'),'dark'));
  assert.deepEqual(await files(),[]);
  await open.click();
  await t.waitFor(async()=>assert.deepEqual(await files(),[{tabType:'fileView',uri:'file:///authorized/replacement.png'}]));
  assert.deepEqual(calls.filter(c=>c.name==='comfyui_output_path').map(c=>c.args),['previous','replacement'].map(
    outputId=>({jobId:'same-job',outputId,openDirectory:false})));
  assert.deepEqual(errors,[]);
});
