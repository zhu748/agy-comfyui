import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root=fileURLToPath(new URL('..',import.meta.url));
const graph=JSON.parse(await readFile(join(root,'examples/01-local-smoke.api.json'),'utf8'));
graph['2'].inputs.filename_prefix='PRIVATE_GRAPH_VALUE_FRESH19';
const unwrap=r=>r.structuredContent??JSON.parse(r.content[0].text);
const changed=(r,code='WORKFLOW_CATALOG_CHANGED')=>{
  assert.equal(r.isError,true,r.content[0]?.text);
  const v=unwrap(r);
  assert.equal(v.code,code);
  assert.equal(v.workflows,undefined);
  assert.equal(v.workflowRevision,undefined);
};

async function fixture(t){
  const home=await mkdtemp(join(tmpdir(),'agy-saved-workflow-pages-')), native=join(home,'native');
  const clients=[];
  t.after(async()=>{
    for(const c of clients.toReversed())await c.close();
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:100});
  });
  async function start(entry=process.env.AGY_FRESH19_MCP_ENTRY??join(root,'dist/mcp-server.mjs')){
    const c=new Client({name:'fresh19 saved workflow paging',version:'1'});clients.push(c);
    const transport=new StdioClientTransport({command:process.execPath,stderr:'pipe',cwd:root,
      args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],env:{...process.env,HOME:home,USERPROFILE:home,
        AGY_COMFYUI_DATA_DIR:native,AGY_COMFY_HOME:join(home,'legacy'),AGY_COMFYUI_NATIVE_HOST:'1',
        AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}});
    transport.stderr?.resume();
    await c.connect(transport);
    const raw=(name,args={},owner='fresh19-primary-studio')=>c.callTool({name:'comfyui_'+name,arguments:args,
      _meta:{'antigravity.google/root_conversation_id':owner}},undefined,{timeout:6000});
    const ok=async(...args)=>{
      const r=await raw(...args);
      assert.equal(!!r.isError,false,r.content[0]?.text);
      return unwrap(r);
    };
    const add=(name)=>ok('import_workflow',{name,workflowJson:graph,autoValidate:false});
    return {c,raw,ok,add};
  }
  return {native,start};
}

test('saved workflow catalog pins native/legacy ordering and qualification across pages without returning a graph',{timeout:22000},async t=>{
  const f=await fixture(t), primary=await f.start(), other=await f.start();
  const {sessionKey}=await primary.ok('open_session');
  const old=(await primary.ok('import_workflow',{sessionKey,name:'old-only name',graph})).workflow;
  const native=(await other.add(old.id)).workflow;
  await primary.ok('restore_legacy',{sessionKey,confirm:true});
  const tool=(await primary.c.listTools()).tools.find(x=>x.name==='comfyui_list_workflows');
  assert.ok(tool.inputSchema.properties.expectedWorkflowRevision);
  assert.equal(tool.inputSchema.properties.sessionKey,undefined);
  const first=await primary.ok('list_workflows',{limit:1});
  assert.equal(first.total,2);
  assert.equal(first.nextOffset,1);
  assert.match(first.workflowRevision,/^[a-f0-9]{64}$/);
  assert.equal(first.workflows[0].id,'native:'+native.id);
  const args={offset:first.nextOffset,limit:2,expectedWorkflowRevision:first.workflowRevision};
  const second=await primary.ok('list_workflows',args);
  assert.equal(second.workflowRevision,first.workflowRevision);
  assert.equal(second.workflows[0].id,'legacy:'+native.id);
  assert.ok(!JSON.stringify([first,second]).includes('PRIVATE_GRAPH_VALUE_FRESH19'));
  assert.ok(!JSON.stringify([first,second]).includes(sessionKey));
  assert.equal(second.workflowIndex,undefined);

  changed(await primary.raw('list_workflows',{...args,search:'old-only'}));
  changed(await primary.raw('list_workflows',args,'fresh19-unlinked-view'));
  await other.ok('import_workflow',{sessionKey,name:'Second guarded workflow',graph});
  changed(await primary.raw('list_workflows',args));
  const refreshed=await primary.ok('list_workflows',{limit:1});
  assert.equal(refreshed.total,3);

  await other.add('An unrelated native template');
  changed(await primary.raw('list_workflows',{...args,expectedWorkflowRevision:refreshed.workflowRevision}));
  const latest=await primary.ok('list_workflows',{limit:1});
  await primary.ok('ui_settings_action',{action:'unlink_legacy',confirm:true});
  changed(await primary.raw('list_workflows',{...args,expectedWorkflowRevision:latest.workflowRevision}));
  changed(await primary.raw('list_workflows',{...args,sessionKey}),'WORKFLOW_CATALOG_REVISION_UNAVAILABLE');
  assert.equal((await primary.ok('list_workflows',{sessionKey})).workflows[0].workflowIndex,undefined);
  const unlinked=await primary.ok('list_workflows',{limit:1});

  // An unreadable native index is not evidence that the cached page is current.
  const file=join(f.native,'store.json'), bytes=await readFile(file);
  await writeFile(file,'{');
  changed(await primary.raw('list_workflows',{offset:1,expectedWorkflowRevision:unlinked.workflowRevision}),'WORKFLOW_CATALOG_REVISION_UNAVAILABLE');
  await writeFile(file,bytes);
});

test('native writer racing a real stdio Desktop listing invalidates the saved-workflow snapshot',{timeout:22000},async t=>{
  const f=await fixture(t), primary=await f.start(), other=await f.start();
  const entered=Promise.withResolvers(), release=Promise.withResolvers(), requests=[];
  const device=createServer(async(req,res)=>{
    requests.push(`${req.method} ${req.url}`);
    if(req.url==='/api/v2/userdata?path=workflows'){
      entered.resolve();
      await release.promise;
      return res.end(JSON.stringify([{path:'exact.json',type:'file'}]));
    }
    if(req.url==='/system_stats')return res.end(JSON.stringify({system:{comfyui_version:'fixture'},devices:[]}));
    res.statusCode=404;res.end('{}');
  });
  await new Promise(resolve=>device.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{release.resolve();device.close(resolve);device.closeAllConnections();}));
  const url='http://127.0.0.1:'+device.address().port;
  await primary.ok('connect',{url,autoDetect:false});
  await other.add('Earlier native template');
  const prior=await primary.ok('list_workflows');
  const options={expectedWorkflowRevision:prior.workflowRevision,includeComfyUserData:true,expectedComfyUrl:url};
  const pending=primary.raw('list_workflows',options);
  await entered.promise;
  await other.add('Concurrent native template');
  release.resolve();
  changed(await pending);
  const fresh=await primary.ok('list_workflows',{includeComfyUserData:true,expectedComfyUrl:url});
  assert.notEqual(fresh.workflowRevision,prior.workflowRevision);
  assert.deepEqual(fresh.comfyUserDataWorkflows,['exact.json']);
  assert.notEqual(fresh.workflowRevision,fresh.comfyUserDataRevision);
  assert.ok(requests.every(r=>r.startsWith('GET ')));
});

test('existing coordinator without index evidence keeps unpinned legacy listings but refuses continuation',
  {timeout:18000,skip:!process.env.AGY_FRESH19_OLD_COORDINATOR},async t=>{
  const f=await fixture(t);
  const old=await f.start(process.env.AGY_FRESH19_OLD_COORDINATOR);
  const {sessionKey}=await old.ok('open_session');
  await old.ok('import_workflow',{sessionKey,name:'Old coordinator entry',graph});
  const current=await f.start();
  const before=await current.ok('list_workflows');
  await current.ok('restore_legacy',{sessionKey,confirm:true});
  const view=await current.ok('list_workflows');
  assert.equal(view.workflows.length,1);
  assert.equal(view.workflowRevision,undefined);
  assert.equal(view.workflowRevisionUnavailable,true);
  changed(await current.raw('list_workflows',{offset:1,expectedWorkflowRevision:before.workflowRevision}),
    'WORKFLOW_CATALOG_REVISION_UNAVAILABLE');
});
