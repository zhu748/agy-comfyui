// End-to-end view-controller tests on the self-contained release HTML; the
// sandbox host speaks public MCP Apps messages, not any internal iframe API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from 'playwright-core';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root=process.env.AGY_TEST_PLUGIN_ROOT || process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../',import.meta.url));
const chrome=await (async()=>{for(const p of [process.env.AGY_CHROMIUM,chromium.executablePath(),'/usr/bin/chromium','/usr/bin/google-chrome'].filter(Boolean)) {
  try {await access(p);if (process.platform==='win32'||spawnSync(p,['--version'],{timeout:4000}).status===0) return p;} catch {}
}})();
const opts={skip:chrome?false:'No Chromium (set AGY_CHROMIUM)',timeout:30000};
const sharedJob=(id,status)=>({
  id, workflowName:'TARGET '+id, workflowId:'w', status, outputs: [],
  paramsUsed:{}, createdAt:new Date().toISOString(), progress:{
    percent:status==='completed'?100:40,isDeterminate:true,label:'KSampler · 4/10',step:4,maxSteps:10,
  },
});
async function fixture(t,file,handler,initialScene=()=>({content:[{type:'text',text:'{}'}]})) {
  const html=await readFile(join(root,'dist/ui',file),'utf8');
  const bridge=await readFile(new URL('./ui/pipeline-host.mjs',import.meta.url),'utf8');
  const top='<!doctype html><meta charset="utf-8"><style>html,body,iframe{height:100%;width:100%;border:0;margin:0}</style><iframe sandbox="allow-scripts"></iframe><script type="module" src="/bridge"></script>';
  const server=createServer((req,res)=>{
    const p=req.url.split('?')[0];res.setHeader('content-type',p==='/bridge'?'text/javascript':'text/html; charset=utf-8');
    res.end(p==='/'?top:p==='/studio'?html:p==='/bridge'?bridge:'');});
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(done=>{server.close(done);server.closeAllConnections();}));
  const browser=await chromium.launch({headless:true,executablePath:chrome});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:900,height:800}});page.setDefaultTimeout(5000);
  const errors=[],calls=[];page.on('pageerror',err=>errors.push(err.message));
  await page.exposeFunction('initialScene',initialScene);
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('proxyTool',async(_id,p)=>{
    calls.push(p);try{
      const result=await handler(p.name,p.arguments);
      if(result?.isError===true && Array.isArray(result.content))return result;
      return {content:[{type:'text',text:JSON.stringify(result)}]};
    }catch(e){return {isError:true,content:[{type:'text',text:String(e)}]};}
  });
  await page.goto('http://127.0.0.1:'+server.address().port+'/');
  return {frame:page.frameLocator('iframe'),page,calls,errors};
}
test('one Studio displays native and recovered catalog rows without mode switches or copy actions',opts,async t=>{
  const {frame:f,calls,errors}=await fixture(t,'studio.html',async name=>{
    assert.equal(name,'comfyui_ui_state');
    const wf=(name,id)=>({name,id,params:[],tags:[],loadArea:[],skillFiles:[],sourceFormat:'api',nodeCount:1,category:'image'});
    return {ws:{connected:true,queueRemaining:0},settings:{language:'zh-CN',comfyUrl:'http://127.0.0.1:8188'},
      jobs:[sharedJob('native','completed'),{...sharedJob('existing','running'),guarded:true}],assets:[],logs:[],
      workflows:[wf('Desktop sample','native-flow'),{...wf('Recovered sample','old-flow'),guarded:true}]};
  });
  await f.getByText('TARGET native').waitFor();await f.getByText('TARGET existing').waitFor();
  await f.getByRole('button',{name:/工作流管理/}).click();
  await f.getByText('Desktop sample').first().waitFor();await f.getByText('Recovered sample').waitFor();
  assert.equal(await f.getByText(/工作区切换|从共享工作台复制|隔离工作室/).count(),0);
  await f.getByRole('button',{name:'EN',exact:true}).click();await f.getByRole('button',{name:/Workflows/}).waitFor();
  assert.ok(calls.every(c=>c.name==='comfyui_ui_state'&&!('sessionKey' in c.arguments)));
  assert.deepEqual(errors,[]);
});

test('release inline card: never guesses a latest job; a new host result retires stale waits and all actions stay ID-bound',opts, async t=>{
  let releaseOld,startOld;
  const inOld=new Promise(resolve=>{startOld=resolve;});
  const {page,frame:f,calls,errors}=await fixture(t,'inline-card.html',async(name,args)=>{
    if(name==='comfyui_watch_job'){
      if(args.jobId==='A' && args.waitMs>0){
        startOld(); await new Promise(resolve=>{releaseOld=resolve;});
        return {job:sharedJob('A','completed')};
      }
      return {ws:{connected:true},job:sharedJob(args.jobId,args.jobId==='B'?'completed':'running')};
    }
    if(name==='comfyui_ui_job_action')return {job:sharedJob('C','completed')};
    throw Error('Unexpected operation '+name);
  });
  await f.getByText('ComfyUI 生成任务',{exact:true}).waitFor(); await page.waitForTimeout(250);
  assert.equal(calls.length,0,'no job id = no catalog snapshot or tool call');
  const launch=(id)=>page.evaluate(id=>{
    document.querySelector('iframe').contentWindow.postMessage({jsonrpc:'2.0',method:'ui/notifications/tool-input',params:{arguments:{jobId:id}}},'*');
  },id);
  await launch('A');await f.getByText('TARGET A',{exact:true}).waitFor();await inOld;
  await launch('B');await f.getByText('TARGET B',{exact:true}).waitFor();releaseOld();await page.waitForTimeout(120);
  assert.equal(await f.getByText('TARGET A',{exact:true}).count(),0);
  await f.getByRole('button',{name:'重新运行'}).click();await f.getByRole('button',{name:'确认重新运行'}).click();await f.getByText('TARGET C',{exact:true}).waitFor();
  const reruns=calls.filter(c=>c.name==='comfyui_ui_job_action').map(c=>c.arguments);assert.equal(reruns.length,1);assert.deepEqual([reruns[0].action,reruns[0].jobId],['retry','B']);assert.match(reruns[0].idempotencyKey,/^[a-f\d-]{36}$/);
  assert.ok(calls.every(c=>['comfyui_watch_job','comfyui_ui_job_action'].includes(c.name)));
  assert.deepEqual(errors,[]);
});

test('release device controls: no unbound or stale confirmation, and affirmative confirmation sends exactly once to the displayed endpoint',opts,async t=>{
  const [a,b]=['http://127.0.0.1:8188','http://127.0.0.1:8189'];
  let device;
  const {frame:f,page,calls,errors}=await fixture(t,'studio.html',async name=>name==='comfyui_ui_state'
    ? {activeComfyUrl:device,ws:{connected:true},settings:{language:'zh-CN'},jobs:[],assets:[],logs:[],workflows:[]}
    : {ok:true});
  const actions=()=>calls.filter(c=>c.name==='comfyui_ui_job_action');
  const cases=[['清空排队','确认清空全部排队任务','clear_pending_queue'],
    ['中断当前','确认中断当前生成','interrupt_current'],['清空设备历史','确认清空设备历史','clear_history']];
  for (const [open] of cases) assert.equal(await f.getByRole('button',{name:open,exact:true}).isDisabled(),true);
  assert.equal(actions().length,0);
  const switchDevice=async endpoint=>{
    device=endpoint;
    await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
      jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[{type:'text',text:'{}'}]},
    },'*'));
    await f.locator('.endpoint-tag').filter({hasText:endpoint}).waitFor();
  };
  await switchDevice(a);
  await f.getByRole('button',{name:'清空排队',exact:true}).click();
  await f.getByRole('dialog').getByText(a,{exact:true}).waitFor();
  await switchDevice(b);
  await f.getByRole('dialog').waitFor({state:'hidden'});
  await f.getByText(/设备或 Studio 视图已切换。未发送控制请求/).waitFor();
  await switchDevice(a);
  assert.equal(await f.getByRole('dialog').count(),0,'returning to the old endpoint must not revive its confirmation');
  assert.equal(actions().length,0);
  for(const [open,confirm,action] of cases) {
    const before=actions().length;
    await f.getByRole('button',{name:open,exact:true}).click();
    await f.getByRole('dialog').getByText(/其他会话或本地客户端/).waitFor();
    await f.getByRole('dialog').getByText(a,{exact:true}).waitFor();
    assert.equal(actions().length,before);
    await f.getByRole('button',{name:'返回，不执行'}).click();
    assert.equal(actions().length,before);
    await f.getByRole('button',{name:open,exact:true}).click();
    await f.getByRole('button',{name:confirm,exact:true}).click();
    await f.getByRole('dialog').waitFor({state:'hidden'});
    // Closing the iframe dialog precedes delivery of postMessage to the
    // parent. Observe host dispatch, not just the local render transition.
    await t.waitFor(() => assert.equal(actions().length, before + 1));
    assert.deepEqual(actions().slice(before).map(c=>c.arguments),[{action,confirm:true,expectedComfyUrl:a}]);
  }
  assert.deepEqual(errors,[]);
});

test('release unverified result: no success, 100%, retry or auto-reconciliation; either surface can recheck the original ID',opts,async t=>{
  // A persisted sampling snapshot may describe 100% for the previous node.
  // This is deliberately not evidence of workflow completion.
  const unresolved={...sharedJob('unconfirmed','unresolved'),
    progress:{percent:100,isDeterminate:true,label:'执行结束事件已到达；等待历史记录核对。'}};
  for(const file of ['studio.html','inline-card.html']) {
    const {frame:f,page,calls,errors}=await fixture(t,file,async(name,args)=>{
      if(name==='comfyui_ui_state') return {ws:{connected:true},settings:{language:'zh-CN'},jobs:[unresolved],assets:[],logs:[],workflows:[]};
      if(name==='comfyui_watch_job') return {ws:{connected:true},job:unresolved};
      if(name==='comfyui_get_job')return {job:unresolved,
        readback:{status:'inconclusive',reason:'prompt_not_observed'}};
      throw Error('Unexpected '+name);
    });
    if(file==='inline-card.html') {
      await f.getByText('ComfyUI 生成任务',{exact:true}).waitFor();
      await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
        jsonrpc:'2.0',method:'ui/notifications/tool-input',params:{arguments:{jobId:'unconfirmed'}}
      },'*'));
    }
    await f.locator('.pill.unresolved').filter({hasText:'结果待确认'}).waitFor();
    await f.getByText('执行结束事件已到达；等待历史记录核对。',{exact:true}).waitFor();
    assert.equal(await f.getByText('100%',{exact:true}).count(),0);
    assert.equal(await f.locator('.progress-track').count(),0);
    assert.equal(await f.getByRole('button',{name:'重新运行',exact:true}).count(),0);
    await page.waitForTimeout(280);
    assert.ok(!calls.some(c=>c.name==='comfyui_get_job'));
    await f.getByRole('button',{name:'核对原任务结果',exact:true}).click();
    await f.getByText('仍未取得可核实的历史记录；未重新提交任务。',{exact:true}).waitFor();
    assert.deepEqual(calls.filter(c=>c.name==='comfyui_get_job').map(c=>c.arguments),[{jobId:'unconfirmed',reconcile:true}]);
    assert.ok(calls.every(c=>['comfyui_ui_state','comfyui_watch_job','comfyui_get_job'].includes(c.name)));
    if(file==='inline-card.html') assert.equal(calls.filter(c=>c.name==='comfyui_watch_job').length,1);
    assert.deepEqual(errors,[]);
  }
});

const wfFixture={id:'wf-native',name:'摄影',category:'photo',tags:[],description:'',sourceFormat:'api',nodeCount:2,
  loadArea:[],skillFiles:['SKILL.md'],params:[
    {key:'sampler.steps',valueType:'integer',label:'Steps',labelZh:'采样步数',kind:'steps',min:1,max:100,currentValue:28},
    {key:'input.image',valueType:'string',label:'Image',labelZh:'输入图片',kind:'image',currentValue:'orig.png',choices:['orig.png']} ]};
const oneFlow=(ext={})=>({ws:{connected:true},jobs:[],assets:[],settings:{language:'zh-CN'},logs:[],workflows:[wfFixture],...ext});
test('one Studio: uploads block run, newest upload wins and creates selectable COMBO override; edited validation cannot submit',opts,async t=>{
  const hanging=new Map();let check,release;
  const endpoint='http://127.0.0.1:8188';
  const {frame:f,calls,errors}=await fixture(t,'studio.html',async (n,a)=>{
    if(n==='comfyui_ui_state')return oneFlow({activeComfyUrl:endpoint});
    if(a.action==='upload_media'){assert.equal(a.expectedComfyUrl,endpoint);await new Promise(r=>hanging.set(a.filename,r));return {ok:true,comfyRef:'managed/'+a.filename,comfyUrl:endpoint};}
    if(a.action==='validate'){check=a;await new Promise(r=>{release=r;});return {validation:{valid:true}};}
    if(a.action==='run')return {job:{id:'native-job'}};
    throw Error('unexpected '+n);
  });
  await f.getByRole('button',{name:/工作流管理/}).click();
  const files=f.locator('input[type=file][accept="image/*"]'),run=f.getByRole('button',{name:'一键运行'});
  const choose=name=>files.setInputFiles({name,mimeType:'image/png',buffer:Buffer.from('fixture')});
  await choose('one.png');await choose('two.png');
  assert.equal(await run.isDisabled(),true);
  for(let i=0;hanging.size<2&&i<100;i++)await new Promise(r=>setTimeout(r,20));
  hanging.get('two.png')();await f.getByText('managed/two.png',{exact:true}).first().waitFor({state:'attached'});
  hanging.get('one.png')();await f.getByLabel('采样步数').fill('0');
  await run.click();await f.getByText(/采样步数 数值无效/).waitFor();
  assert.equal(calls.filter(c=>c.arguments.action==='validate').length,0);
  await f.getByLabel('采样步数').fill('20');await run.click();
  for(let i=0;!release&&i<100;i++)await new Promise(r=>setTimeout(r,20));
  assert.equal(check.params['input.image'],'managed/two.png');await f.getByLabel('采样步数').fill('19');release();await f.getByText(/验证期间输入已修改/).waitFor();
  assert.equal(calls.filter(c=>c.arguments.action==='run').length,0);
  assert.deepEqual(errors,[]);
});
test('one Studio: unknown submission only looks up its exact idempotency key, no second POST/run',opts,async t=>{
  let submitted;
  const {frame:f,calls,errors}=await fixture(t,'studio.html',async(n,a)=>{
    if(n==='comfyui_ui_state')return oneFlow();
    if(a.action==='validate')return {validation:{valid:true}};
    if(a.action==='run'){submitted=a.idempotencyKey;throw Error('ack lost');}
    if(n==='comfyui_find_submission'){assert.equal(a.idempotencyKey,submitted);return {found:true,job:{id:'recorded'}};}
    throw Error('unexpected');
  });
  await f.getByRole('button',{name:/工作流管理/}).click();const run=f.getByRole('button',{name:'一键运行'});
  await run.click();await f.getByRole('button',{name:'按原提交键找回'}).waitFor();
  assert.equal(await run.isDisabled(),true);
  await f.getByRole('button',{name:'按原提交键找回'}).click();
  await f.getByText(/暂无 ComfyUI 生成任务/).waitFor();
  assert.equal(calls.filter(c=>c.arguments.action==='run').length,1);
  assert.match(submitted,/^[a-f0-9-]{36}$/);assert.deepEqual(errors,[]);
});

test('one Studio · real audio/video players and exact multichunk PCM asset ID; no direct network URL',opts,async t=>{
 const {video,wave}=await import('./ui/media-fixtures.mjs');
 const files={sound:{buf:Buffer.from(wave()),mime:'audio/wav'},movie:{buf:Buffer.from(video,'base64'),mime:'video/webm'}};
 const revision=buf=>createHash('sha256').update(buf).digest('hex');
 const {frame:f,calls,errors}=await fixture(t,'studio.html',async(n,a)=>{
  if(n==='comfyui_ui_state')return oneFlow({assets:Object.entries(files).map(([name,{mime}])=>({id:name,filename:name+'.'+mime.split('/')[1],jobId:'media-job',kind:mime.split('/')[0],mimeType:mime,workflowName:'fixture'}))});
  if(n==='comfyui_get_media'){
    assert.equal(a.jobId,'media-job');const {buf,mime}=files[a.outputId],end=Math.min(buf.length,a.offset+a.limit);
    const mediaRevision=revision(buf);
    assert.equal(a.mediaRevision,a.offset>0?mediaRevision:undefined);
    return {mime,mediaRevision,offset:a.offset,total:buf.length,nextOffset:end<buf.length?end:undefined,data:buf.subarray(a.offset,end).toString('base64')};}
  throw Error(n);
 });
 await f.getByRole('button',{name:/生成资产/}).click();
 for(const [kind,name] of [['audio','sound.wav'],['video','movie.webm']]){
   await f.locator('.assets-grid .card').filter({hasText:name}).locator('.thumb-box').click();
   const media=f.locator('.modal-card '+kind);await media.waitFor();
   const duration=await media.evaluate(el=>new Promise((resolve,reject)=>{
     if(Number.isFinite(el.duration))resolve(el.duration);
     else{el.addEventListener('loadedmetadata',()=>resolve(el.duration),{once:true});el.addEventListener('error',()=>reject(Error('decode')),{once:true});}
   }));assert.ok(duration>0);
   assert.match(await media.getAttribute('src'),/^blob:/);
   const decoded=await media.evaluate(async el=>{
     const blob=await (await fetch(el.src)).blob();
     return new Promise((resolve,reject)=>{
       const reader=new FileReader();
       reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(reader.error);
       reader.readAsDataURL(blob);
     });
   });
   const {mime,buf}=files[name.split('.')[0]];
   assert.equal(decoded,'data:'+mime+';base64,'+buf.toString('base64'));
   await f.locator('.modal-card').getByRole('button',{name:'关闭预览',exact:true}).click();
 }
 const audioReads=calls.filter(c=>c.name==='comfyui_get_media'&&c.arguments.outputId==='sound').map(c=>c.arguments.offset);
 assert.deepEqual(audioReads,[0,192*1024]);assert.deepEqual(errors,[]);
});
test('one Studio · immutable large preview uses one frame ID across chunks and does not refetch for unchanged frame revisions',opts,async t=>{
 const {largePNG}=await import('./ui/media-fixtures.mjs'),buf=Buffer.from(largePNG()),fid='d'.repeat(64);
 const {frame:f,page,calls,errors}=await fixture(t,'studio.html',async(n,a)=>{
   if(n==='comfyui_ui_state')return oneFlow({jobs:[{...sharedJob('live','running'),hasPreview:true,previewRevision:7}]});
   if(n==='comfyui_get_preview'){
     assert.equal(a.jobId,'live');if(a.offset)assert.equal(a.frameId,fid);
     const end=Math.min(buf.length,a.offset+a.limit);
     return {mime:'image/png',frameId:fid,total:buf.length,offset:a.offset,nextOffset:end<buf.length?end:undefined,data:buf.subarray(a.offset,end).toString('base64')};
   }throw Error(n);
 });
 const im=f.locator('.studio-preview img');await im.waitFor();await im.evaluate(el=>el.decode());assert.equal(await im.evaluate(el=>el.naturalWidth),1);
 await page.waitForTimeout(1700);
 assert.deepEqual(calls.filter(c=>c.name==='comfyui_get_preview').map(c=>c.arguments.offset),[0,192*1024,384*1024]);assert.deepEqual(errors,[]);
});

test('one Studio: completed images are attached only after a separate affirmative choice; chat receives one receipt, no local paths',opts,async t=>{
 const buf=Buffer.from((await import('./ui/media-fixtures.mjs')).image,'base64');
 const job={...sharedJob('safe-job','completed'),outputs:[{id:'the-image',kind:'image',localPath:'/not-for-chat',filename:'excluded-name.png'}]};
 const {frame:f,page,calls}=await fixture(t,'studio.html',async(n,a)=>{
   if(n==='comfyui_ui_state')return oneFlow({jobs:[job]});
   if(n==='comfyui_get_media'){assert.deepEqual([a.jobId,a.outputId],['safe-job','the-image']);return {data:buf.toString('base64'),mime:'image/png',offset:0,total:buf.length};}
   if(n==='comfyui_create_receipt')return {receipt:'b'.repeat(48)};
   throw Error(n);
 });
 await f.getByRole('button',{name:'将图片附到当前对话…'}).click();
 assert.equal(await page.evaluate(()=>window.records.messages.length),0);
 assert.equal(calls.filter(c=>c.name==='comfyui_get_media').length,0);
 await f.getByRole('button',{name:'确认附图发送'}).click();
 await page.waitForFunction(()=>window.records.messages.length===1);
 const m=await page.evaluate(()=>window.records.messages[0]);
 assert.deepEqual(m.content.map(c=>c.type),['text','image']);assert.ok(m.content[0].text.includes('comfyui_read_completion'));
 assert.ok(!m.content[0].text.includes('excluded-name')&&!m.content[0].text.includes('not-for-chat'));assert.equal(m.content[1].data,buf.toString('base64'));
});

test('structured-only launch focuses exact job; live detail updates, verifies receipt, opens output >10 and attaches the selected image only',opts,async t=>{
 const seed=sharedJob('focus-me','running');let running=true;
 const png=(await import('./ui/media-fixtures.mjs')).image;
 const outputs=Array.from({length:14},(_,i)=>({id:'archive-'+i,outputId:'part-'+i,filename:'pic-'+i+'.png',kind:'image',mimeType:'image/png',jobId:seed.id,workflowName:'test',promptId:'p'}));
 const snap=()=>({...seed,status:running?'running':'completed',outputs:running?[]:outputs.slice(0,4)});
 const {frame:f,page,calls,errors}=await fixture(t,'studio.html',async(n,a)=>{
   if(n==='comfyui_ui_state')return oneFlow({jobs:[snap()]});
   if(n==='comfyui_get_job'){assert.equal(a.jobId,seed.id);return {job:{...snap(),outputs:running?[]:outputs},notificationDelivery:running?'none':'accepted-by-agentapi'};}
   if(n==='comfyui_get_outputs')return {assets:outputs,jobId:seed.id};
   if(n==='comfyui_get_media'){assert.equal(a.jobId,seed.id);assert.equal(a.outputId,'part-12');return {offset:0,data:png,total:Buffer.from(png,'base64').length,mime:'image/png'};}
   if(n==='comfyui_output_path'){assert.equal(a.outputId,'part-12');return {path:'C:/local/non-chat-pic-12.png'};}
   if(n==='comfyui_create_receipt')return {receipt:'c'.repeat(48)};
   throw Error(n);
 });
 await f.getByText('TARGET focus-me').first().waitFor();await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[{type:'text',text:'summary only'}],structuredContent:{initialTab:'queue',focusJobId:'focus-me'}}},'*'));
 const d=f.getByRole('dialog',{name:'任务详情'});await d.getByText(/4\/10 步/).waitFor();
 running=false;await d.getByText(/宿主已接受；不代表 Agent 已继续执行/).waitFor();
 await d.getByRole('button',{name:'查看 pic-12.png',exact:true}).click();
 await f.locator('.modal-card img').waitFor();await f.getByRole('button',{name:'复制路径'}).click();
 await f.getByLabel('请在本地复制（Ctrl+C）').waitFor();
 await f.getByRole('button',{name:'将所选图片附到当前对话…'}).click();assert.equal(await page.evaluate(()=>window.records.messages.length),0);
 await f.getByRole('button',{name:'确认发送所选图片'}).click();await page.waitForFunction(()=>window.records.messages.length===1);
 const m=await page.evaluate(()=>window.records.messages[0]);
 assert.equal(m.content[1].data,png);assert.ok(!JSON.stringify(m).includes('non-chat-pic-12'));
 assert.equal(calls.filter(c=>c.name==='comfyui_output_path').length,1);assert.deepEqual(errors,[]);
});
test('rerun requires confirmation; missed ACK recovers original key and never resubmits',opts,async t=>{
 const job=sharedJob('failed-job','failed');let key,lookups=0;
 const {frame:f,calls}=await fixture(t,'studio.html',async(n,a)=>{
   if(n==='comfyui_ui_state')return oneFlow({jobs:[job]});
   if(n==='comfyui_ui_job_action'){assert.equal(a.action,'retry');key=a.idempotencyKey;throw Error('lost ack');}
   if(n==='comfyui_find_submission'){
     assert.equal(a.idempotencyKey,key);
     return {found:true,jobIds:['found-job'],...(++lookups===2?{job:{id:'found-job'}}:{})};
   }
   throw Error(n);
 });
 await f.getByRole('button',{name:'重新运行'}).click();assert.equal(calls.filter(c=>c.name==='comfyui_ui_job_action').length,0);
 await f.getByRole('button',{name:'确认重新运行'}).click();await f.getByRole('button',{name:'找回原重新运行任务'}).waitFor();
 await f.getByRole('button',{name:/工作流管理/}).click();await f.getByRole('button',{name:/任务队列/}).click();
 await f.getByRole('button',{name:'找回原重新运行任务'}).click();
 await f.getByText(/尚无实际任务记录/).waitFor();
 assert.equal(await f.getByRole('button',{name:'重新运行',exact:true}).count(),0);
 await f.getByRole('button',{name:'找回原重新运行任务'}).click();await f.getByRole('button',{name:'重新运行',exact:true}).waitFor();
 assert.equal(calls.filter(c=>c.name==='comfyui_ui_job_action').length,1);
});
test('rerun shows the known MCP rejection instead of prompting recovery of a known result',opts,async t=>{
 const {frame:f,calls,errors}=await fixture(t,'studio.html',async(n,a)=>{
   if(n==='comfyui_ui_state')return oneFlow({jobs:[sharedJob('failed-job','failed')]});
   if(n==='comfyui_ui_job_action'){
     assert.equal(a.action,'retry');
     return {isError:true,content:[{type:'text',text:'ComfyUI did not accept the rerun'}],
       structuredContent:{job:{id:'rejected-job',submissionStatus:'rejected',error:{message:'invalid model selection'}}}};
   }
   throw Error(n);
 });
 await f.getByRole('button',{name:'重新运行',exact:true}).click();
 await f.getByRole('button',{name:'确认重新运行'}).click();
 await f.getByText('ComfyUI 拒绝重新运行：invalid model selection').waitFor();
 assert.equal(await f.getByRole('button',{name:'找回原重新运行任务'}).count(),0);
 assert.equal(calls.filter(c=>c.name==='comfyui_ui_job_action').length,1);
 assert.deepEqual(errors,[]);
});
test('uncertain first submission can be unlocked only after exact negative lookup + human verification; still the original key',opts,async t=>{
 const attempts=[];
 const {frame:f}=await fixture(t,'studio.html',async(n,a)=>{
  if(n==='comfyui_ui_state')return oneFlow();
  if(a.action==='validate')return {validation:{valid:true}};if(a.action==='run'){attempts.push(a.idempotencyKey);if(attempts.length===1)throw Error('lost');return {job:{id:'j'}};}
  if(n==='comfyui_find_submission'){assert.equal(a.idempotencyKey,attempts[0]);return {found:false};}
  throw Error(n);
 });
 await f.getByRole('button',{name:/工作流管理/}).click();
 const run=f.getByRole('button',{name:'一键运行'});await run.click();await f.getByRole('button',{name:'按原提交键找回'}).click();
 await f.getByRole('button',{name:'我已核实未提交，允许使用原键重试'}).click();assert.equal(attempts.length,1);
 const steps=f.getByLabel('采样步数'),original=await steps.inputValue();
 await steps.fill(original==='6'?'7':'6');await run.click();
 await f.getByText(/原提交的参数、工作流版本或设备已更改；未提交/).waitFor();
 assert.equal(attempts.length,1,'changed intent must be blocked before a second submission');
 await steps.fill(original);await run.click();
 await f.getByText(/已提交任务：j/).waitFor();assert.equal(attempts.length,2);assert.equal(attempts[0],attempts[1]);
});

test('a changed catalog revision replaces lazy workflow parameters before another run',opts,async t=>{
 let rev='2026-05-30T00:00:00.000Z',steps=16;
 let releaseNewDetail;
 const detailGate=new Promise(r=>{releaseNewDetail=r;});
 t.after(releaseNewDetail);
 const {frame:f,page,calls,errors}=await fixture(t,'studio.html',async(n,a)=>{
   if(n==='comfyui_ui_state')return oneFlow({workflows:[{...wfFixture,updatedAt:rev,lazyDetails:true,editorPaging:true,params:[]}]});
   if(n==='comfyui_ui_workflow_action' && a.action==='read_editor'){
     if(steps===22)await detailGate;
     return {id:wfFixture.id,updatedAt:rev,parameterPage:{offset:0,total:wfFixture.params.length,limit:16,
       items:wfFixture.params.map(p=>p.key==='sampler.steps'?{...p,currentValue:steps}:p)}};
   }
   throw Error(n);
 });
 await f.getByRole('button',{name:/工作流管理/}).click();
 const input=f.getByLabel('采样步数');
 await input.waitFor();
 assert.equal(await input.inputValue(),'16');
 await input.fill('19');
 steps=22;rev='2026-06-01T00:00:00.000Z';
 await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
   jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[{type:'text',text:'{}'}]},
 },'*'));
 await f.getByText('正在加载工作流参数…',{exact:true}).waitFor();
 assert.equal(await f.getByRole('button',{name:'一键运行',exact:true}).isDisabled(),true);
 releaseNewDetail();
 await input.waitFor();
 assert.equal(await input.inputValue(),'22');
 assert.ok(calls.filter(c=>c.arguments.action==='read_editor').length>=2);
 assert.equal(calls.filter(c=>c.name==='comfyui_get_workflow').length,0);
 assert.equal(await f.getByRole('button',{name:'一键运行',exact:true}).isEnabled(),true);
 assert.deepEqual(errors,[]);
});

test('history pages and asset search use full authorized server collections; reusing another template’s archived values beats lazy defaults',opts,async t=>{
 let releaseDetails;const detailGate=new Promise(r=>{releaseDetails=r;}),seenDetail=[];
 const first={...wfFixture,id:'wf-first'},other={...wfFixture,id:'wf-target',name:'目标摄影',lazyDetails:true,params:[]};
 const picked={id:'asset-older',jobId:'j-old',filename:'late-only.png',workflowName:other.name,workflowId:other.id,kind:'image',paramsSummary:{'sampler.steps':11}};
 const {frame:f,calls,errors}=await fixture(t,'studio.html',async(n,a)=>{
   if(n==='comfyui_ui_state')return oneFlow({jobs:[sharedJob(a.jobOffset?'older-job':'first-job','completed')],jobTotal:88,assetTotal:a.assetSearch?1:112,
     assets:a.assetOffset||a.assetSearch?[picked]:[],workflows:[first,other]});
   if(n==='comfyui_get_workflow'){assert.equal(a.workflowId,other.id);seenDetail.push(a.workflowId);await detailGate;return {...other,params:wfFixture.params};}
   if(n==='comfyui_ui_job_media')return {};
   throw Error(n);
 });
 await f.getByRole('button',{name:'下一页任务'}).click();await f.getByText('TARGET older-job').waitFor();
 await f.getByRole('button',{name:/生成资产/}).click();await f.getByRole('button',{name:'下一页资产'}).click();await f.getByText('late-only.png',{exact:true}).waitFor();
 await f.getByPlaceholder('搜索文件名、模型或工作流...').fill('late-only');await t.waitFor(()=>assert.ok(calls.some(c=>c.arguments.assetSearch==='late-only'&&!c.arguments.assetOffset)));
 await f.getByRole('button',{name:'复用参数'}).click();
 await f.getByRole('button',{name:'读取完整旧版详情'}).waitFor();
 assert.equal(seenDetail.length,0,'older broad reads are never automatic');
 await f.getByRole('button',{name:'读取完整旧版详情'}).click();
 const run=f.getByRole('button',{name:'一键运行'});await t.waitFor(()=>assert.ok(seenDetail.length));
 try{assert.equal(await run.isDisabled(),true,'must not allow submitting the summary before the archived overrides load');}
 finally{releaseDetails();}
 const input=f.getByLabel('采样步数');await input.waitFor();
 assert.equal(await input.inputValue(),'11','first visible input must already show the archived value');
 assert.equal(await run.isEnabled(),true);
 assert.ok(calls.some(c=>c.arguments.jobOffset===40));assert.ok(calls.some(c=>c.arguments.assetOffset===60));assert.deepEqual(errors,[]);
});
test('import preserves category/tags/notes; new notification policy requires a second explicit action; empty timeout not silently set',opts,async t=>{
 let imported,saved;
 const {frame:f,calls,errors}=await fixture(t,'studio.html',async(n,a)=>{
   if(n==='comfyui_ui_state')return oneFlow({settings:{language:'zh-CN',notifyMode:'none',defaultTimeoutSec:300}});
   if(a.action==='import_json'){imported=a;return {workflow:{id:'new-one'}};}
   if(a.action==='save'){saved=a.settings;return {ok:true};}
   throw Error(n);
 });
 await f.getByRole('button',{name:/工作流管理/}).click();await f.getByRole('button',{name:'导入 JSON'}).click();
 await f.getByLabel('分类',{exact:true}).fill('产品摄影');await f.getByLabel('标签（逗号分隔）').fill('灯光，样品,灯光');
 await f.getByLabel('工作流说明 / 使用经验').fill('正面布光');await f.getByPlaceholder('粘贴 ComfyUI UI 导出 JSON 或 API Prompt JSON...').fill('{"1":{}}');
 await f.getByRole('button',{name:'导入并提取参数'}).click();await t.waitFor(()=>assert.ok(imported));
 assert.deepEqual([imported.category,imported.tags,imported.description,imported.overwrite],['产品摄影',['灯光','样品'],'正面布光',false]);
 await f.getByRole('button',{name:/^设置/}).click();
 const timeout=f.getByLabel('默认等待超时 (秒)');await timeout.fill('');
 await f.getByRole('button',{name:'保存设置'}).click();await f.getByText('等待超时须为 1–86400 的整数秒。').waitFor();assert.equal(saved,undefined);
 await timeout.fill('42');
 await f.getByLabel(/任务完成通知策略/).selectOption('sidecar_new_conversation');
 await f.getByRole('button',{name:'保存设置'}).click();await f.getByRole('button',{name:'暂不开启'}).click();assert.equal(saved,undefined);
 await f.getByRole('button',{name:'保存设置'}).click();await f.getByRole('button',{name:'确认保存完成通知策略'}).click();await t.waitFor(()=>assert.ok(saved));
 assert.deepEqual(saved,{defaultTimeoutSec:42,notifyMode:'sidecar_new_conversation'});assert.equal(calls.filter(c=>c.arguments.action==='save').length,1);assert.deepEqual(errors,[]);
});
test('archive-only forget is ID-bound and separately confirmed; never routes to filesystem delete',opts,async t=>{
  const a={id:'m-ref',outputId:'out-ref',jobId:'owned',workflowName:'f',filename:'voice.wav',kind:'audio',mimeType:'audio/wav'};
  const buf=Buffer.from((await import('./ui/media-fixtures.mjs')).wave());
  const {frame:f,calls,errors}=await fixture(t,'studio.html',async(n,x)=>{
    if(n==='comfyui_ui_state')return oneFlow({assets:[a]});
    if(n==='comfyui_get_media'){const stop=Math.min(x.offset+x.limit,buf.length);return {mime:a.mimeType,mediaRevision:'a'.repeat(64),total:buf.length,data:buf.subarray(x.offset,stop).toString('base64'),offset:x.offset,nextOffset:stop<buf.length?stop:undefined};}
    if(n==='comfyui_forget_asset')return {forgotten:true,deletedFile:false};throw Error(n);
  });
  await f.getByRole('button',{name:/生成资产/}).click();await f.getByRole('button',{name:'voice.wav'}).click();await f.getByRole('button',{name:'仅从资产库移除…'}).click();
  assert.ok(!calls.some(c=>c.name==='comfyui_forget_asset'));await f.getByRole('button',{name:'确认仅移除索引'}).click();
  await f.getByText('已移除索引；本机文件保留。').waitFor();
  assert.deepEqual(calls.filter(c=>c.name==='comfyui_forget_asset').map(c=>c.arguments),[{jobId:'owned',outputId:'out-ref',confirm:true}]);
  assert.ok(!calls.some(c=>c.name==='comfyui_ui_job_action'));assert.deepEqual(errors,[]);
});

test("release Studio edits an exact Seed, chooses an output and controls the staged batch in the existing queue", opts, async t => {
  let batch;
  const workflow = {
    id: "flow", name: "Selective", nodeCount: 3, category: "test", sourceFormat: "api",
    tags: [], loadArea: [], skillFiles: [],
    params: [{ key: "seed", labelZh: "精确 Seed", label:"Exact Seed", kind: "seed", valueType: "integer",
      defaultValue: "18446744073709551614", nodeId: "4", inputName: "seed" }],
  };
  const {frame:f, calls, errors} = await fixture(t, "studio.html", async(name,args) => {
    if (name === "comfyui_ui_state") return {
      ws:{connected:true}, settings:{language:"zh-CN"}, jobs:[], assets:[], logs:[],
      workflows:[workflow], batches: batch ? [batch] : [],
    };
    if (name === "comfyui_get_workflow") return {...workflow,outputNodes:[{id:"7",title:"预览输出"},{id:"8",title:"完整输出"}]};
    if (name === "comfyui_ui_workflow_action" && args.action === "validate") return {validation:{valid:true}};
    if (name === "comfyui_ui_workflow_action" && args.action === "run") {
      batch={id:"batch-test",name:"Selective",paused:true,canceled:false,entries:[{status:"staged"},{status:"staged"}]};
      return {ok:true,batch};
    }
    if (name === "comfyui_batch_control" && args.action === "resume") {
      batch={...batch,paused:false};
      return {batch};
    }
    throw Error("Unexpected operation "+name);
  });
  await f.getByRole("button",{name:/工作流管理/}).click();
  await f.getByRole("button",{name:"选择输出节点"}).click();
  await f.getByLabel(/预览输出/).check();
  await f.getByLabel("精确 Seed").fill("18446744073709551613");
  await f.getByLabel("批次数量").selectOption("2");
  await f.getByLabel("批量 Seed").selectOption("increment");
  await f.getByLabel("先暂停提交").check();
  await f.getByRole("button",{name:"一键运行"}).first().click();
  await f.getByRole("button",{name:"恢复提交"}).click();
  const run=calls.find(c=>c.name==="comfyui_ui_workflow_action"&&c.arguments.action==="run");
  assert.ok(run);
  assert.equal(run.arguments.params.seed,"18446744073709551613");
  assert.deepEqual(run.arguments.outputNodes,["7"]);
  assert.equal(run.arguments.seedStrategy,"increment");
  assert.equal(run.arguments.startPaused,true);
  assert.deepEqual(errors,[]);
});

test('inline card resumes the original meter after AGY not-ready, renders intermediate ticks, and never passes its proof to another job',opts,async t=>{
  const id='tracked',proof='1234567891234.'+'a'.repeat(64);
  const prior={...sharedJob(id,'queued'),progress:{percent:0,isDeterminate:false,label:'等待 GPU / 排队中…'}};
  const status=(status,percent)=>({id,status,progress:{percent,isDeterminate:true,label:'当前节点'}});
  let callsForJob=0, emitSecond, emitDone;
  const second=new Promise(r=>{emitSecond=r;}),done=new Promise(r=>{emitDone=r;});
  const {page,frame:f,calls,errors}=await fixture(t,'inline-card.html',async(name,args)=>{
    assert.equal(name,'comfyui_watch_job');
    if(args.jobId!=='tracked'){
      assert.equal(args.inlineWatch,undefined);
      return {job:sharedJob(args.jobId,'completed')};
    }
    assert.equal(args.inlineWatch,proof);
    callsForJob++;
    if(callsForJob===1)throw Error('[permission_denied] mcp server "agy-comfyui_comfyui" is not ready (status MCP_SERVER_STATUS_ERROR)');
    if(callsForJob===2){
      assert.equal(args.waitMs,0);
      return {progressOnly:true,revision:1,job:status('running',40)};
    }
    if(callsForJob===3){
      assert.equal(args.afterRevision,1);
      await second;
      return {progressOnly:true,revision:2,job:status('running',75)};
    }
    if(callsForJob===4){
      assert.equal(args.afterRevision,2);
      await done;
      return {progressOnly:true,revision:3,job:status('completed',100)};
    }
    throw Error('Unexpected watch after completion');
  },()=>({structuredContent:{job:prior},content:[],_meta:{'agy-comfyui/inline-watch':proof}}));
  await f.getByText('排队中',{exact:true}).waitFor();
  await f.getByText(/MCP 服务未就绪/).waitFor();
  await f.getByText('40%',{exact:true}).waitFor();
  assert.equal(await f.getByText('TARGET tracked',{exact:true}).count(),1);
  assert.equal(await f.getByText('已完成',{exact:true}).count(),0);
  assert.equal(await f.getByText(/MCP 服务未就绪/).count(),0);
  assert.equal(await f.getByRole('button',{name:'取消任务',exact:true}).count(),0);
  emitSecond();
  await f.getByText('75%',{exact:true}).waitFor();
  assert.equal(await f.getByText('已完成',{exact:true}).count(),0);
  emitDone();
  await f.getByText('100%',{exact:true}).waitFor();
  await f.getByText('已完成',{exact:true}).waitFor();
  assert.equal(await f.getByRole('button',{name:'重新运行',exact:true}).count(),0);
  await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
    jsonrpc:'2.0',method:'ui/notifications/tool-input',params:{arguments:{jobId:'next'}}
  },'*'));
  await f.getByText('TARGET next',{exact:true}).waitFor();
  assert.ok(calls.some(c=>c.arguments.jobId==='next'&&!c.arguments.inlineWatch));
  assert.deepEqual(errors,[]);
});

test('a late watch grant restarts a denied subscription without reverting a live card to queued',opts,async t=>{
  const id='late-grant',proof='1234567891234.'+'b'.repeat(64);
  const running=sharedJob(id,'running');
  const {page,frame:f,calls,errors}=await fixture(t,'inline-card.html',async(name,args)=>{
    assert.equal(name,'comfyui_watch_job');
    assert.equal(args.jobId,id);
    if(args.inlineWatch){
      assert.equal(args.inlineWatch,proof);
      return {progressOnly:true,revision:2,job:{...running,status:'completed',progress:{percent:100,isDeterminate:true,label:'完成回执'}}};
    }
    if(args.waitMs>0)throw Error('宿主没有传递此任务的会话身份');
    return {job:running,revision:1};
  });
  const notify=(method,params)=>page.evaluate(({method,params})=>{
    document.querySelector('iframe').contentWindow.postMessage({jsonrpc:'2.0',method,params},'*');
  },{method,params});
  await f.getByText('ComfyUI 生成任务',{exact:true}).waitFor();
  await notify('ui/notifications/tool-input',{arguments:{jobId:id}});
  await f.getByText('40%',{exact:true}).waitFor();
  await f.getByText(/当前卡片无法读取/).waitFor();
  assert.equal(await f.getByRole('button',{name:'取消任务',exact:true}).count(),0);
  await notify('ui/notifications/tool-result',{content:[],structuredContent:{job:sharedJob(id,'queued')},
    _meta:{'agy-comfyui/inline-watch':proof}});
  await f.getByText('完成回执',{exact:true}).waitFor();
  assert.equal(await f.getByText(/当前卡片无法读取/).count(),0);
  assert.deepEqual(calls.map(c=>c.arguments.inlineWatch),[undefined,undefined,proof]);
  assert.deepEqual(errors,[]);
});

test('a late terminal receipt finishes the restricted card without exposing media or controls',opts,async t=>{
  const id='result-recovered';
  const unresolved=sharedJob(id,'unresolved');
  const {page,frame:f,calls,errors}=await fixture(t,'inline-card.html',async(name,args)=>{
    assert.equal(name,'comfyui_watch_job');
    assert.equal(args.jobId,id);
    return {progressOnly:true,revision:1,job:unresolved};
  });
  const notify=(method,params)=>page.evaluate(({method,params})=>{
    document.querySelector('iframe').contentWindow.postMessage({jsonrpc:'2.0',method,params},'*');
  },{method,params});
  await f.getByText('ComfyUI 生成任务',{exact:true}).waitFor();
  await notify('ui/notifications/tool-input',{arguments:{jobId:id}});
  await f.locator('.pill.unresolved').waitFor();
  const job={...sharedJob(id,'completed'),outputs:[{id:'exact-image',kind:'image'}]};
  await notify('ui/notifications/tool-result',{content:[],structuredContent:{job}});
  await f.locator('.pill.completed').waitFor();
  assert.equal(await f.getByRole('progressbar').getAttribute('aria-valuenow'),'100');
  assert.equal(await f.getByRole('button',{name:'重新运行',exact:true}).count(),0);
  assert.equal(await f.locator('.inline-media-stage').count(),0);
  assert.deepEqual(calls.map(c=>c.name),['comfyui_watch_job']);
  assert.deepEqual(errors,[]);
});

test('batch wait card shows only the selected jobs with their individual outcomes',opts,async t=>{
  const jobIds=['A','B','C'];
  const jobs=jobIds.map(id=>sharedJob(id,id==='B'?'running':'completed'));
  const {page,frame:f,calls,errors}=await fixture(t,'inline-card.html',(name,args)=>{
    assert.equal(name,'comfyui_watch_job');
    assert.deepEqual(args.jobIds,jobIds);
    return {jobs,batchRevision:'a'.repeat(64)};
  });
  const notify=(method,params)=>page.evaluate(({method,params})=>{
    document.querySelector('iframe').contentWindow.postMessage({jsonrpc:'2.0',method,params},'*');
  },{method,params});
  await f.getByText('ComfyUI 生成任务',{exact:true}).waitFor();
  await notify('ui/notifications/tool-input',{arguments:{jobIds}});
  await f.getByText('正在等待各项结果…').waitFor();
  const result=jobs=>({content:[],structuredContent:{jobIds,allTerminal:true,allCompleted:false,jobs}});
  await notify('ui/notifications/tool-result',result(jobIds.map(id=>sharedJob(id==='B'?'foreign':id,'completed'))));
  const partial=result(jobs);
  Object.assign(partial.structuredContent,{allTerminal:false,timedOut:true});
  await notify('ui/notifications/tool-result',partial);
  await f.getByText('等待已超时，未完成的任务可能仍在运行。').waitFor();
  await t.waitFor(()=>assert.ok(calls.length>=1));
  await notify('ui/notifications/tool-result',result(jobIds.map(id=>sharedJob(id,id==='B'?'failed':'completed'))));
  await f.getByText('已失败',{exact:true}).waitFor();
  assert.equal(await f.getByText('已完成',{exact:true}).count(),2);
  assert.equal(await f.getByText('foreign',{exact:true}).count(),0);
  assert.equal(await f.getByText(/等待已超时/).count(),0);
  assert.equal(await f.getByRole('progressbar').count(),3);
  assert.ok(calls.every(call=>call.name==='comfyui_watch_job'));
  assert.deepEqual(errors,[]);
});

test('compact Antigravity aux_pane sizing prevents horizontal overflow, bounds inline card width, and surfaces pending reload in Settings', opts, async t => {
  const {page,frame:f,errors}=await fixture(t,'studio.html',async name=>{
    assert.equal(name,'comfyui_ui_state');
    const wf={name:'Compact Workflow',id:'wf-compact',params:[
      {key:'steps',nodeId:'1',inputName:'steps',kind:'steps',valueType:'integer',label:'Steps',currentValue:20},
      {key:'prompt',nodeId:'2',inputName:'text',kind:'positive_prompt',valueType:'string',label:'Prompt',currentValue:'a scenic mountain'}
    ],tags:['txt2img'],loadArea:[],skillFiles:[],sourceFormat:'api',nodeCount:2,category:'txt2img'};
    return {
      ws:{connected:true,queueRemaining:0},
      pluginInfo:{version:'9.9.9',isTestBuild:false,channel:'main',installMode:'bundle'},
      settings:{language:'zh-CN',comfyUrl:'http://127.0.0.1:8188'},
      jobs:[sharedJob('compact-job','completed')],
      assets:[],logs:[],workflows:[wf],
    };
  });
  await page.setViewportSize({width:460,height:720});
  await f.getByText('TARGET compact-job').waitFor();
  const frameEl = await page.frameLocator('iframe').locator('html');
  assert.equal(await frameEl.getAttribute('data-surface'), 'compact');
  for (const tabLabel of [/任务队列/, /工作流管理/, /设置/]) {
    await f.getByRole('button', {name: tabLabel}).click();
    const overflow = await frameEl.evaluate(el => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
    assert.ok(overflow.scrollWidth <= overflow.clientWidth + 1, `Horizontal overflow at 460px: ${JSON.stringify(overflow)}`);
  }
  await f.getByText(/待重载生效/).waitFor();
  assert.deepEqual(errors, []);

  // Inline card remains compact (<= 460px) even inside a wide chat viewport
  const inline = await fixture(t, 'inline-card.html', async () => ({
    ws: { connected: true },
    job: sharedJob('inline-compact', 'completed'),
  }), () => ({ content: [{ type: 'text', text: JSON.stringify({ job: sharedJob('inline-compact', 'completed') }) }] }));
  await inline.page.setViewportSize({ width: 1000, height: 800 });
  await inline.frame.getByText('TARGET inline-compact').waitFor();
  const box = await inline.frame.locator('.inline-wrap').boundingBox();
  assert.ok(box && box.width <= 460, `Expected compact inline card <= 460px, got ${box?.width}`);
  assert.deepEqual(inline.errors, []);
});
