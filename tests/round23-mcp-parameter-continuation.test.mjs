import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const repo=fileURLToPath(new URL('..',import.meta.url));
const entry=process.env.AGY_R23_MCP_ENTRY ?? path.join(process.env.AGY_BUNDLE_DIR ?? repo,'dist/mcp-server.mjs');
const graph={
  '1':{class_type:'EmptyImage',inputs:{width:64,height:64,batch_size:1,color:0}},
  '2':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'first'}},
};

async function fixture(t){
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-r23-params-'));
  const clients=[];
  t.after(async()=>{await Promise.allSettled(clients.map(c=>c.close()));await rm(home,{recursive:true,force:true});});
  return async()=>{
    const client=new Client({name:'r23-parameter-pages',version:'1'});
    clients.push(client);
    await client.connect(new StdioClientTransport({command:process.execPath,cwd:repo,
      args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],stderr:'pipe',
      env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'legacy'),
        AGY_COMFYUI_DATA_DIR:path.join(home,'native'),AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_NATIVE_HOST:''}}));
    const raw=(name,args)=>client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:8000});
    const read=r=>r.structuredContent??JSON.parse(r.content[0].text);
    const call=async(name,args)=>{const r=await raw(name,args);assert.equal(Boolean(r.isError),false,r.content[0]?.text);return read(r);};
    const refuse=async(args,code)=>{
      const r=await raw('get_workflow',args);assert.equal(r.isError,true,r.content[0]?.text);
      const d=read(r);assert.equal(d.code,code);assert.equal(d.parameterPage,undefined);return d;
    };
    return {client,call,refuse};
  };
}

async function backend(t){
  const state={choices:['first','second','third'],catalogCalls:0,promptPosts:0,unrelated:'unrelated-a',offline:false};
  const server=createServer(async(req,res)=>{
    if(req.url==='/prompt'&&req.method==='POST')state.promptPosts++;
    let value={},status=200;
    if(req.url==='/system_stats')value={system:{os:'fixture'},devices:[]};
    if(req.url==='/queue')value={queue_running:[],queue_pending:[]};
    if(req.url==='/object_info'){
      state.catalogCalls++;
      if(state.hold){const hold=state.hold;hold.reached.resolve();await hold.release.promise;}
      if(state.offline)status=503;
      else value={
        EmptyImage:{python_module:'nodes',input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE']},
        SaveImage:{python_module:'nodes',input:{required:{images:['IMAGE'],filename_prefix:[state.choices]}},output:[],output_node:true},
        UnusedType:{input:{required:{unused:[[state.unrelated]]}}},
      };
    }
    if(!res.destroyed){res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{state.hold?.release.resolve();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  return {url:'http://127.0.0.1:'+server.address().port,state};
}

const query={search:'filename_prefix',includeChoices:true,choiceLimit:1};
const firstChoice=page=>page.parameterPage.items[0].choicePage;

test('stdio workflow choice pages pin template, query and original device; equal counts with changed values are not the same stream', {timeout:20000},async t=>{
  const open=await fixture(t), c=await open(), a=await backend(t), b=await backend(t);
  const tools=(await c.client.listTools()).tools;
  const schema=tools.find(x=>x.name==='comfyui_get_workflow').inputSchema.properties;
  assert.equal(schema.expectedComfyUrl.type,'string');
  assert.equal(schema.parameterView.properties.expectedRevision.type,'string');
  await c.call('connect',{url:a.url,autoDetect:false});
  const {workflow}=await c.call('import_workflow',{workflowJson:graph,name:'Pinned parameter fixture',autoValidate:false});
  const pin={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt,expectedComfyUrl:a.url};
  const first=await c.call('get_workflow',{...pin,parameterView:query});
  assert.equal(first.comfyUrl,a.url);
  assert.equal(first.updatedAt,workflow.updatedAt);
  assert.equal(first.catalogState,'available');
  assert.match(first.parameterPage.revision,/^[a-f0-9]{64}$/);
  assert.deepEqual(firstChoice(first).items,['first']);
  const parameterView={...query,search:' FILENAME_PREFIX ',choiceOffset:firstChoice(first).nextOffset,expectedRevision:first.parameterPage.revision};
  a.state.unrelated='unrelated-b';
  const second=await c.call('get_workflow',{...pin,parameterView});
  assert.equal(second.parameterPage.revision,first.parameterPage.revision);
  assert.deepEqual(firstChoice(second).items,['second']);
  await c.refuse({...pin,parameterView:{...parameterView,exactKeys:['not-present']}},'WORKFLOW_PARAMETER_PAGE_CHANGED');
  a.state.choices.splice(2,1,'third-changed-beyond-the-current-page');
  await c.refuse({...pin,parameterView},'WORKFLOW_PARAMETER_PAGE_CHANGED');
  a.state.choices.splice(2,1,'third');
  a.state.offline=true;
  await c.refuse({...pin,parameterView},'WORKFLOW_PARAMETER_PAGE_CHANGED');
  a.state.offline=false;
  const calls=a.state.catalogCalls;
  const staticPage=await c.call('get_workflow',{workflowId:workflow.id,liveChoices:false,parameterView:query});
  assert.equal(staticPage.comfyUrl,undefined);
  assert.equal(staticPage.catalogState,'not_requested');
  await c.refuse({...pin,liveChoices:false,parameterView},'WORKFLOW_PARAMETER_PAGE_CHANGED');
  await c.refuse({...pin,workflowId:workflow.name,parameterView:query},'WORKFLOW_REVISION_REQUIRES_SAVED_ID');
  assert.equal(a.state.catalogCalls,calls);
  await c.call('connect',{url:b.url,autoDetect:false});
  const before=b.state.catalogCalls;
  await c.refuse({...pin,parameterView},'COMFY_ENDPOINT_MISMATCH');
  assert.equal(b.state.catalogCalls,before);
  await c.refuse({...pin,expectedComfyUrl:b.url,parameterView},'WORKFLOW_PARAMETER_PAGE_CHANGED');
  await c.call('connect',{url:a.url,autoDetect:false});
  await c.refuse({...pin,parameterView},'WORKFLOW_PARAMETER_PAGE_CHANGED');
  assert.equal(a.state.promptPosts+b.state.promptPosts,0);
});

test('stdio parameter read does not publish stale choices after a concurrent saved edit or device switch', {timeout:20000},async t=>{
  const open=await fixture(t), c=await open(), writer=await open(), a=await backend(t), b=await backend(t);
  await c.call('connect',{url:a.url,autoDetect:false});
  const {workflow}=await c.call('import_workflow',{workflowJson:graph,name:'Parameter race fixture',autoValidate:false});
  const args={workflowId:workflow.id,parameterView:query,expectedWorkflowUpdatedAt:workflow.updatedAt,expectedComfyUrl:a.url};
  const hold=()=>a.state.hold={reached:Promise.withResolvers(),release:Promise.withResolvers()};
  const editGate=hold();
  const reading=c.refuse(args,'WORKFLOW_REVISION_MISMATCH');
  await editGate.reached.promise;
  const {workflow:edited}=await writer.call('update_workflow',{workflowId:workflow.id,params:{width:96}});
  editGate.release.resolve();
  assert.equal((await reading).currentWorkflowUpdatedAt,edited.updatedAt);
  const calls=a.state.catalogCalls;
  await c.refuse(args,'WORKFLOW_REVISION_MISMATCH');
  assert.equal(a.state.catalogCalls,calls,'stale saved revision is refused before reading the device');
  const deviceGate=hold();
  const switching=c.refuse({...args,expectedWorkflowUpdatedAt:edited.updatedAt},'COMFY_READBACK_CHANGED');
  await deviceGate.reached.promise;
  await c.call('connect',{url:b.url,autoDetect:false});
  deviceGate.release.resolve();
  await switching;
  assert.equal(a.state.promptPosts+b.state.promptPosts,0);
});
