import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { image } from './ui/media-fixtures.mjs';
import { mock } from './scoped/engine/mock.mjs';

const root=process.env.AGY_TEST_PLUGIN_ROOT||process.env.AGY_BUNDLE_DIR||fileURLToPath(new URL('../',import.meta.url));
let executable;
for(const candidate of [process.env.AGY_CHROMIUM,chromium.executablePath(),'/usr/bin/chromium'].filter(Boolean)){
  try{
    await access(candidate);
    if(process.platform==='win32'||spawnSync(candidate,['--version'],{timeout:4000}).status===0){executable=candidate;break;}
  }catch{}
}
const opts={timeout:18000,skip:executable?false:'No Chromium (set AGY_CHROMIUM)'};
const reply=(body,isError=false)=>({content:[{type:'text',text:JSON.stringify(body)}],structuredContent:body,...(isError?{isError:true}:{})});
const asset={id:'studio-index',jobId:'owner-job',outputId:'exact-output',filename:'chosen.png',workflowName:'Fixture',kind:'image',localPath:'/local/old-view/chosen.png'};
const scene={ws:{connected:true},settings:{language:'en'},jobs:[],assets:[asset],logs:[],workflows:[]};

async function fixture(t,handler,{getScene=()=>scene,openAsset=true}={}){
  const html=await readFile(join(root,'dist/ui/studio.html'),'utf8');
  const bridge=(await readFile(new URL('./ui/pipeline-host.mjs',import.meta.url),'utf8'))
    .replace("if (method === 'ui/message') {",`if(method === 'com.google.antigravity/toggle-aux-pane'){
      (records.panes??=[]).push(params);
      emit({id,result:{}});
      return;
    }
    if (method === 'ui/message') {`);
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
  page.setDefaultTimeout(6000);
  const errors=[],calls=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('initialScene',()=>reply({}));
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('proxyTool',(_id,{name,arguments:args})=>{
    calls.push({name,args});
    return name==='comfyui_ui_state' ? reply(getScene()) : name==='comfyui_ui_job_media' ? reply({}) : handler(name,args);
  });
  await page.goto('http://127.0.0.1:'+server.address().port);
  const f=page.frameLocator('iframe');
  if(openAsset){
    await f.getByRole('button',{name:/Assets/}).click();
    await f.getByRole('button',{name:'chosen.png',exact:true}).click();
  }
  return {page,f,errors,calls};
}

test('Studio only attaches the exact decoded image the user approved, not a later file read',opts,async t=>{
  const previewResult=Promise.withResolvers();
  t.after(()=>previewResult.resolve());
  const {page,f,calls,errors}=await fixture(t,async(name,args)=>{
    if(name==='comfyui_get_media'){
      assert.equal(args.jobId,'owner-job');assert.equal(args.outputId,'exact-output');
      await previewResult.promise;
      return reply({total:Buffer.from(image,'base64').length,offset:0,mime:'image/png',data:image});
    }
    assert.equal(name,'comfyui_create_receipt');
    assert.equal(args.jobId,'owner-job');
    return reply({receipt:'4'.repeat(48)});
  });
  const attach=f.getByRole('button',{name:'将所选图片附到当前对话…',exact:true});
  assert.equal(await attach.isDisabled(),true);
  previewResult.resolve();
  await f.locator('.lightbox-stage img').evaluate(el=>el.decode());
  await attach.click();
  assert.deepEqual(await page.evaluate(()=>window.records.messages),[]);
  await f.getByRole('button',{name:'确认发送所选图片',exact:true}).click();
  await t.waitFor(async()=>assert.equal(await page.evaluate(()=>window.records.messages.length),1));
  const [{content}]=await page.evaluate(()=>window.records.messages);
  assert.deepEqual(content[1],{type:'image',mimeType:'image/png',data:image});
  assert.equal(calls.filter(x=>x.name==='comfyui_get_media').length,1);
  assert.deepEqual(errors,[]);
});

test('Studio asks for a fresh exact output path before requesting the Antigravity file pane',opts,async t=>{
  let authorized=false;
  const {page,f,calls,errors}=await fixture(t,(name,args)=>{
    if(name==='comfyui_get_media')return reply({total:Buffer.from(image,'base64').length,offset:0,mime:'image/png',data:image});
    assert.equal(name,'comfyui_output_path');
    assert.deepEqual(args,{jobId:'owner-job',outputId:'exact-output',openDirectory:false});
    return authorized ? reply({path:'C:\\verified output\\fresh#name.png'}) : reply({error:'Exact output path unavailable.'},true);
  });
  const open=f.getByRole('button',{name:'Open File in Antigravity',exact:true});
  await open.click();
  await f.getByText('Exact output path unavailable.',{exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.records.panes??[]),[]);
  authorized=true;
  await open.click();
  await t.waitFor(async()=>assert.equal(await page.evaluate(()=>window.records.panes?.length),1));
  assert.deepEqual(await page.evaluate(()=>window.records.panes),[{tabType:'fileView',uri:'file:///C:/verified%20output/fresh%23name.png'}]);
  assert.equal(calls.filter(x=>x.name==='comfyui_ui_job_action').length,0);
  assert.deepEqual(errors,[]);
});

test('Studio preserves UNC host/share and does not split literal POSIX backslashes in file panes',opts,async t=>{
  let path=String.raw`\\nas.example\shared folder\a #1.png`;
  const {page,f,errors}=await fixture(t,(name,args)=>{
    if(name==='comfyui_get_media')return reply({total:Buffer.from(image,'base64').length,offset:0,mime:'image/png',data:image});
    assert.equal(name,'comfyui_output_path');
    assert.deepEqual(args,{jobId:'owner-job',outputId:'exact-output',openDirectory:false});
    return reply({path});
  });
  const open=f.getByRole('button',{name:'Open File in Antigravity',exact:true});
  await open.click();
  await t.waitFor(async()=>assert.equal(await page.evaluate(()=>window.records.panes?.length),1));
  path=String.raw`/mnt/output/a\b%literal.png`;
  await open.click();
  await t.waitFor(async()=>assert.equal(await page.evaluate(()=>window.records.panes?.length),2));
  assert.deepEqual(await page.evaluate(()=>window.records.panes),[
    {tabType:'fileView',uri:'file://nas.example/shared%20folder/a%20%231.png'},
    {tabType:'fileView',uri:'file:///mnt/output/a%5Cb%25literal.png'},
  ]);
  assert.deepEqual(errors,[]);
});

test('production Studio upload tool enforces the pinned device before sending bytes', {timeout:18000}, async t=>{
  const home=await mkdtemp(join(tmpdir(),'agy-pinned-ui-upload-'));
  const a=await mock(),b=await mock();
  const client=new Client({name:'round20-Studio-upload',version:'1'});
  t.after(async()=>{
    await client.close().catch(()=>{});
    await Promise.all([a.stop(),b.stop()]);
    await rm(home,{recursive:true,force:true});
  });
  await client.connect(new StdioClientTransport({command:process.execPath,args:[join(root,'dist/mcp-server.mjs')],stderr:'pipe',
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',
      AGY_COMFY_HOME:join(home,'old'),AGY_COMFYUI_DATA_DIR:join(home,'native')}}));
  const call=async(name,params)=>{
    const r=await client.callTool({name:'comfyui_'+name,arguments:params},undefined,{timeout:4000});
    return {error:r.isError,body:r.structuredContent??JSON.parse(r.content[0].text)};
  };
  const connect=url=>call('connect',{url,autoDetect:false});
  assert.ok(!(await connect(a.base)).error);
  const action={action:'upload_media',filename:'selected.png',mediaBase64:image,expectedComfyUrl:a.base};
  const first=await call('ui_workflow_action',action);
  assert.ok(!first.error,JSON.stringify(first.body));
  assert.equal(a.uploads.length,1);
  assert.ok(!(await connect(b.base)).error);
  const stopped=await call('ui_workflow_action',action);
  assert.equal(stopped.error,true);
  assert.equal(stopped.body.code,'COMFY_ENDPOINT_MISMATCH');
  assert.equal(stopped.body.submitted,false);
  assert.equal(a.uploads.length,1);
  assert.equal(b.uploads.length,0);
});

test('Studio upload keeps the device selected at file selection and does not fill a different device’s draft',opts,async t=>{
  const first='http://127.0.0.1:8188',next='http://127.0.0.1:8000';
  let endpoint=first;
  const requested=Promise.withResolvers(),confirmed=Promise.withResolvers();
  t.after(()=>confirmed.resolve());
  const {f,page,calls,errors}=await fixture(t,async(name,args)=>{
    assert.equal(name,'comfyui_ui_workflow_action');
    assert.equal(args.action,'upload_media');
    requested.resolve(args);await confirmed.promise;
    return reply({ok:true,comfyRef:'new-device-should-not-read.png'});
  },{openAsset:false,getScene:()=>({...scene,activeComfyUrl:endpoint,workflows:[{
    id:'fixture-flow',name:'Image fixture',updatedAt:'2026-12-10T08:00:00.000Z',
    category:'img2img',sourceFormat:'api',description:'',nodeCount:1,tags:[],loadArea:[],skillFiles:[],params:[{
      key:'1.image',kind:'image',valueType:'string',labelZh:'Image input',currentValue:'old.png',
    }],
  }]})});
  await f.getByRole('button',{name:/Workflows/}).click();
  const file=f.locator('input[type=file][accept="image/*"]');
  await file.setInputFiles({name:'selected.png',mimeType:'image/png',buffer:Buffer.from(image,'base64')});
  const args=await requested.promise;
  assert.equal(args.expectedComfyUrl,first);
  assert.equal(args.workflowId,'fixture-flow');
  endpoint=next;
  await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
    jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[{type:'text',text:'{}'}]},
  },'*'));
  await f.locator('.endpoint-tag').filter({hasText:next}).waitFor();
  confirmed.resolve();
  await f.getByText('上传期间已切换 ComfyUI 设备；未将上传结果填入当前工作流。',{exact:true}).waitFor();
  assert.equal(await f.locator('input').evaluateAll(inputs=>inputs.some(input=>input.value==='new-device-should-not-read.png')),false);
  assert.equal(calls.filter(c=>c.args.action==='upload_media').length,1);
  assert.deepEqual(errors,[]);
});

test('Desktop push approval expires on a device round trip; a fresh approval proves device and template revision',opts,async t=>{
  const first='http://127.0.0.1:8188',next='http://127.0.0.1:8000',revision='2026-12-10T08:00:00.000Z';
  let endpoint=first;
  const {f,page,calls,errors}=await fixture(t,(name,args)=>{
    assert.equal(name,'comfyui_ui_workflow_action');
    assert.deepEqual(args,{action:'save_comfy_userdata',workflowId:'fixture-flow',confirm:true,
      expectedWorkflowUpdatedAt:revision,expectedComfyUrl:first});
    return reply({ok:true,savedPath:'verified.json',comfyUrl:first,workflowUpdatedAt:revision});
  },{openAsset:false,getScene:()=>({...scene,activeComfyUrl:endpoint,workflows:[{
    id:'fixture-flow',name:'Image fixture',updatedAt:revision,category:'img2img',sourceFormat:'api',
    description:'',nodeCount:1,tags:[],loadArea:[],skillFiles:[],params:[],
  }]})});
  await f.getByRole('button',{name:/Workflows/}).click();
  const push=f.getByRole('button',{name:'Push to ComfyUI',exact:true});
  const confirm=f.getByRole('button',{name:'Confirm Push',exact:true});
  await push.click();await confirm.waitFor();
  const switchDevice=async url=>{
    endpoint=url;
    await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
      jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[{type:'text',text:'{}'}]},
    },'*'));
    await f.locator('.endpoint-tag').filter({hasText:url}).first().waitFor();
  };
  await switchDevice(next);await confirm.waitFor({state:'hidden'});
  await switchDevice(first);
  assert.equal(await confirm.count(),0);
  assert.equal(calls.filter(c=>c.args.action==='save_comfy_userdata').length,0);
  await push.click();
  await confirm.click();
  await f.getByText('Saved to ComfyUI Desktop (verified.json)',{exact:true}).waitFor();
  assert.equal(calls.filter(c=>c.args.action==='save_comfy_userdata').length,1);
  assert.deepEqual(errors,[]);
});
