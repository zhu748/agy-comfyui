import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = process.env.AGY_TEST_PLUGIN_ROOT || process.env.AGY_BUNDLE_DIR ||
  fileURLToPath(new URL('../', import.meta.url));
let executable;
for (const path of [process.env.AGY_CHROMIUM,chromium.executablePath(),'/usr/bin/chromium'].filter(Boolean)) {
  try{
    await access(path);
    if(process.platform==='win32' || spawnSync(path,['--version'],{timeout:4000}).status===0){executable=path;break;}
  }catch{}
}
const opts={timeout:30000,skip:executable?false:'No Chromium (set AGY_CHROMIUM)'};
const reply=body=>({content:[{type:'text',text:JSON.stringify(body)}],structuredContent:body});
const receiptError=body=>({...reply(body),isError:true});
const job=(id,status)=>({id,status,workflowName:'Operator target',outputs:[],progress:{label:'In progress'},createdAt:'2026-06-01T00:00:00.000Z'});

async function fixture(t,file,handler,initialScene=()=>reply({})){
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
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('initialScene',initialScene);
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('proxyTool',(_id,{name,arguments:args})=>handler(name,args));
  await page.goto('http://127.0.0.1:'+server.address().port);
  return {f:page.frameLocator('iframe'),errors};
}
const state=overrides=>({ws:{connected:true},settings:{language:'zh-CN'},jobs:[],assets:[],logs:[],workflows:[],...overrides});

test('Studio previews and preflights the same batch options, never rounds an exact direct Seed, and refuses the rejected batch',opts,async t=>{
  const validations=[],runs=[],maxSeed='18446744073709551615';
  const planRevision='a'.repeat(64);
  const seed=(key,nodeId,label)=>({key,nodeId,label,labelZh:label,kind:'seed',inputName:'seed',valueType:'integer',currentValue:42});
  const workflow={id:'flow',name:'Batch plan',description:'',category:'image',tags:[],sourceFormat:'api',nodeCount:4,
    updatedAt:'2026-06-01T01:02:03.000Z',loadArea:[],skillFiles:[],params:[seed('seed_a','4','Seed A'),seed('seed_b','5','Seed B')]};
  const {f,errors}=await fixture(t,'studio.html',async(name,args)=>{
    if(name==='comfyui_ui_state')return reply(state({workflows:[workflow]}));
    if(name==='comfyui_get_workflow')return reply({...workflow,outputNodes:[{id:'9',title:'选择的输出'}]});
    if(name==='comfyui_ui_workflow_action' && args.action==='validate'){
      validations.push(args);
      if(args.seedStrategy==='increment')return reply({validation:{valid:false,liveValidated:true,
        issues:[{message:'批次递增超出节点 Seed 上限。'}],executionPlan:{workflowUpdatedAt:workflow.updatedAt,batch:{count:3,seedStatus:'invalid',items:[
          {index:2,valid:false,staticValid:false,liveValidated:false,issueCodes:['INVALID_BATCH_SEED']},
        ]}}}});
      if(validations.length===3)return reply({validation:{valid:true,liveValidated:true}});
      return reply({validation:{valid:true,liveValidated:true,executionPlan:{workflowUpdatedAt:workflow.updatedAt,planRevision,batch:{count:3,seedStatus:'bounded',
        items:[0,1,2].map(index=>({index,valid:true,staticValid:true,liveValidated:true,nodeCountAfterSelection:3})),
      }}}});
    }
    if(name==='comfyui_ui_workflow_action' && args.action==='run'){
      runs.push(args);
      return reply({batch:{id:'batch-r6'}});
    }
    throw Error('Unexpected operation '+name);
  });
  await f.getByRole('button',{name:/工作流管理/}).click();
  await f.getByRole('button',{name:'选择输出节点'}).click();
  await f.getByLabel('选择的输出 · 9').check();
  await f.locator('summary').filter({hasText:'高级节点标量直改'}).click();
  await f.getByPlaceholder('例如 3.cfg 或 5.denoise').fill('4.seed');
  await f.getByPlaceholder('标量值 (数字/文本/true/false)').fill(maxSeed);
  await f.getByRole('button',{name:'添加',exact:true}).click();
  await f.getByLabel('批次数量').selectOption('3');
  await f.getByLabel('批量 Seed').selectOption('increment');
  await f.getByLabel('Seed 输入').selectOption('seed_a');
  await f.getByLabel('先暂停提交').check();
  const validate=f.getByRole('button',{name:'验证工作流',exact:true});
  const run=f.getByRole('button',{name:'一键运行',exact:true});
  await validate.click();
  await f.getByText('批次预演 · 3 项',{exact:true}).waitFor();
  await f.getByText(/种子策略或范围无效/).waitFor();
  await f.getByText(/INVALID_BATCH_SEED/).waitFor();
  assert.deepEqual(validations[0],{action:'validate',workflowId:'flow',params:{'4.seed':maxSeed},
    batchCount:3,seedStrategy:'increment',seedKey:'seed_a',outputNodes:['9'],includePlan:true,
    managedBatch:true,startPaused:true,expectedWorkflowUpdatedAt:workflow.updatedAt});
  await run.click();
  await f.getByText(/批次未通过验证/).waitFor();
  assert.deepEqual(validations[1],validations[0]);
  assert.equal(runs.length,0);
  await f.getByLabel('批量 Seed').selectOption('fixed');
  assert.equal(await f.getByText('批次预演 · 3 项',{exact:true}).count(),0,'strategy edits retire stale evidence');
  await validate.click();
  await f.getByText(/不能确认整个批次/).waitFor();
  await validate.click();
  await f.getByText('当前批次各项已通过连接设备的检查。').waitFor();
  await f.getByText(/预演不会提交任务/).waitFor();
  assert.equal(await f.locator('.batch-preview-items li').filter({hasText:'已由设备检查'}).count(),3);
  assert.equal(runs.length,0);
  await run.click();
  await f.getByText('已创建本地批次。',{exact:true}).waitFor();
  const {action,includePlan,...shared}=validations.at(-1);
  const {action:runAction,expectedPlanRevision,idempotencyKey,...runShared}=runs[0];
  assert.deepEqual(runShared,shared);
  assert.equal(expectedPlanRevision,planRevision);
  assert.equal(runShared.seedKey,undefined,'fixed strategy never sends a hidden target selection');
  assert.equal(runShared.startPaused,true);
  assert.equal(runShared.managedBatch,true);
  assert.equal(runs.length,1);
  assert.deepEqual(errors,[]);
});

test('Studio Clear reports a refused preflight and failed readback without claiming the queue was cleared',opts,async t=>{
  const operations=[];
  const endpoint='http://127.0.0.1:8188';
  const {f,errors}=await fixture(t,'studio.html',async(name,args)=>{
    if(name==='comfyui_ui_state')return reply(state({activeComfyUrl:endpoint}));
    if(name==='comfyui_ui_job_action'){
      operations.push(args);
      if(operations.length===1)return receiptError({receipt:{requestStatus:'not_sent',verificationStatus:'not_checked'}});
      return reply({receipt:{requestStatus:'acknowledged',verificationStatus:'failed'}});
    }
    throw Error('Unexpected operation '+name);
  });
  const clear=f.getByRole('button',{name:'清空排队',exact:true});
  const confirm=f.getByRole('button',{name:'确认清空全部排队任务',exact:true});
  await clear.click();assert.equal(operations.length,0);
  await confirm.click();
  await f.getByText(/未向 ComfyUI 发送控制请求/).waitFor();
  await clear.click();await confirm.click();
  await f.getByText(/回读失败，不能确认操作结果/).waitFor();
  assert.equal(await f.getByText(/已清空|回读确认本次选中的任务/).count(),0);
  assert.deepEqual(operations,Array.from({length:2},()=>({action:'clear_pending_queue',confirm:true,expectedComfyUrl:endpoint})));
  assert.deepEqual(errors,[]);
});

test('inline Cancel keeps watching the exact job and distinguishes missing ACK from an independently completed job',opts,async t=>{
  let cancels=0, completed=false;
  const original=job('original','running');
  const {f,errors}=await fixture(t,'inline-card.html',async(name,args)=>{
    assert.equal(args.jobId,'original');
    if(name==='comfyui_watch_job')return reply({job:completed?job('original','completed'):original});
    assert.equal(name,'comfyui_ui_job_action');assert.equal(args.action,'cancel');
    if(++cancels===1)return receiptError({job:job('original','canceled'),receipt:{
      requestStatus:'unconfirmed',verificationStatus:'not_checked',jobId:'original',
    }});
    completed=true;
    return reply({job:job('original','completed'),receipt:{
      requestStatus:'acknowledged',verificationStatus:'confirmed',jobId:'original',
    }});
  },()=>reply({job:original}));
  const cancel=f.getByRole('button',{name:'取消任务',exact:true});
  await cancel.click();
  await f.getByText(/请求可能已到达/).waitFor();
  assert.equal(await f.getByText('已取消',{exact:true}).count(),0);
  await cancel.click();
  await f.getByText(/原任务已完成，不能视为本次取消成功/).waitFor();
  assert.equal(cancels,2);
  assert.deepEqual(errors,[]);
});
