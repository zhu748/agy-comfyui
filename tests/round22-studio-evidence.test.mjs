import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {access,readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
import {image} from './ui/media-fixtures.mjs';

const root=process.env.AGY_TEST_PLUGIN_ROOT||process.env.AGY_BUNDLE_DIR||fileURLToPath(new URL('../',import.meta.url));
let executable;
for(const candidate of [process.env.AGY_CHROMIUM,chromium.executablePath(),'/usr/bin/chromium'].filter(Boolean)){
  try{
    await access(candidate);
    if(process.platform==='win32'||spawnSync(candidate,['--version'],{timeout:4000}).status===0){executable=candidate;break;}
  }catch{}
}
const opts={timeout:20000,skip:executable?false:'No Chromium (set AGY_CHROMIUM)'};
const first='http://127.0.0.1:8188', second='http://127.0.0.1:8000', revision='2026-12-10T08:00:00.000Z';
const flow={id:'small-flow',name:'Fixture flow',updatedAt:revision,category:'image',
  sourceFormat:'api',description:'',nodeCount:1,tags:[],loadArea:[],skillFiles:[],params:[]};
const output={id:'archive-entry',jobId:'native-job',outputId:'original-output-id',filename:'fixture.png',workflowName:flow.name,kind:'image'};
const reply=body=>({content:[{type:'text',text:JSON.stringify(body)}],structuredContent:body});
const pending=t=>{const pair=Promise.withResolvers();t.after(()=>pair.resolve());return pair;};
const binary=Buffer.from(image,'base64'),split=(binary.length/2)|0;
const firstChunk={total:binary.length,offset:0,nextOffset:split,mime:'image/png',data:binary.subarray(0,split).toString('base64')};
const secondChunk={total:binary.length,offset:split,mime:'image/png',data:binary.subarray(split).toString('base64')};

async function fixture(t,handler,{workflow=flow,assets=[],device=first}={}){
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
  page.setDefaultTimeout(5000);
  const errors=[],calls=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('initialScene',()=>reply({initialTab:'workflows',focusWorkflowId:flow.id}));
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('proxyTool',(_id,{name,arguments:args})=>{
    calls.push({name,args});
    if(name==='comfyui_ui_state')return reply({ws:{connected:true},settings:{language:'en'},activeComfyUrl:device,
      jobs:[],assets,workflows:[workflow],logs:[]});
    if(name==='comfyui_ui_job_media'&&args.assetId===output.id)return reply({});
    return handler(name,args);
  });
  await page.goto('http://127.0.0.1:'+server.address().port);
  const f=page.frameLocator('iframe');
  await f.getByRole('button',{name:'Run Workflow',exact:true}).waitFor();
  return {page,f,errors,calls,switchDevice:async endpoint=>{
    device=endpoint;
    await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
      jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[{type:'text',text:'{}'}]},
    },'*'));
    await f.locator('.endpoint-tag').filter({hasText:endpoint}).first().waitFor();
  }};
}
const openAsset=async f=>{
  await f.getByRole('button',{name:/Assets/}).click();
  await f.getByRole('button',{name:output.filename,exact:true}).click();
};

test('Studio rejects native multipart output without a revision before requesting or showing another chunk',opts,async t=>{
  const {f,page,calls,errors}=await fixture(t,(name,args)=>{
    assert.equal(name,'comfyui_get_media');
    assert.equal(args.offset,0);
    return reply(firstChunk);
  },{assets:[output]});
  await openAsset(f);
  await f.getByText(/未取得稳定的媒体版本/).waitFor();
  assert.equal(calls.filter(c=>c.name==='comfyui_get_media').length,1);
  assert.equal(await f.locator('.lightbox-stage img').count(),0);
  assert.equal(await f.getByRole('button',{name:'将所选图片附到当前对话…',exact:true}).isDisabled(),true);
  assert.deepEqual(await page.evaluate(()=>window.records.messages),[]);
  assert.deepEqual(errors,[]);
});

test('Studio carries the first media proof and discards otherwise valid bytes if the continuation changes it',opts,async t=>{
  const proof='1'.repeat(64);
  const {f,calls,errors}=await fixture(t,(name,args)=>{
    assert.equal(name,'comfyui_get_media');
    assert.equal(args.jobId,output.jobId);assert.equal(args.outputId,output.outputId);
    if(args.offset===0)return reply({...firstChunk,mediaRevision:proof});
    assert.equal(args.offset,split);assert.equal(args.mediaRevision,proof);
    return reply({...secondChunk,mediaRevision:'2'.repeat(64)});
  },{assets:[output]});
  await openAsset(f);
  await f.getByText(/媒体或预览帧已变化/).waitFor();
  assert.equal(calls.filter(c=>c.name==='comfyui_get_media').length,2);
  assert.equal(await f.locator('.lightbox-stage img').count(),0);
  assert.deepEqual(errors,[]);
});

test('Studio assembles a fully pinned native output and permits attaching the decoded bytes',opts,async t=>{
  const proof='3'.repeat(64);
  const {f,errors}=await fixture(t,(name,args)=>{
    assert.equal(name,'comfyui_get_media');
    if(args.offset===0)return reply({...firstChunk,mediaRevision:proof});
    assert.equal(args.offset,split);assert.equal(args.mediaRevision,proof);
    return reply({...secondChunk,mediaRevision:proof});
  },{assets:[output]});
  await openAsset(f);
  await f.locator('.lightbox-stage img').evaluate(async el=>await el.decode());
  await t.waitFor(async()=>assert.equal(await f.getByRole('button',{name:'将所选图片附到当前对话…',exact:true}).isEnabled(),true));
  assert.deepEqual(errors,[]);
});

test('Studio uses one complete asset reply for a small linked output, never unpinned range reads',opts,async t=>{
  const jobId='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',outputId='b'.repeat(24);
  const legacy={...output,id:'m_'+jobId+'_'+outputId,jobId,outputId,guarded:true};
  const {f,calls,errors}=await fixture(t,(name,args)=>{
    // The old route returns stitchable bytes. It must not be used even then.
    if(name==='comfyui_get_media')return reply(args.offset===0?firstChunk:secondChunk);
    assert.equal(name,'comfyui_ui_job_media');
    assert.deepEqual(args,{assetId:legacy.id,jobId,mode:'asset'});
    return reply({sizeBytes:binary.length,mimeType:'image/png',dataUrl:'data:image/png;base64,'+image});
  },{assets:[legacy]});
  await openAsset(f);
  await f.locator('.lightbox-stage img').evaluate(async el=>await el.decode());
  assert.equal(calls.filter(c=>c.name==='comfyui_get_media').length,0);
  assert.equal(calls.filter(c=>c.name==='comfyui_ui_job_media'&&c.args.jobId===jobId).length,2,
    'gallery thumbnail and lightbox each request one whole asset for the exact job');
  assert.deepEqual(errors,[]);
});

test('Studio leaves an oversized linked asset as an exact reference and keeps path actions',opts,async t=>{
  const jobId='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',outputId='b'.repeat(24);
  const legacy={...output,id:'m_'+jobId+'_'+outputId,jobId,outputId,guarded:true};
  const {f,calls,errors}=await fixture(t,(name,args)=>{
    if(name==='comfyui_get_media')return reply(args.offset===0?firstChunk:secondChunk);
    assert.equal(name,'comfyui_ui_job_media');
    assert.deepEqual(args,{assetId:legacy.id,jobId,mode:'asset'});
    return reply({tooLargeForInline:true,sizeBytes:384*1024+1,mimeType:'image/png'});
  },{assets:[legacy]});
  await openAsset(f);
  const dialog=f.getByRole('dialog');
  await dialog.getByRole('status').filter({hasText:/too large.*safe preview/i}).waitFor();
  assert.equal(await dialog.locator('img,video,audio').count(),0);
  assert.equal(await dialog.getByRole('button',{name:/Copy path/i}).isEnabled(),true);
  assert.equal(await dialog.getByRole('button',{name:/Open output folder/i}).isEnabled(),true);
  assert.equal(await dialog.getByRole('button',{name:'将所选图片附到当前对话…',exact:true}).isDisabled(),true);
  assert.equal(calls.filter(c=>c.name==='comfyui_get_media').length,0);
  assert.deepEqual(errors,[]);
});

test('Small Studio editor only reuses compatible archived values and blocks Run until omitted values are acknowledged',opts,async t=>{
  const param=(key,label,valueType,currentValue)=>({key,label,labelZh:label,kind:'string',valueType,currentValue,nodeId:'1',inputName:key});
  const workflow={...flow,params:[param('kept','Exact setting','string','local'),param('changed','Now numeric','integer',5)]};
  const archive={...output,workflowId:flow.id,paramsSummary:{kept:'from archive',changed:'old incompatible value',removed:'unused'}};
  const {f,calls,errors}=await fixture(t,(name,args)=>{
    assert.equal(name,'comfyui_ui_workflow_action');
    if(args.action==='validate')return reply({validation:{valid:true,liveValidated:true,executionPlan:{workflowUpdatedAt:flow.updatedAt,comfyUrl:first}}});
    if(args.action==='run')return reply({job:{id:'only-reviewed-overrides'}});
    throw Error('Unexpected action '+args.action);
  },{workflow,assets:[archive,{...archive,id:'without-archived-values',filename:'no-params.png',paramsSummary:undefined}]});
  await f.getByRole('button',{name:/Assets/}).click();
  await f.getByRole('button',{name:'Open workflow',exact:true}).click();
  assert.equal(await f.getByRole('button',{name:'Continue without the unmatched values',exact:true}).count(),0);
  await f.getByRole('button',{name:/Assets/}).click();
  await f.getByRole('button',{name:'Reuse Params',exact:true}).click();
  const acknowledge=f.getByRole('button',{name:'Continue without the unmatched values',exact:true});
  await acknowledge.waitFor();
  assert.equal(await f.getByText(/2 archived values could not be matched/).count(),1);
  const run=f.getByRole('button',{name:'Run Workflow',exact:true});
  const validate=f.getByRole('button',{name:'Validate',exact:true});
  assert.equal(await run.isDisabled(),true);
  assert.equal(await validate.isDisabled(),true);
  assert.equal(calls.filter(c=>c.args.action==='validate'||c.args.action==='run').length,0);
  await acknowledge.click();
  await run.click();
  await f.getByText('已提交任务：only-reviewed-overrides',{exact:true}).waitFor();
  assert.deepEqual(calls.filter(c=>c.args.action==='run').map(c=>c.args.params),[{kept:'from archive'}]);
  assert.deepEqual(errors,[]);
});

test('Studio sync pins its displayed device, drops an old visit and only reports a matching receipt',opts,async t=>{
  const seen=pending(t),finish=pending(t);
  let count=0;
  const {f,calls,errors,switchDevice}=await fixture(t,async(name,args)=>{
    assert.equal(name,'comfyui_ui_workflow_action');
    assert.deepEqual(args,{action:'sync_all_comfy_userdata',expectedComfyUrl:first});
    if(++count===1){seen.resolve();await finish.promise;return reply({comfyUrl:first,found:73,importedCount:73});}
    if(count===2)return reply({comfyUrl:second,found:19,importedCount:19});
    return reply({comfyUrl:first,found:5,importedCount:4,failed:['fixture.json']});
  });
  const sync=f.getByRole('button',{name:'Sync from ComfyUI',exact:true});
  await sync.click();await seen.promise;
  assert.equal(await sync.isDisabled(),true);
  await switchDevice(second);await switchDevice(first);
  finish.resolve();
  await t.waitFor(async()=>assert.equal(await sync.isEnabled(),true));
  assert.equal(await f.getByText(/Imported 73/).count(),0);
  await sync.click();
  await f.getByText(/The sync reply did not confirm the original device/).waitFor();
  await sync.click();
  await f.getByText('Imported 4 of 5 ComfyUI workflows. 1 could not be imported.',{exact:true}).waitFor();
  assert.equal(calls.filter(c=>c.args.action==='sync_all_comfy_userdata').length,3);
  assert.deepEqual(errors,[]);
});
