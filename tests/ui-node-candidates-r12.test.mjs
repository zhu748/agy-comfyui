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
const revision='2026-06-01T12:00:00.000Z';
const workflow={id:'flow',name:'Native nodes',updatedAt:revision,sourceFormat:'api',nodeCount:4,category:'image',
  params:[{key:'steps',label:'Steps',labelZh:'采样步数',kind:'steps',valueType:'integer',currentValue:10}],tags:[],loadArea:[],skillFiles:[]};
const guarded={...workflow,id:'archive',name:'Legacy nodes',guarded:true};
const candidates={
  state:'available',source:'operator_local_manager_map',snapshotCapturedAt:revision,mappingPartial:true,
  rows:[
    {classType:'MissingNode',candidateStatus:'matched',candidates:[
      {kind:'registry_id',id:'safe-registry'},{kind:'repository_hint',owner:'some-owner',name:'node-pack'},
      {kind:'repository_hint',owner:'https://example.invalid',name:'ignored'},
    ]},
    {classType:'CoreNode',candidateStatus:'core_listed',candidates:[]},
    {classType:'OtherNode',candidateStatus:'not_in_snapshot',candidates:[]},
  ],
};
const reply=body=>({content:[{type:'text',text:JSON.stringify(body)}],structuredContent:body});
const invalid=extra=>({valid:false,liveValidated:true,issues:[{code:'MISSING_NODE',message:'Missing nodes remain'}],
  executionPlan:{workflowUpdatedAt:revision},...extra});

async function fixture(t,handler,workflows=[workflow],endpoint=()=>"http://127.0.0.1:8188"){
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
  await page.exposeFunction('proxyTool',(_id,{name,arguments:args})=>{
    calls.push([name,args]);
    if(name==='comfyui_ui_state')return reply({jobs:[],workflows,assets:[],logs:[],
      ws:{connected:true},settings:{language:'zh-CN',comfyUrl:endpoint()}});
    return handler(name,args);
  });
  await page.goto('http://127.0.0.1:'+server.address().port);
  const f=page.frameLocator('iframe');
  await f.getByRole('button',{name:/工作流管理/}).click();
  return {f,page,calls,errors};
}

test('Studio reads missing-node hints only by explicit action on the exact native draft and never presents them as install evidence',opts,async t=>{
  const validations=[];
  const {f,calls,errors}=await fixture(t,(name,args)=>{
    if(name==='comfyui_get_workflow')return reply(args.workflowId===guarded.id?guarded:{...workflow,outputNodes:[{id:'9',title:'选择的输出'}]});
    assert.equal(name,'comfyui_ui_workflow_action');
    assert.equal(args.action,'validate','candidate workflow checking cannot submit or install');
    validations.push(args);
    return reply({validation:invalid(args.includeNodeCandidates?{nodeCandidates:candidates}:{})});
  },[workflow,guarded]);
  await f.getByRole('button',{name:'选择输出节点',exact:true}).click();
  await f.getByLabel('选择的输出 · 9',{exact:true}).check();
  const input=f.getByLabel('采样步数',{exact:true});
  await input.fill('21');
  const ordinary=f.getByRole('button',{name:'验证工作流',exact:true});
  const hints=f.getByRole('button',{name:'查看缺失节点线索',exact:true});
  const result=f.getByRole('region',{name:'缺失节点线索',exact:true});
  await ordinary.click();
  await f.getByText(/工作流验证失败.*Missing nodes remain/).first().waitFor();
  assert.equal(await result.count(),0);
  assert.equal(validations[0].includeNodeCandidates,undefined);
  await hints.click();
  await result.getByText(/不代表插件已安装、可信或兼容/).waitFor();
  assert.deepEqual(validations[1],{...validations[0],includeNodeCandidates:true});
  assert.equal(validations[1].expectedWorkflowUpdatedAt,revision);
  assert.deepEqual(validations[1].params,{steps:21});
  assert.deepEqual(validations[1].outputNodes,['9']);
  await result.getByText('safe-registry',{exact:true}).waitFor();
  await result.getByText('some-owner/node-pack',{exact:true}).waitFor();
  await result.getByText(/快照列为核心节点；当前设备未确认/).waitFor();
  await result.getByText(/在这份快照中未匹配，不代表不存在/).waitFor();
  await result.getByText(/查询范围有限或快照不完整/).waitFor();
  assert.equal(await result.getByRole('link').count(),0);
  assert.equal(await result.getByText(/example.invalid/).count(),0);
  await input.fill('22');
  await result.waitFor({state:'hidden'});
  await f.getByRole('button',{name:'一键运行',exact:true}).click();
  await t.waitFor(()=>assert.equal(validations.length,3));
  assert.equal(validations.at(-1).includeNodeCandidates,undefined);
  assert.ok(calls.every(([name,args])=>name!=='comfyui_ui_workflow_action'||args.action==='validate'));
  await f.getByText('Legacy nodes',{exact:true}).first().click();
  await hints.waitFor({state:'hidden'});
  assert.deepEqual(errors,[]);
});

test('candidate lookup withholds stale results and distinguishes unavailable map from an older service with no evidence',opts,async t=>{
  let replyLater,requests=0;
  const [firstDevice,otherDevice]=['http://127.0.0.1:8188','http://127.0.0.1:8189'];
  let currentDevice=firstDevice;
  const {f,page,errors}=await fixture(t,async(name,args)=>{
    assert.equal(name,'comfyui_ui_workflow_action');
    assert.equal(args.action,'validate');
    assert.equal(args.includeNodeCandidates,true);
    if(++requests===1)return await new Promise(resolve=>{replyLater=resolve;});
    if(requests===2)return reply({validation:invalid({nodeCandidates:{state:'not_configured',source:'operator_local_manager_map'}})});
    if(requests===3)return reply({validation:invalid({nodeCandidates:{state:'not_checked',reason:'live_catalog_required'}})});
    return reply({validation:invalid()});
  },[workflow],()=>currentDevice);
  const hints=f.getByRole('button',{name:'查看缺失节点线索',exact:true});
  const result=f.getByRole('region',{name:'缺失节点线索',exact:true});
  await hints.click();
  await t.waitFor(()=>assert.equal(typeof replyLater,'function'));
  for(const endpoint of [otherDevice,firstDevice]){
    currentDevice=endpoint;
    await page.evaluate(()=>document.querySelector('iframe').contentWindow.postMessage({
      jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[{type:'text',text:'{}'}]},
    },'*'));
    await f.getByText(endpoint,{exact:true}).first().waitFor();
  }
  replyLater(reply({validation:invalid({nodeCandidates:candidates})}));
  await hints.click();
  await result.getByText(/没有配置本机节点映射快照/).waitFor();
  assert.equal(await result.getByText('safe-registry',{exact:true}).count(),0);
  await hints.click();
  await result.getByText(/未取得当前设备的实时节点目录/).waitFor();
  await hints.click();
  await result.getByText(/服务未返回可用的节点候选证据/).waitFor();
  assert.deepEqual(errors,[]);
});
