import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = process.env.AGY_TEST_PLUGIN_ROOT || process.env.AGY_BUNDLE_DIR ||
  fileURLToPath(new URL('../', import.meta.url));
let executable;
for (const path of [process.env.AGY_CHROMIUM, chromium.executablePath(), '/usr/bin/chromium'].filter(Boolean)) {
  try {
    await access(path);
    if (process.platform==='win32' || spawnSync(path,['--version'],{timeout:4000}).status===0) {
      executable=path;
      break;
    }
  } catch {}
}

test('Studio refuses a missing focus target and validates the exact visible draft without overstating live evidence', {
  timeout: 25000, skip: executable ? false : 'No Chromium (set AGY_CHROMIUM)',
}, async t=>{
  const html=await readFile(join(root,'dist/ui/studio.html'),'utf8');
  const bridge=await readFile(new URL('./ui/pipeline-host.mjs',import.meta.url));
  const server=createServer((req,res)=>{
    res.setHeader('content-type',req.url==='/bridge'?'text/javascript':'text/html;charset=utf-8');
    res.end(req.url==='/bridge'?bridge:req.url==='/studio'?html:
      '<!doctype html><meta charset="utf-8"><iframe style="width:100%;height:98vh" sandbox="allow-scripts"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const browser=await chromium.launch({headless:true,executablePath:executable});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1024,height:900}});
  page.setDefaultTimeout(4000);
  const errors=[],checks=[];
  page.on('pageerror',err=>errors.push(err.message));
  const workflow={
    id:'kept',name:'Photography fixture',category:'image',description:'',sourceFormat:'api',nodeCount:3,updatedAt:'2026-05-31T16:00:00.000Z',
    tags:[],skillFiles:[],loadArea:[],params:[{
      key:'steps',label:'Steps',labelZh:'步数',kind:'steps',valueType:'integer',min:1,max:30,currentValue:10,
    }],
  };
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('initialScene',()=>({content:[{type:'text',text:'{}'}],
    structuredContent:{initialTab:'workflows',focusWorkflowId:'missing-on-purpose'}}));
  await page.exposeFunction('proxyTool',async(_id,{name,arguments:args})=>{
    const success=data=>({content:[{type:'text',text:JSON.stringify(data)}]});
    if(name==='comfyui_ui_state')return success({
      ws:{connected:true},settings:{language:'zh-CN'},jobs:[],assets:[],logs:[],workflows:[workflow],
    });
    if(name==='comfyui_get_workflow' && args.includeOutputNodes)return success({...workflow,outputNodes:[{id:'3',title:'输出节点'}]});
    if(name==='comfyui_get_workflow' && args.liveChoices)return success({...workflow,liveCatalogAvailable:false});
    if(name==='comfyui_ui_workflow_action' && args.action==='validate'){
      checks.push(args);
      if(checks.length===1)return success({validation:{valid:true,liveValidated:false,
        executionPlan:{workflowUpdatedAt:workflow.updatedAt},issues:[{message:'using cached definitions'}]}});
      if(checks.length===2)return {isError:true,content:[{type:'text',text:'validation transport interrupted'}]};
    }
    throw Error('Unexpected operation '+name);
  });
  await page.goto('http://127.0.0.1:'+server.address().port);
  const f=page.frameLocator('iframe');
  try{
    await f.getByText('当前列表中没有所选工作流，请明确选择一个可用工作流。').waitFor();
  }catch(error){
    t.diagnostic(JSON.stringify({errors,dom:(await f.locator('body').innerText().catch(()=>'' )).slice(0,1500)}));
    throw error;
  }
  assert.equal(await f.getByRole('button',{name:'一键运行'}).count(),0,'first workflow is not a fallback target');
  await f.getByText('Photography fixture',{exact:true}).click();
  await f.getByRole('button',{name:'选择输出节点'}).click();
  await f.getByLabel('输出节点 · 3').check();
  const steps=f.getByLabel('步数',{exact:true});
  await steps.fill('12');
  await f.locator('summary').filter({hasText:'高级节点标量直改'}).click();
  await f.getByPlaceholder('例如 3.cfg 或 5.denoise').fill('1.cfg');
  await f.getByPlaceholder('标量值 (数字/文本/true/false)').fill('1.5');
  await f.getByRole('button',{name:'添加',exact:true}).click();
  const validate=f.getByRole('button',{name:'验证工作流',exact:true});
  await validate.click();
  const staticFeedback=f.getByText(/未确认连接设备验证.*using cached definitions/);
  await staticFeedback.waitFor();
  assert.deepEqual(checks[0],{action:'validate',workflowId:'kept',params:{steps:12,'1.cfg':1.5},outputNodes:['3'],
    expectedWorkflowUpdatedAt:workflow.updatedAt,includePlan:true});
  await steps.fill('13');
  await staticFeedback.waitFor({state:'hidden'});
  await validate.click();
  await f.getByText('validation transport interrupted',{exact:true}).waitFor();
  assert.equal(checks[1].params.steps,13);
  await f.getByRole('button',{name:'刷新实时选项'}).click();
  await f.getByText('未能核实当前 ComfyUI 的实时选项，保留现有选项。',{exact:true}).waitFor();
  assert.deepEqual(errors,[],'host rejections must not leave unhandled promises');
});
