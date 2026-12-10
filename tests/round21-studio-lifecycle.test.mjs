import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root=process.env.AGY_TEST_PLUGIN_ROOT||process.env.AGY_BUNDLE_DIR||fileURLToPath(new URL('../',import.meta.url));
let executable;
for (const candidate of [process.env.AGY_CHROMIUM,chromium.executablePath(),'/usr/bin/chromium'].filter(Boolean)) {
  try {
    await access(candidate);
    if(process.platform==='win32'||spawnSync(candidate,['--version'],{timeout:4000}).status===0){executable=candidate;break;}
  } catch {}
}
const opts={timeout:24000,skip:executable?false:'No Chromium (set AGY_CHROMIUM)'};
const reply=body=>({content:[{type:'text',text:JSON.stringify(body)}],structuredContent:body});
const a='http://127.0.0.1:8188',b='http://127.0.0.1:8000';
const flow={id:'fixture-flow',name:'Fixture flow',updatedAt:'2026-12-10T08:00:00.000Z',category:'image',
  sourceFormat:'api',description:'',nodeCount:1,tags:[],loadArea:[],skillFiles:[],params:[]};

async function fixture(t,handler,{workflow=flow,assets=[]}={}){
  const html=await readFile(join(root,'dist/ui/studio.html'),'utf8');
  const bridge=await readFile(new URL('./ui/pipeline-host.mjs',import.meta.url),'utf8');
  const server=createServer((req,res)=>{
    res.setHeader('content-type',req.url==='/bridge'?'text/javascript':'text/html;charset=utf-8');
    res.end(req.url==='/bridge'?bridge:req.url==='/studio'?html:
      '<!doctype html><meta charset="utf-8"><iframe sandbox="allow-scripts" style="width:100%;height:96vh"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const browser=await chromium.launch({headless:true,executablePath:executable});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1050,height:900}});
  page.setDefaultTimeout(7000);
  const errors=[],calls=[],aborts=[];
  let endpoint=a;
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('initialScene',()=>reply({initialTab:'workflows',focusWorkflowId:flow.id}));
  await page.exposeFunction('abortRelay',id=>{aborts.push(id);});
  await page.exposeFunction('proxyTool',(id,{name,arguments:args})=>{
    calls.push({id,name,args});
    if(name==='comfyui_ui_state')return reply({ws:{connected:true},settings:{language:'en'},activeComfyUrl:endpoint,
      jobs:[],assets,workflows:[workflow],logs:[]});
    return handler(name,args,id);
  });
  await page.goto('http://127.0.0.1:'+server.address().port);
  const f=page.frameLocator('iframe');
  await f.getByRole('button',{name:'Run Workflow',exact:true}).waitFor();
  const emit=(packet)=>page.evaluate(data=>document.querySelector('iframe').contentWindow.postMessage({
    ...data,jsonrpc:'2.0',
  },'*'),packet);
  return {page,f,errors,calls,aborts,emit,switchDevice:async next=>{
    endpoint=next;
    await emit({method:'ui/notifications/tool-result',params:reply({})});
    await f.locator('.endpoint-tag').filter({hasText:next}).first().waitFor();
  }};
}

const defer = t=>{
  const gate=Promise.withResolvers();
  t.after(()=>gate.resolve());
  return gate;
};

test('Studio teardown acknowledges the host, cancels pending preflight and never submits a late result',opts,async t=>{
  const validation=defer(t),observed=defer(t);
  const {page,f,errors,calls,aborts,emit}=await fixture(t,async(name,args,id)=>{
    assert.equal(name,'comfyui_ui_workflow_action');
    if(args.action==='validate'){
      observed.resolve(id);await validation.promise;
      return reply({validation:{valid:true,liveValidated:true,executionPlan:{workflowUpdatedAt:flow.updatedAt,comfyUrl:a}}});
    }
    return reply({job:{id:'unexpected-submission'}});
  });
  await f.getByRole('button',{name:'Run Workflow',exact:true}).click();
  const id=await observed.promise;
  await page.evaluate(()=>{
    const frame=document.querySelector('iframe').contentWindow;
    window.addEventListener('message',event=>{
      if(event.source===frame && event.data?.id==='request-teardown')window.teardownReply=event.data;
    });
  });
  await emit({id:'request-teardown',method:'ui/resource-teardown',params:{}});
  await page.waitForFunction(()=>!!window.teardownReply?.result);
  await t.waitFor(()=>aborts.includes(id));
  validation.resolve();
  const run=f.getByRole('button',{name:'Run Workflow',exact:true});
  await t.waitFor(async()=>assert.equal(await run.isEnabled(),true));
  assert.equal(calls.filter(c=>c.args.action==='run').length,0);
  assert.deepEqual(errors,[]);
});

test('Studio does not submit a preflighted run after leaving and returning to the workflow, even with identical values',opts,async t=>{
  const validation=defer(t),observed=defer(t);
  const {f,errors,calls}=await fixture(t,async(name,args)=>{
    assert.equal(name,'comfyui_ui_workflow_action');
    if(args.action==='validate'){
      observed.resolve();await validation.promise;
      return reply({validation:{valid:true,liveValidated:true,executionPlan:{workflowUpdatedAt:flow.updatedAt,comfyUrl:a}}});
    }
    return reply({job:{id:'unexpected-submission'}});
  });
  await f.getByRole('button',{name:'Run Workflow',exact:true}).click();
  await observed.promise;
  await f.getByRole('button',{name:/Assets/}).click();
  await f.getByRole('button',{name:/Workflows/}).click();
  validation.resolve();
  const run=f.getByRole('button',{name:'Run Workflow',exact:true});
  await t.waitFor(async()=>assert.equal(await run.isEnabled(),true));
  assert.equal(calls.filter(c=>c.args.action==='run').length,0);
  assert.deepEqual(errors,[]);
});

test('Studio ignores output choices from a previous device visit and never silently widens an explicit selection',opts,async t=>{
  const firstReply=defer(t),firstIssued=defer(t);
  let reads=0;
  const {f,switchDevice,errors,calls}=await fixture(t,async(name,args)=>{
    assert.equal(name,'comfyui_get_workflow');assert.equal(args.includeOutputNodes,true);
    if(++reads===1){
      firstIssued.resolve();await firstReply.promise;
      return reply({...flow,liveCatalogAvailable:true,outputNodes:[{id:'3',title:'Stale device option'}]});
    }
    return reply({...flow,liveCatalogAvailable:true,outputNodes:[{id:'4',title:'Fresh device option'}]});
  });
  const select=f.getByRole('button',{name:'选择输出节点'});
  await select.click();await firstIssued.promise;
  await switchDevice(b);await switchDevice(a);
  await select.click();
  const choice=f.getByLabel('Fresh device option · 4');
  await choice.check();
  firstReply.resolve();
  await choice.click();
  const all=f.getByRole('button',{name:'Confirm all outputs'});
  await all.waitFor();
  assert.equal(await choice.isChecked(),true);
  assert.match(await f.locator('body').innerText(),/Selected output IDs: 4/);
  assert.equal(await f.getByLabel('Stale device option · 3').count(),0);
  assert.equal(await f.getByRole('button',{name:'Run Workflow',exact:true}).isDisabled(),true);
  await all.click();
  assert.equal(await choice.isChecked(),false);
  assert.equal(calls.filter(c=>c.args.action==='run').length,0);
  assert.deepEqual(errors,[]);
});

test('only the current device visit can populate a paged workflow output window',opts,async t=>{
  const firstReply=defer(t),firstIssued=defer(t);
  let reads=0;
  const {f,switchDevice,errors}=await fixture(t,async(name,args)=>{
    assert.equal(name,'comfyui_ui_workflow_action');assert.equal(args.action,'read_editor');
    const {kind,offset,limit}=args.editorView,{id,updatedAt}=flow;
    if(kind==='parameters')return reply({id,updatedAt,parameterPage:{items:[],offset,limit,total:0}});
    assert.equal(kind,'outputs');
    const old=++reads===1;
    if(old){firstIssued.resolve();await firstReply.promise;}
    return reply({id,updatedAt,outputPage:{items:[{id:'3',title:old?'Previous page':'Current page'}],offset,
      limit,total:1,catalogState:'available',revision:'catalog-r1'}});
  },{workflow:{...flow,editorPaging:true}});
  const select=f.getByRole('button',{name:'选择输出节点'});
  await select.click();await firstIssued.promise;
  await switchDevice(b);await switchDevice(a);
  assert.equal(await f.getByRole('button',{name:'Close outputs',exact:true}).count(),0);
  await select.click();
  await f.getByLabel('Current page · 3').waitFor();
  firstReply.resolve();
  assert.equal(await f.getByLabel('Previous page · 3').count(),0);
  assert.deepEqual(errors,[]);
});

test('Studio thumbnails do not turn a tool reply into an outbound browser media request',opts,async t=>{
  const asset={id:'fixture-asset',jobId:'fixture-job',filename:'sample.png',workflowName:flow.name,kind:'image'};
  const {page,f,errors,calls}=await fixture(t,(name,args)=>{
    assert.equal(name,'comfyui_ui_job_media');assert.equal(args.assetId,asset.id);
    return reply({dataUrl:'https://fixture.invalid/not-mcp-media.png'});
  },{assets:[asset]});
  const requests=[];
  await page.route('https://fixture.invalid/**',route=>{requests.push(route.request().url());return route.abort();});
  await f.getByRole('button',{name:/Assets/}).click();
  await t.waitFor(()=>assert.ok(calls.some(c=>c.name==='comfyui_ui_job_media')));
  await f.getByRole('button',{name:'sample.png',exact:true}).waitFor();
  await page.waitForLoadState('networkidle');
  assert.equal(await f.locator('img[src*="fixture.invalid"]').count(),0);
  assert.deepEqual(requests,[]);
  assert.deepEqual(errors,[]);
});
