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
const [v1,v2,v3]=['2026-06-01T01:00:00.000Z','2026-06-01T02:00:00.000Z','2026-06-01T03:00:00.000Z'];
const reply=(body,isError=false)=>({content:[{type:'text',text:JSON.stringify(body)}],structuredContent:body,...(isError?{isError:true}:{})});
const row=(updatedAt,steps=10,more={})=>({id:'flow',name:'Revision fixture',description:'',category:'image',tags:[],sourceFormat:'api',
  nodeCount:2,updatedAt,loadArea:[],skillFiles:[],params:[{key:'steps',label:'Steps',labelZh:'步数',kind:'steps',
    valueType:'integer',min:1,max:50,currentValue:steps}],...more});
const state=workflow=>reply({ws:{connected:true},settings:{language:'zh-CN'},jobs:[],assets:[],logs:[],workflows:[workflow]});
const accepted=workflowUpdatedAt=>reply({validation:{valid:true,liveValidated:true,executionPlan:{workflowUpdatedAt}}});
const stale=(workflowId,expectedWorkflowUpdatedAt,currentWorkflowUpdatedAt)=>reply({
  code:'WORKFLOW_REVISION_MISMATCH',submitted:false,error:'old workflow revision',workflowId,expectedWorkflowUpdatedAt,currentWorkflowUpdatedAt,
},true);

async function fixture(t,handler){
  const html=await readFile(join(root,'dist/ui/studio.html'),'utf8');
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
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('initialScene',()=>reply({}));
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('proxyTool',(_id,{name,arguments:args})=>handler(name,args));
  await page.goto('http://127.0.0.1:'+server.address().port);
  const f=page.frameLocator('iframe');
  await f.getByRole('button',{name:/工作流管理/}).click();
  return {f,page,errors};
}

test('Studio pins displayed and validated revisions, knows a typed pre-write refusal, and requires explicit review and rerun',opts,async t=>{
  let workflow=row(v1);
  const checks=[],runs=[],submissions=[];
  const {f,errors}=await fixture(t,async(name,args)=>{
    if(name==='comfyui_ui_state')return state(workflow);
    assert.equal(name,'comfyui_ui_workflow_action');
    assert.equal(args.workflowId,'flow');
    if(args.action==='validate'){
      checks.push(args);
      if(args.expectedWorkflowUpdatedAt===v1)return stale('flow',v1,v2);
      return accepted(workflow.updatedAt);
    }
    runs.push(args);
    if(args.expectedWorkflowUpdatedAt===v2)return stale('flow',v2,v3);
    submissions.push(args);
    return reply({job:{id:'on-new-revision'}});
  });
  const validate=f.getByRole('button',{name:'验证工作流',exact:true}),run=f.getByRole('button',{name:'一键运行',exact:true});
  const refresh=f.getByRole('button',{name:'重新读取模板',exact:true}),steps=f.getByLabel('步数',{exact:true});
  await steps.fill('15');
  await validate.click();
  await refresh.waitFor();
  assert.equal(await run.isDisabled(),true);
  assert.equal(runs.length,0);
  assert.deepEqual(checks[0],{action:'validate',workflowId:'flow',params:{steps:15},expectedWorkflowUpdatedAt:v1,includePlan:true});
  workflow=row(v2,20);
  await refresh.click();
  await f.getByText(/已重新读取更新的模板/).waitFor();
  assert.equal(await steps.inputValue(),'20','old overridden values must not silently carry to a new revision');
  assert.equal(runs.length,0);
  await run.click();
  await refresh.waitFor();
  assert.equal(await run.isDisabled(),true);
  assert.equal(await f.getByRole('button',{name:'按原提交键找回',exact:true}).count(),0,'a matched pre-write refusal is not a lost ACK');
  assert.equal(runs[0].expectedWorkflowUpdatedAt,v2);
  assert.equal(checks[1].expectedWorkflowUpdatedAt,v2);
  assert.equal(submissions.length,0);
  workflow=row(v3,30);
  await refresh.click();
  await refresh.waitFor({state:'hidden'});
  await steps.waitFor();
  assert.equal(await steps.inputValue(),'30');
  assert.equal(runs.length,1);
  await run.click();
  await f.getByText('已提交任务：on-new-revision',{exact:true}).waitFor();
  assert.equal(submissions.length,1);
  assert.equal(checks.at(-1).expectedWorkflowUpdatedAt,v3);
  assert.equal(submissions[0].expectedWorkflowUpdatedAt,v3);
  assert.deepEqual(errors,[]);
});

test('Studio will not submit a known native revision if the preflight omits its echo',opts,async t=>{
  let validationCount=0, runCount=0;
  const {f,errors}=await fixture(t,async(name,args)=>{
    if(name==='comfyui_ui_state')return state(row(v1));
    if(args.action==='validate'){
      validationCount++;
      assert.equal(args.expectedWorkflowUpdatedAt,v1);
      return reply({validation:{valid:true,liveValidated:true}});
    }
    runCount++;return reply({job:{id:'unexpected'}});
  });
  await f.getByRole('button',{name:'验证工作流',exact:true}).click();
  await f.getByText('服务未确认当前显示的工作流版本。',{exact:true}).waitFor();
  assert.equal(await f.getByText(/当前草稿已通过连接设备的验证/).count(),0);
  await f.getByRole('button',{name:'一键运行',exact:true}).click();
  await f.getByText(/未提交。请核实服务与模板后再试/).waitFor();
  assert.equal(validationCount,2);
  assert.equal(runCount,0);
  assert.deepEqual(errors,[]);
});

test('Studio preserves the original key lookup if a submitted run loses its answer and the template is edited afterward',opts,async t=>{
  let workflow=row(v1);
  const runKeys=[],lookups=[];
  const original={id:'original-job',status:'running',workflowName:'Original admitted plan',outputs:[],progress:{label:'in flight'},createdAt:v1};
  const {f,page,errors}=await fixture(t,async(name,args)=>{
    if(name==='comfyui_ui_state')return state(workflow);
    if(name==='comfyui_get_job')return reply({job:original});
    if(name==='comfyui_find_submission'){
      lookups.push(args.idempotencyKey);
      return lookups.length===1 ? reply({found:false}) : reply({found:true,job:original});
    }
    if(args.action==='validate')return accepted(workflow.updatedAt);
    if(args.action==='run'){runKeys.push(args.idempotencyKey);return reply({error:'lost original ACK'},true);}
    throw Error('Unexpected '+name);
  });
  await f.getByRole('button',{name:'一键运行',exact:true}).click();
  const lookup=f.getByRole('button',{name:'按原提交键找回',exact:true});
  await lookup.waitFor();
  await lookup.click();
  await f.getByRole('button',{name:'我已核实未提交，允许使用原键重试',exact:true}).click();
  await lookup.waitFor({state:'hidden'});
  workflow=row(v2,20);
  await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
    jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[{type:'text',text:'{}'}]},
  },'*'));
  await f.getByText(/已重新读取更新的模板/).waitFor();
  assert.equal(await f.getByRole('button',{name:'一键运行',exact:true}).isDisabled(),true);
  await lookup.click();
  await f.getByText('已找回原提交记录；没有重新生成。',{exact:true}).waitFor();
  assert.equal(runKeys.length,1);
  assert.deepEqual(lookups,[runKeys[0],runKeys[0]]);
  assert.deepEqual(errors,[]);
});

test('A guarded archive can still validate and run without pretending its timestamp was pinned',opts,async t=>{
  const workflow=row(v1,10,{guarded:true}), actions=[];
  const {f,errors}=await fixture(t,async(name,args)=>{
    if(name==='comfyui_ui_state')return state(workflow);
    if(name==='comfyui_get_workflow')return reply(workflow);
    actions.push(args);
    if(args.action==='validate')return reply({validation:{valid:true,liveValidated:true}});
    return reply({job:{id:'legacy-job'}});
  });
  await f.getByRole('button',{name:'验证工作流',exact:true}).click();
  await f.getByText(/本次未锁定模板版本/).waitFor();
  await f.getByRole('button',{name:'一键运行',exact:true}).click();
  await f.getByText('已提交任务：legacy-job',{exact:true}).waitFor();
  assert.deepEqual(actions.map(a=>a.action),['validate','validate','run']);
  assert.ok(actions.every(a=>!('expectedWorkflowUpdatedAt' in a) && !('includePlan' in a)));
  assert.deepEqual(errors,[]);
});
