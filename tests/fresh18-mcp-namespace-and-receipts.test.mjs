import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock} from './scoped/engine/mock.mjs';
import {guardedUiAction} from '../src/merged/guarded-ui.ts';
import {callScoped} from '../src/mcp/scoped-calls.ts';
import {intersectWorkflowIds} from '../src/merged/workflow-identity.ts';

const root=fileURLToPath(new URL('..',import.meta.url));
const graph=JSON.parse(await readFile(join(root,'examples/01-local-smoke.api.json'),'utf8'));
const objectInfo={
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};
const unwrap=r=>r.structuredContent??JSON.parse(r.content[0].text);

test('linked archive outage fences ambiguous inputs and idempotency, not unrelated native calls or saved receipts',{timeout:22000},async t=>{
  const home=await mkdtemp(join(tmpdir(),'agy-fresh18-workflow-identity-'));
  const device=await mock({objectInfo});
  const clients=[];
  const legacy=join(home,'legacy');
  t.after(async()=>{
    await Promise.allSettled(clients.map(c=>c.close()));
    await device.stop();
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});
  });
  async function start(){
    const client=new Client({name:'fresh18-real-mcp-stdio',version:'1'});clients.push(client);
    const entry=process.env.AGY_FRESH18_MCP_ENTRY??join(root,'dist/mcp-server.mjs');
    await client.connect(new StdioClientTransport({command:process.execPath,cwd:root,stderr:'pipe',
      args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],env:{...process.env,HOME:home,USERPROFILE:home,
        AGY_COMFY_HOME:legacy,AGY_COMFYUI_DATA_DIR:join(home,'native'),AGY_COMFYUI_NATIVE_HOST:'1',
        AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}}));
    const raw=(name,args={},owner='workflow-identity-owner')=>client.callTool({name:'comfyui_'+name,arguments:args,
      _meta:{'antigravity.google/root_conversation_id':owner}},undefined,{timeout:6000});
    const ok=async(...args)=>{
      const reply=await raw(...args);
      assert.equal(!!reply.isError,false,args[0]+': '+reply.content[0]?.text);
      return unwrap(reply);
    };
    return {client,raw,ok};
  }

  const initial=await start();
  const {sessionKey}=await initial.ok('open_session');
  const oldA=(await initial.ok('import_workflow',{sessionKey,name:'Historic A',graph})).workflow.id;
  const oldB=(await initial.ok('import_workflow',{sessionKey,name:'Historic B',graph})).workflow.id;
  const oldC=(await initial.ok('import_workflow',{sessionKey,name:'Legacy only',graph})).workflow.id;
  await initial.client.close();

  const {raw,ok}=await start();
  await ok('connect',{url:device.base,autoDetect:false});
  const nativeA=structuredClone(graph);
  nativeA['1'].inputs.width=64;
  await ok('import_workflow',{name:oldA,workflowJson:nativeA,autoValidate:false});
  await ok('restore_legacy',{sessionKey,confirm:true});
  const state=join(legacy,'studios',sessionKey,'state.json');
  const bytes=await readFile(state);
  await writeFile(state,'{'); // Known workspace is temporarily unreadable, not proven empty.

  const [deviceInfo,queue,qualified,ambiguous]=await Promise.all([
    ok('system_info',{expectedComfyUrl:device.base}),ok('get_queue',{expectedComfyUrl:device.base}),
    ok('get_workflow',{workflowId:'native:'+oldA,includePromptGraph:true}),raw('get_workflow',{workflowId:oldA}),
  ]);
  assert.equal(deviceInfo.url,device.base);
  assert.equal(queue.url,device.base);
  assert.equal(qualified.id,'native:'+oldA);
  assert.equal(qualified.apiPrompt['1'].inputs.width,64);
  assert.equal(ambiguous.isError,true);
  assert.equal(unwrap(ambiguous).code,'WORKFLOW_IDENTITY_UNAVAILABLE');

  const receipt=await ok('import_workflow',{name:oldB,workflowJson:graph,autoValidate:false});
  assert.equal(receipt.imported,true);
  assert.equal(receipt.workflow.id,'native:'+oldB,'an optional collision lookup cannot replace a saved receipt');
  const exact=await ok('get_workflow',{workflowId:oldB},'different-owner');
  assert.equal(exact.id,oldB,'qualification is view-specific and not written into the store');
  assert.equal((await raw('list_workflows')).isError,true,'a combined catalog must not pretend archive entries are absent');
  const blocked=await raw('run_workflow',{workflowId:'native:'+oldA,mode:'async',idempotencyKey:'must-check-both'});
  assert.equal(blocked.isError,true);
  assert.equal(device.wirePrompts.length,0);

  await writeFile(state,bytes);
  const merged=await ok('list_workflows');
  assert.deepEqual(merged.workflows.map(w=>w.id).sort(),['legacy:'+oldA,'legacy:'+oldB,'native:'+oldA,'native:'+oldB,oldC].sort());
  assert.equal((await ok('get_workflow',{workflowId:oldC})).id,oldC,'a legacy-only ID still works bare');
  const explicitOld=await ok('get_workflow',{workflowId:'legacy:'+oldA,includePromptGraph:true});
  assert.equal(explicitOld.id,'legacy:'+oldA);
  assert.equal(explicitOld.apiPrompt['1'].inputs.width,128);
  const intent={workflowId:'native:'+oldA,expectedWorkflowUpdatedAt:qualified.updatedAt,mode:'async',idempotencyKey:'must-check-both'};
  const recovered=await ok('run_workflow',intent);
  assert.equal(recovered.job.workflowId,'native:'+oldA);
  assert.equal(device.wirePrompts.length,1);

  // Two unrelated entries share the deleted object's title. A lookup with
  // name fallback now throws on this title; the exact namespace check must not.
  for(let i=0;i<2;i++){
    const duplicate=await ok('import_workflow',{name:oldA,workflowJson:graph,autoValidate:false});
    assert.notEqual(duplicate.workflow.id,oldA);
    assert.equal(duplicate.workflow.name,oldA);
  }
  const deletion=await ok('delete_workflow',{workflowId:intent.workflowId,expectedWorkflowUpdatedAt:qualified.updatedAt,confirm:true});
  assert.equal(deletion.deleted,true);
  assert.equal(deletion.workflowId,'native:'+oldA,'deletion receipt must not point to its surviving legacy twin');
  assert.equal((await raw('get_workflow',{workflowId:deletion.workflowId})).isError,true,'qualified deleted handle never resolves to legacy or a shared name');
  const tail=await ok('get_workflow',{workflowId:oldA,includePromptGraph:true});
  assert.equal(tail.id,oldA,'the surviving legacy template keeps its bare ID');
  assert.equal(tail.guarded,true);
  assert.equal(tail.apiPrompt['1'].inputs.width,128);

  const replayed=await ok('run_workflow',intent);
  assert.equal(replayed.replayed,true);
  assert.equal(replayed.job.id,recovered.job.id);
  assert.equal(replayed.job.workflowId,'native:'+oldA);
  const found=await ok('find_submission',{idempotencyKey:intent.idempotencyKey});
  assert.equal(found.job.id,recovered.job.id);
  assert.equal(found.job.workflowId,'native:'+oldA);
  const archived=await ok('get_job',{jobId:recovered.job.id});
  assert.equal(archived.job.workflowId,'native:'+oldA);
  assert.equal(device.wirePrompts.length,1);
});

test('both restored Studio and direct legacy archive attachments reject invalid complete representations',async()=>{
  const jobId='aaaa1111-0000-0000-0000-000000000000';
  const outputId='b'.repeat(24),sessionKey='c'.repeat(32);
  const extra={signal:new AbortController().signal,sendNotification:async()=>{}};
  let media={offset:0,total:2,filename:'out.png',mime:'image/png',data:'YWI='};
  const broker={call:async name=>{
    if(name==='get_outputs')return {outputs:[{kind:'image',id:outputId}]};
    assert.equal(name,'get_media');return {...media};
  }};
  const app=()=>guardedUiAction('ui_job_media',{jobId,assetId:'m_'+jobId+'_'+outputId},sessionKey,broker,extra);
  const direct=()=>callScoped(broker,'get_outputs',{jobId,includeImage:true,sessionKey},extra);
  assert.equal((await app()).structuredContent.dataUrl,'data:image/png;base64,YWI=');
  assert.deepEqual((await direct()).content[1],{type:'image',mimeType:'image/png',data:'YWI='});
  for(const broken of [{data:'YWJ='}, {data:'YWI=\n'}, {filename:'not-that-type.wav'}, {nextOffset:2}]){
    const before=media;
    media={...before,...broken};
    await assert.rejects(app,/媒体片段/);
    const response=await direct();
    assert.equal(response.structuredContent.inlineImageUnavailable,true);
    assert.equal(response.structuredContent.outputs[0].id,outputId);
    assert.equal(response.content.some(block=>block.type==='image'),false);
    media=before;
  }
  media={...media,total:512*1024,nextOffset:384*1024};
  assert.equal((await app()).structuredContent.tooLargeForInline,true);
  assert.equal((await direct()).structuredContent.inlineImageUnavailable,true);
});

test('legacy workflow collision scan never interprets incomplete or repeated pages as an exact absence',async()=>{
  const historic='wf_11111111-0000-0000-0000-000000000000';
  const other='wf_22222222-0000-0000-0000-000000000000';
  assert.deepEqual(await intersectWorkflowIds([historic],async offset=>({
    workflows:[{id:offset===0?other:historic}],total:2,
  })),new Set([historic]));
  for(const page of [
    {workflows:[],total:2},
    {workflows:[{id:other}],total:2},
    {workflows:[{id:historic}],total:3},
  ])await assert.rejects(intersectWorkflowIds([historic],async offset=>offset===0?
    {workflows:[{id:other}],total:2}:page),/Legacy workflow index/);
});
