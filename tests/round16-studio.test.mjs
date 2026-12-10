// Compiled Studio/Inline MCP Apps running in a Chromium sandbox, with a
// loopback MCP Apps host that can delay replies and send partial context.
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
  try{
    await access(path);
    if(process.platform==='win32'||spawnSync(path,['--version'],{timeout:4000}).status===0){executable=path;break;}
  }catch{}
}
const opts={timeout:30000,skip:executable?false:'No Chromium (set AGY_CHROMIUM)'};
const reply=(body,isError=false)=>({content:[{type:'text',text:JSON.stringify(body)}],structuredContent:body,...(isError?{isError:true}:{})});
const [v1,v2,v3]=['2026-06-02T01:00:00.000Z','2026-06-02T02:00:00.000Z','2026-06-02T03:00:00.000Z'];
const steps=(currentValue)=>({key:'steps',label:'Steps',labelZh:'步数',kind:'steps',valueType:'integer',min:1,max:50,currentValue});
const prompt=(currentValue)=>({key:'prompt',label:'Prompt',labelZh:'提示词',kind:'positive_prompt',valueType:'string',currentValue});
const row=(updatedAt,count,text)=>({id:'flow',name:'Revision fixture',description:'',category:'image',tags:[],sourceFormat:'api',
  nodeCount:2,updatedAt,loadArea:[],skillFiles:[],params:[steps(count),prompt(text)]});
const state=(workflow,language='zh-CN')=>reply({ws:{connected:true},settings:{language},jobs:[],assets:[],logs:[],workflows:[workflow]});

async function fixture(t,{handler,initial={},file='studio.html',displayMode='inline',width=1060}){
  const html=await readFile(join(root,'dist/ui',file),'utf8');
  const bridge=(await readFile(new URL('./ui/pipeline-host.mjs',import.meta.url),'utf8')).replace("displayMode: 'inline'",'displayMode: '+JSON.stringify(displayMode));
  const server=createServer((req,res)=>{
    res.setHeader('content-type',req.url==='/bridge'?'text/javascript':'text/html;charset=utf-8');
    res.end(req.url==='/bridge'?bridge:req.url==='/studio'?html:'<!doctype html><meta charset="utf-8"><iframe sandbox="allow-scripts" style="width:100%;height:96vh"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const browser=await chromium.launch({headless:true,executablePath:executable});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width,height:850}});
  page.setDefaultTimeout(6000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('initialScene',()=>reply(initial));
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('proxyTool',(_id,{name,arguments:args})=>handler(name,args));
  await page.goto('http://127.0.0.1:'+server.address().port);
  const notify=(method,params)=>page.evaluate(({method,params})=>document.querySelector('iframe').contentWindow.postMessage({jsonrpc:'2.0',method,params},'*'),{method,params});
  return {f:page.frameLocator('iframe'),notify,errors};
}

test('eager Studio writes only actual changes against the displayed revision; concurrent edits are not overwritten',opts,async t=>{
  let workflow=row(v1,10,'original prompt'), visibleWorkflow=workflow;
  const attempts=[];
  const {f,errors}=await fixture(t,{handler(name,args){
    // Keep unsolicited list reads on the displayed revision until the
    // stale write is rejected. Otherwise the watcher can preempt this
    // specific server-side revision-refusal branch on a busy browser.
    if(name==='comfyui_ui_state')return state(visibleWorkflow);
    assert.equal(name,'comfyui_ui_workflow_action');
    assert.equal(args.action,'update_params');
    attempts.push(args);
    if(args.expectedWorkflowUpdatedAt!==workflow.updatedAt) {
      visibleWorkflow=workflow;
      return reply({code:'WORKFLOW_REVISION_MISMATCH',submitted:false,error:'stale',workflowId:'flow',
        expectedWorkflowUpdatedAt:args.expectedWorkflowUpdatedAt,currentWorkflowUpdatedAt:workflow.updatedAt},true);
    }
    workflow=row(v3,args.params.steps,workflow.params[1].currentValue);
    visibleWorkflow=workflow;
    return reply({ok:true,workflow:{id:'flow',updatedAt:v3}});
  }});
  await f.getByRole('button',{name:/工作流管理/}).click();
  const input=f.getByLabel('步数',{exact:true}),text=f.getByLabel('提示词',{exact:true});
  const save=f.getByRole('button',{name:'保存参数',exact:true});
  await save.click();
  await f.getByText('没有修改的参数可保存。',{exact:true}).waitFor();
  await input.fill('999');
  await save.click();
  await f.getByText('步数 数值无效',{exact:true}).waitFor();
  assert.equal(attempts.length,0);

  await input.fill('12');
  workflow=row(v2,20,'concurrent prompt change');
  await save.click();
  await f.getByText('未保存旧版本的修改。请复核当前模板。',{exact:true}).waitFor();
  await f.getByText(/已重新读取更新的模板/).waitFor();
  assert.equal(await input.inputValue(),'20');
  assert.equal(await text.inputValue(),'concurrent prompt change');
  assert.deepEqual(attempts,[{action:'update_params',workflowId:'flow',expectedWorkflowUpdatedAt:v1,params:{steps:12}}]);

  await input.fill('25');
  await save.click();
  await f.getByText(/参数默认配置已保存/).waitFor();
  await t.waitFor(async()=>{assert.equal(await input.inputValue(),'25');assert.equal(await text.inputValue(),'concurrent prompt change');});
  assert.deepEqual(attempts[1],{action:'update_params',workflowId:'flow',expectedWorkflowUpdatedAt:v2,params:{steps:25}});
  assert.equal(workflow.updatedAt,v3);
  assert.equal(attempts.length,2);
  assert.deepEqual(errors,[]);
});

test('Studio does not send an unpinned persistent write when older service omits the revision',opts,async t=>{
  let saves=0;
  const {f,errors}=await fixture(t,{handler(name,args){
    if(name==='comfyui_ui_state')return state(row(undefined,10,'unchanged'),'en');
    saves++;
    throw Error('Unexpected action '+args.action);
  }});
  await f.getByRole('button',{name:/Workflows/}).click();
  await f.getByLabel('步数',{exact:true}).fill('12');
  await f.getByRole('button',{name:'Save Params',exact:true}).click();
  await f.getByText(/No saved workflow revision was available. No defaults were written/).waitFor();
  assert.equal(saves,0);
  assert.deepEqual(errors,[]);
});

const job=(id,workflowName,status='unresolved')=>({id,workflowName,status,outputs:[],createdAt:v1,progress:{percent:0,isDeterminate:false,label:'Job progress'}});
test('inline input pins the job, and late invocation results cannot replace a verified restricted watch',opts,async t=>{
  const began=Promise.withResolvers(),release=Promise.withResolvers();
  t.after(release.resolve);
  const calls=[];
  const {f,notify,errors}=await fixture(t,{file:'inline-card.html',async handler(name,args){
    calls.push({name,args});
    assert.equal(name,'comfyui_watch_job');
    assert.equal(args.jobId,'exact');
    began.resolve();
    await release.promise;
    return reply({progressOnly:true,revision:2,job:{...job('exact','', 'completed'),
      progress:{percent:100,isDeterminate:true,label:'Restricted watch readback'}}});
  }});
  await f.getByText('ComfyUI 生成任务',{exact:true}).waitFor();
  await notify('ui/notifications/tool-input',{arguments:{jobId:'exact'}});
  await began.promise;
  await notify('ui/notifications/tool-result',reply({job:{...job('other','Unrelated terminal launch','completed'),
    outputs:[{id:'other-output',kind:'image'}]}}));
  await notify('ui/notifications/tool-result',reply({job:{id:'exact',status:'completed'}}));
  await notify('ui/notifications/host-context-changed',{theme:'dark'});
  await t.waitFor(async()=>assert.equal(await f.locator('html').getAttribute('data-theme'),'dark'));
  assert.equal(await f.getByText('Unrelated terminal launch',{exact:true}).count(),0);
  assert.deepEqual(calls.map(c=>[c.name,c.args.jobId]),[['comfyui_watch_job','exact']]);
  release.resolve();
  await f.getByText('Restricted watch readback',{exact:true}).waitFor();
  await notify('ui/notifications/tool-result',reply({job:{...job('exact','Late launch','completed'),
    error:{message:'Do not restore full access'},outputs:[{id:'unverified-output',kind:'image'}]}}));
  await notify('ui/notifications/host-context-changed',{theme:'light'});
  await t.waitFor(async()=>assert.equal(await f.locator('html').getAttribute('data-theme'),'light'));
  await f.getByText('Restricted watch readback',{exact:true}).waitFor();
  assert.equal(await f.getByText(/Do not restore full access/).count(),0);
  assert.equal(await f.getByRole('button',{name:'重新运行',exact:true}).count(),0);
  assert.deepEqual(calls.map(c=>[c.name,c.args.jobId]),[['comfyui_watch_job','exact']]);
  assert.deepEqual(errors,[]);
});

test('inline recheck reply cannot replace a later visit to the same job',opts,async t=>{
  let release,started;
  const waiting=new Promise(resolve=>{started=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  t.after(release);
  const {f,notify,errors}=await fixture(t,{file:'inline-card.html',initial:{job:job('A','visit one')},
    async handler(name,args){
      assert.equal(name,'comfyui_get_job');
      assert.deepEqual(args,{jobId:'A',reconcile:true});
      started();
      await gate;
      return reply({job:job('A','late previous visit','completed')});
    },
  });
  await f.getByText('visit one',{exact:true}).waitFor();
  await f.getByRole('button',{name:'核对原任务结果',exact:true}).click();
  await waiting;
  await notify('ui/notifications/tool-result',reply({job:job('B','different job')}));
  await f.getByText('different job',{exact:true}).waitFor();
  await notify('ui/notifications/tool-result',reply({job:job('A','visit two')}));
  await f.getByText('visit two',{exact:true}).waitFor();
  release();
  // Wait for the old recheck to finish before checking that the new visit state still holds.
  const recheck=f.getByRole('button',{name:'核对原任务结果',exact:true});
  await t.waitFor(async()=>assert.equal(await recheck.isEnabled(),true));
  assert.equal(await f.getByText('late previous visit',{exact:true}).count(),0);
  assert.equal(await f.getByText('visit two',{exact:true}).count(),1);
  assert.deepEqual(errors,[]);
});

test('a partial host theme update preserves fullscreen Studio layout in a narrow iframe',opts,async t=>{
  const {f,notify,errors}=await fixture(t,{displayMode:'fullscreen',width:500,handler:()=>state(row(v1,10,'initial'))});
  const page=f.locator('html');
  await t.waitFor(async()=>assert.equal(await page.getAttribute('data-surface'),'wide'));
  await notify('ui/notifications/host-context-changed',{theme:'dark'});
  await t.waitFor(async()=>assert.equal(await page.getAttribute('data-theme'),'dark'));
  assert.equal(await page.getAttribute('data-surface'),'wide');
  await notify('ui/notifications/host-context-changed',{displayMode:'inline'});
  await t.waitFor(async()=>assert.equal(await page.getAttribute('data-surface'),'compact'));
  assert.deepEqual(errors,[]);
});
