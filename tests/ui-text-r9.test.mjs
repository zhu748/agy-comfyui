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
const literal='<strong data-r9="literal">generated text</strong>';
const at='2026-06-01T12:00:00.000Z';
const makeJob=(status='completed',textOutputs)=>({
  id:'text-task',workflowName:'Text result',status,createdAt:at,outputs:[],
  progress:{label:'Fixture',percent:null,isDeterminate:false},...(textOutputs?{textOutputs}:{}),
});
const studio=job=>({ws:{connected:true},settings:{language:'zh-CN'},jobs:[job],assets:[],logs:[],workflows:[]});
const reply=(body,isError=false)=>({content:[{type:'text',text:JSON.stringify(body)}],structuredContent:body,...(isError?{isError:true}:{})});

async function fixture(t,file,handler,start=()=>reply({})){
  const html=await readFile(join(root,'dist/ui',file),'utf8');
  const bridge=await readFile(new URL('./ui/pipeline-host.mjs',import.meta.url));
  const server=createServer((req,res)=>{
    res.setHeader('content-type',req.url==='/bridge'?'text/javascript':'text/html;charset=utf-8');
    res.end(req.url==='/bridge'?bridge:req.url==='/studio'?html:'<!doctype html><meta charset="utf-8"><iframe sandbox="allow-scripts" style="width:100%;height:96vh"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const browser=await chromium.launch({headless:true,executablePath:executable});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1060,height:950}});
  page.setDefaultTimeout(6000);
  const errors=[],calls=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('initialScene',start);
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('proxyTool',(_id,{name,arguments:args})=>{calls.push([name,args]);return handler(name,args);});
  await page.goto('http://127.0.0.1:'+server.address().port);
  return {f:page.frameLocator('iframe'),page,calls,errors};
}

test('Studio reads exact bounded local text from the original job; previews, retained prefixes and unresolved completion are distinct',opts,async t=>{
  const rows=[...Array.from({length:8},(_,i)=>({
    nodeId:'node-'+i,storedUnits:4,completeness:'complete',revision:String(i).repeat(64),
  })),{nodeId:'text-node',storedUnits:2050,sourceUnits:9000,completeness:'truncated',conflictingSnapshot:true,revision:'a'.repeat(64)}];
  const prefix=literal.padEnd(2048,'-');
  const queryCalls=[];
  const job=makeJob('unresolved',[{nodeId:'preview',nodeTitle:'OCR',text:literal,updatedAt:at,previewOnly:true,completeness:'complete',storedUnits:700}]);
  const {f,page,calls,errors}=await fixture(t,'studio.html',async(name,args)=>{
    if(name==='comfyui_ui_state')return reply(studio(job));
    assert.equal(name,'comfyui_get_job');
    assert.equal(args.jobId,'text-task');
    if(!args.textView)return reply({job});
    assert.equal(args.reconcile,undefined);
    const q=args.textView;queryCalls.push(q);
    const wrap=view=>reply({jobId:job.id,status:'unresolved',textView:{
      unit:'utf16',source:'local_records',state:'available',retentionStatus:'known_evictions',...view,
    }});
    if(q.kind==='catalog'){
      assert.equal(q.limit,8);if(q.offset)assert.equal(q.revision,'b'.repeat(64));
      return wrap({kind:'catalog',catalogEvidence:'retained_partial',revision:'b'.repeat(64),offset:q.offset,total:rows.length,
        limit:8,items:rows.slice(q.offset,q.offset+8),...(q.offset===0?{nextOffset:8}:{})});
    }
    assert.equal(q.kind,'chunk');assert.equal(q.nodeId,'text-node');assert.equal(q.revision,'a'.repeat(64));
    assert.equal(q.limit,2048);
    if(q.offset===0)return wrap({kind:'chunk',...rows[8],offset:0,text:prefix,nextOffset:2048});
    assert.equal(q.offset,2048);
    return reply({code:'JOB_TEXT_REVISION_MISMATCH',error:'Output changed'},true);
  });
  const card=f.locator('.job-card, .card').filter({hasText:'Text result'}).first();
  await card.getByText('此文本在本地记录中完整保存。 此处只显示预览。',{exact:true}).waitFor();
  await card.getByRole('button',{name:'任务详情',exact:true}).click();
  const details=f.getByRole('dialog',{name:'任务详情'});
  await details.getByText(literal,{exact:true}).waitFor();
  assert.equal(await f.locator('[data-r9="literal"]').count(),0);
  assert.equal(queryCalls.length,0,'opening job details does not read additional text');
  await details.getByRole('button',{name:'查看已保存的文本输出',exact:true}).click();
  await details.getByText(/部分文本记录已被淘汰/).waitFor();
  await details.getByText(/不保证列出所有文字输出节点/).waitFor();
  await details.getByRole('button',{name:'下一页文本节点',exact:true}).click();
  await details.getByRole('button',{name:'读取节点 text-node',exact:true}).click();
  await details.getByText(/本地仅保存了前缀.*当前只显示一个本地文字页/).waitFor();
  await details.getByText(/保留文字与设备最终记录不一致/).waitFor();
  assert.ok(await details.getByText(/任务完成尚未核实/).count()>0);
  assert.equal(await details.locator('pre').last().textContent(),prefix);
  await details.getByRole('button',{name:'下一页文字',exact:true}).click();
  await details.getByText(/文本记录已变化.*未混合不同版本/).waitFor();
  assert.equal(await details.locator('pre').last().textContent(),prefix,'a stale page cannot append to old content');
  assert.equal(queryCalls.length,4);
  assert.equal(await page.evaluate(()=>window.records.messages.length),0);
  assert.ok(calls.every(([name])=>['comfyui_ui_state','comfyui_get_job'].includes(name)));
  assert.deepEqual(errors,[]);
});

test('legacy text remains visible and locally pageable without a remote completeness claim',opts,async t=>{
  const legacy={nodeId:'legacy',text:literal.padEnd(2047,'x')+'🧪'+'x'.repeat(300),updatedAt:at};
  const job=makeJob('completed',[legacy]);
  const {f,page,calls,errors}=await fixture(t,'studio.html',async(name,args)=>{
    if(name==='comfyui_ui_state')return reply(studio(job));
    if(name==='comfyui_get_outputs')return reply({jobId:job.id,assets:[]});
    if(args.textView)return reply({job}); // old host may ignore the new option
    return reply({job});
  });
  await f.getByRole('button',{name:'任务详情',exact:true}).click();
  const details=f.getByRole('dialog',{name:'任务详情'});
  await details.getByText(/没有完整性记录/).waitFor();
  await details.getByText('按页查看旧版已返回的文字',{exact:true}).click();
  await details.getByRole('button',{name:'下一页文字',exact:true}).click();
  assert.equal(await details.locator('pre').last().textContent(),legacy.text.slice(2047),'the local page cannot split an emoji');
  assert.equal(calls.filter(([,a])=>a.textView).length,0);
  await details.getByRole('button',{name:'查看已保存的文本输出',exact:true}).click();
  await details.getByText(/服务未返回分页文本读回/).waitFor();
  assert.equal(await details.locator('[data-r9="literal"]').count(),0);
  assert.equal(await page.evaluate(()=>window.records.messages.length),0);
  assert.deepEqual(errors,[]);
});

test('inline progress-only cards never display or read text while normal inline previews remain literal and labeled',opts,async t=>{
  const preview={nodeId:'text',text:literal,updatedAt:at,previewOnly:true,completeness:'truncated'};
  const job=makeJob('completed',[preview]);
  const {f,page,calls,errors}=await fixture(t,'inline-card.html',async()=>{throw Error('Unexpected inline request');},()=>reply({job,progressOnly:true}));
  await f.getByText('Text result',{exact:true}).waitFor();
  assert.equal(await f.getByText(literal,{exact:true}).count(),0);
  await page.evaluate(({literal,at})=>document.querySelector('iframe').contentWindow.postMessage({
    jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[{type:'text',text:JSON.stringify({
      job:{id:'full-inline',workflowName:'Full inline',status:'completed',outputs:[],progress:{label:'done'},textOutputs:[
        {nodeId:'text',text:literal,updatedAt:at,previewOnly:true,completeness:'truncated'},
      ]},
    })}]},
  },'*'),{literal,at});
  await f.getByText(literal,{exact:true}).waitFor();
  await f.getByText(/本地仅保存了前缀.*此处只显示预览/).waitFor();
  assert.equal(await f.locator('[data-r9="literal"]').count(),0);
  assert.deepEqual(calls,[]);
  assert.equal(await page.evaluate(()=>window.records.messages.length),0);
  assert.deepEqual(errors,[]);
});
