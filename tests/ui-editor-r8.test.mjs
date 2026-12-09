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
const opts={timeout:35000,skip:executable?false:'No Chromium (set AGY_CHROMIUM)'};
const updatedAt='2026-06-01T12:00:00.000Z';
const workflow={id:'large',name:'Bounded photo',description:'',category:'image',tags:[],sourceFormat:'api',nodeCount:100,
  lazyDetails:true,editorPaging:true,parameterCount:18,params:[],loadArea:[],skillFiles:[],updatedAt};
const p=(key,labelZh,kind,valueType,currentValue,extras={})=>({
  key,label:labelZh,labelZh,nodeId:'1',nodeType:'Fixture',inputName:key,kind,valueType,currentValue,editable:true,...extras,
});
const seed=p('seed','精确种子','seed','integer','18446744073709551614');
const model=p('model','模型文件','model','string','saved-model',{choiceCount:25});
const long=p('long','长提示词','positive_prompt','string',undefined,{omittedValues:['currentValue']});
const steps=p('steps','采样步数','steps','integer',10,{min:1,max:64});
const fillers=Array.from({length:13},(_,i)=>p('misc_'+i,'未修改项 '+i,'string','string','default-'+i));
const state=overrides=>({ws:{connected:true},settings:{language:'zh-CN'},jobs:[],assets:[],logs:[],workflows:[workflow],...overrides});
const reply=body=>({content:[{type:'text',text:JSON.stringify(body)}],structuredContent:body});
const exact=data=>({ok:true,id:workflow.id,updatedAt,...data});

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
  const errors=[],calls=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('initialScene',()=>reply({}));
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('proxyTool',(_id,{name,arguments:args})=>{calls.push([name,args]);return handler(name,args);});
  await page.goto('http://127.0.0.1:'+server.address().port);
  return {f:page.frameLocator('iframe'),calls,errors};
}

test('large native Studio uses bounded pages, preserves cross-page edits and exact Seed, and never silently broadens selected outputs',opts,async t=>{
  const reads=[],checks=[],runs=[];
  const {f,calls,errors}=await fixture(t,async(name,args)=>{
    if(name==='comfyui_ui_state')return reply(state());
    if(name!=='comfyui_ui_workflow_action')throw Error('Unexpected broad route '+name);
    if(args.action==='read_editor'){
      assert.equal(args.expectedWorkflowUpdatedAt,updatedAt);
      const q=args.editorView;reads.push(q);
      if(q.kind==='parameters'){
        assert.equal(q.limit,16);
        const items=q.search?[steps]:q.offset===0?[seed,model,long,...fillers]:[steps,p('unvisited','其他项','string','string','unchanged')];
        return reply(exact({parameterPage:{total:q.search?1:18,offset:q.offset,limit:q.limit,
          ...(!q.search&&q.offset===0?{nextOffset:16}:{}),items}}));
      }
      if(q.kind==='value'){
        assert.equal(q.key,'long');
        return reply(exact({value:{key:'long',currentValue:'Exact long value from explicit read'},parameter:long}));
      }
      if(q.kind==='choices'){
        assert.equal(q.limit,24);assert.equal(q.key,'model');
        if(q.offset)assert.equal(q.revision,'options-v1');
        return reply(exact({choicePage:{key:'model',total:25,offset:q.offset,limit:q.limit,
          revision:'options-v1',source:q.live?'live':'saved',omittedCount:0,
          items:q.offset?['device-model-25']:['early-selection'],...(q.offset?{}:{nextOffset:24})}}));
      }
      if(q.kind==='outputs'){
        assert.equal(q.limit,32);
        if(q.offset)assert.equal(q.revision,'outs-v1');
        return reply(exact({outputPage:{total:33,offset:q.offset,limit:q.limit,revision:'outs-v1',
          catalogState:'available',items:q.offset?[{id:'out-b',title:'第二页输出'}]:[{id:'out-a',title:'第一页输出'}],
          ...(q.offset?{}:{nextOffset:32})}}));
      }
    }
    if(args.action==='validate'){checks.push(args);return reply({validation:{valid:true,liveValidated:true,executionPlan:{workflowUpdatedAt:updatedAt}}});}
    if(args.action==='run'){runs.push(args);return reply({job:{id:'bounded-job'}});}
    throw Error('Unexpected op '+name+' '+args.action);
  });
  await f.getByRole('button',{name:/工作流管理/}).click();
  const exactSeed=f.getByLabel('精确种子',{exact:true});
  await exactSeed.waitFor();
  assert.deepEqual(reads,[{kind:'parameters',limit:16,offset:0}]);
  assert.equal(await exactSeed.inputValue(),'18446744073709551614');
  await exactSeed.fill('18446744073709551615');
  assert.equal(await f.getByLabel('长提示词',{exact:true}).count(),0,'omitted data is not an editable blank');
  await f.getByRole('button',{name:'读取完整保存值',exact:true}).click();
  assert.equal(await f.getByLabel('长提示词',{exact:true}).inputValue(),'Exact long value from explicit read');
  await f.getByRole('button',{name:'浏览候选',exact:true}).click();
  await f.getByText('模板保存的候选，可能与当前设备不同。',{exact:true}).waitFor();
  await f.getByRole('button',{name:'读取当前设备候选',exact:true}).click();
  await f.getByText('当前设备候选',{exact:true}).waitFor();
  await f.getByRole('button',{name:'下一页候选',exact:true}).click();
  await f.getByRole('button',{name:'device-model-25',exact:true}).click();
  assert.equal(await f.getByLabel('模型文件',{exact:true}).inputValue(),'device-model-25');
  await f.getByRole('button',{name:'下一页参数',exact:true}).click();
  await f.getByLabel('采样步数',{exact:true}).fill('22');
  await f.getByRole('button',{name:'上一页参数',exact:true}).click();
  assert.equal(await exactSeed.inputValue(),'18446744073709551615');
  const search=f.getByLabel('查找工作流参数',{exact:true});
  await search.fill('steps');
  assert.equal(await f.getByLabel('采样步数',{exact:true}).inputValue(),'22');
  await f.getByRole('button',{name:'选择输出节点',exact:true}).click();
  const first=f.getByLabel('第一页输出 · out-a',{exact:true});
  await first.check();
  await first.click();
  const run=f.getByRole('button',{name:'一键运行',exact:true});
  await f.getByRole('button',{name:'确认改为全部输出',exact:true}).waitFor();
  assert.equal(await run.isDisabled(),true);
  await f.getByRole('button',{name:'返回，不执行',exact:true}).click();
  await f.getByRole('button',{name:'下一页输出',exact:true}).click();
  await f.getByLabel('第二页输出 · out-b',{exact:true}).check();
  await f.getByText('out-a, out-b',{exact:true}).waitFor();
  assert.deepEqual(runs,[]);
  const modified={seed:'18446744073709551615',model:'device-model-25',steps:22};
  await run.click();
  await f.getByText('已提交任务：bounded-job',{exact:true}).waitFor();
  for(const request of [checks.at(-1),runs[0]]){
    assert.deepEqual(request.params,modified);
    assert.deepEqual(request.outputNodes,['out-a','out-b']);
    assert.equal(request.expectedWorkflowUpdatedAt,updatedAt);
  }
  assert.equal(calls.filter(([name])=>name==='comfyui_get_workflow').length,0);
  assert.deepEqual(errors,[]);
});

test('paged asset reuse confirms unresolved archived fields; exact recognized keys need not be on the visible page',opts,async t=>{
  const archive={id:'asset',jobId:'old-job',filename:'original.png',workflowId:'large',workflowName:'Bounded photo',
    kind:'image',paramsSummary:{steps:31,removed_field:'old unsupported value'}};
  const reads=[],runs=[];
  const {f,errors}=await fixture(t,async(name,args)=>{
    if(name==='comfyui_ui_state')return reply(state({assets:[archive]}));
    if(name==='comfyui_ui_job_media')return reply({});
    assert.equal(name,'comfyui_ui_workflow_action');
    if(args.action==='read_editor'){
      const q=args.editorView;reads.push(q);
      return reply(exact({parameterPage:{offset:0,limit:16,total:1,items:q.exactKeys?[steps]:[seed]}}));
    }
    if(args.action==='validate')return reply({validation:{valid:true,executionPlan:{workflowUpdatedAt:updatedAt}}});
    if(args.action==='run'){runs.push(args);return reply({job:{id:'after-archive-review'}});}
    throw Error('Unexpected operation '+args.action);
  });
  await f.getByRole('button',{name:/生成资产/}).click();
  await f.getByRole('button',{name:'复用参数',exact:true}).click();
  const proceed=f.getByRole('button',{name:'不套用未匹配项，继续编辑',exact:true});
  await proceed.waitFor();
  const run=f.getByRole('button',{name:'一键运行',exact:true});
  assert.equal(await run.isDisabled(),true);
  assert.deepEqual(reads.find(query=>query.exactKeys)?.exactKeys,['steps','removed_field']);
  assert.equal(await f.getByLabel('采样步数',{exact:true}).count(),0);
  await proceed.click();
  await run.click();
  await f.getByText('已提交任务：after-archive-review',{exact:true}).waitFor();
  assert.deepEqual(runs[0].params,{steps:31});
  assert.deepEqual(errors,[]);
});

test('paged Save writes only edited fields to the displayed revision and reloads bounded details without running',opts,async t=>{
  const nextVersion='2026-06-01T12:01:00.000Z';
  let revision=updatedAt, savedSteps=10;
  const saves=[],reads=[],runs=[];
  const {f,calls,errors}=await fixture(t,async(name,args)=>{
    if(name==='comfyui_ui_state')return reply(state({workflows:[{...workflow,updatedAt:revision}]}));
    assert.equal(name,'comfyui_ui_workflow_action');
    if(args.action==='read_editor'){
      reads.push(args);
      return reply({ok:true,id:workflow.id,updatedAt:revision,parameterPage:{total:2,offset:0,limit:16,
        items:[{...steps,currentValue:savedSteps},seed]}});
    }
    if(args.action==='update_params'){
      saves.push(args);
      assert.deepEqual(args,{action:'update_params',workflowId:'large',expectedWorkflowUpdatedAt:updatedAt,params:{steps:24}});
      savedSteps=24;revision=nextVersion;
      return reply({ok:true,workflow:{id:workflow.id,updatedAt:revision}});
    }
    if(args.action==='run')runs.push(args);
    throw Error('Unexpected operation '+args.action);
  });
  await f.getByRole('button',{name:/工作流管理/}).click();
  const input=f.getByLabel('采样步数',{exact:true});
  await input.fill('24');
  await f.getByRole('button',{name:'保存参数',exact:true}).click();
  await f.getByText(/已重新读取更新的模板/).waitFor();
  await input.waitFor();
  assert.equal(await input.inputValue(),'24');
  assert.equal(saves.length,1);
  assert.ok(reads.some(read=>read.expectedWorkflowUpdatedAt===nextVersion && read.editorView.kind==='parameters'));
  assert.equal(calls.filter(([name])=>name==='comfyui_get_workflow').length,0);
  assert.deepEqual(runs,[]);
  assert.deepEqual(errors,[]);
});
