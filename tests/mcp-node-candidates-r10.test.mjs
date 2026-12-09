import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock } from './scoped/engine/mock.mjs';

const root=process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('..',import.meta.url));
const catalog={
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output_node:true,output:[],python_module:'nodes'},
};
const known={
  1:{class_type:'EmptyImage',inputs:{width:64,height:64,batch_size:1,color:0}},
  2:{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'only-fixture'}},
};
const missing={...known,
  3:{class_type:'FixtureMissingNode',inputs:{}},
  4:{class_type:'FixtureCoreNode',inputs:{}},
  5:{class_type:'FixtureUnsafeHint',inputs:{}},
  6:{class_type:'FixtureNotListed',inputs:{}},
};
const capturedAt='2026-01-01T00:00:00.000Z';
const mapping={
  'https://github.com/example-owner/fixture-pack':[['FixtureMissingNode'],{title:'NEVER-RETURN-THIS-TITLE',script:'NEVER-RETURN-THIS-SCRIPT'}],
  'fixture-registry-id':[['FixtureMissingNode'],{description:'NEVER-RETURN-THIS-DESCRIPTION'}],
  'https://github.com/Comfy-Org/ComfyUI':[['FixtureCoreNode'],{}],
  'https://private.invalid/internal/fixture-pack':[['FixtureUnsafeHint'],{instructions:'NEVER-RETURN-THIS-INSTRUCTION'}],
};
const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);

async function setup(t){
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-r10-candidate-'));
  const privateDir=path.join(home,'private'),dir=path.join(privateDir,'operator','manager-node-maps');
  const device=await mock({objectInfo:catalog}),other=await mock({objectInfo:catalog});
  const client=new Client({name:'r10-node-candidate-reader',version:'1'});
  t.after(async()=>{await client.close();await device.stop();await other.stop();await rm(home,{recursive:true,force:true});});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'dist/mcp-server.mjs')],
    stderr:'pipe',env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:privateDir,AGY_COMFYUI_DATA_DIR:path.join(home,'native'),
      AGY_COMFYUI_NATIVE_HOST:'',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}}));
  const raw=(name,args)=>client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:10000});
  const call=async(name,args)=>{const r=await raw(name,args);assert.ok(!r.isError,r.content[0]?.text);return unpack(r);};
  await call('connect',{url:device.base,autoDetect:false});
  await mkdir(dir,{recursive:true});
  const filename=(base=device.base)=>path.join(dir,createHash('sha256').update(base,'utf8').digest('hex')+'.json');
  const setMap=(value,base=device.base)=>writeFile(filename(base),JSON.stringify(value));
  return {device,other,raw,call,filename,setMap};
}

test('an explicit native check reads only fixed local candidate hints for proven missing node classes', {timeout:16000},async t=>{
  const {device,raw,call,setMap}=await setup(t);
  const request={workflowJson:missing,includeNodeCandidates:true};
  assert.equal((await call('validate_workflow',request)).nodeCandidates.state,'not_configured');
  await setMap({version:1,endpoint:device.base,capturedAt,mapping});
  const ordinary=await call('validate_workflow',{workflowJson:missing});
  assert.equal(ordinary.nodeCandidates,undefined);
  const result=await call('validate_workflow',request);
  assert.equal(result.valid,false,'a hint does not make a missing or untrusted node executable');
  assert.equal(result.liveValidated,true);
  assert.deepEqual(new Set(result.missingNodes),new Set(['FixtureMissingNode','FixtureCoreNode','FixtureUnsafeHint','FixtureNotListed']));
  const d=result.nodeCandidates;
  assert.equal(d.state,'available');
  assert.equal(d.source,'operator_local_manager_map');
  assert.equal(d.snapshotCapturedAt,capturedAt);
  const rows=Object.fromEntries(d.rows.map(row=>[row.classType,row]));
  assert.equal(rows.FixtureMissingNode.candidateStatus,'matched');
  assert.deepEqual(rows.FixtureMissingNode.candidates,[
    {kind:'repository_hint',owner:'example-owner',name:'fixture-pack'},
    {kind:'registry_id',id:'fixture-registry-id'},
  ]);
  assert.equal(rows.FixtureCoreNode.candidateStatus,'core_listed');
  assert.equal(rows.FixtureUnsafeHint.candidateStatus,'no_usable_hint');
  assert.equal(rows.FixtureNotListed.candidateStatus,'not_in_snapshot');
  assert.ok(!JSON.stringify(d).includes('NEVER-RETURN'));
  assert.ok(!JSON.stringify(d).includes('http'));
  assert.ok(!JSON.stringify(d).includes('private.invalid'));
  assert.equal((await raw('run_workflow',{workflowJson:missing,mode:'async'})).isError,true);
  assert.equal(device.wirePrompts.length,0);
  assert.equal(device.uploads.length,0);
  assert.ok(device.requests.every(r=>!r.includes('/customnode/')&&!r.includes('/manager/')));
});

test('no endpoint, static, malformed, or untrusted path can invent a confirmed snapshot candidate', {timeout:16000},async t=>{
  const {device,other,raw,call,filename,setMap}=await setup(t);
  const request={workflowJson:missing,includeNodeCandidates:true};
  await setMap({version:1,endpoint:device.base,capturedAt,mapping});
  const before=device.requests.length;
  const offline=await call('validate_workflow',{...request,checkRemoteServer:false});
  assert.deepEqual(offline.nodeCandidates,{state:'not_checked',reason:'live_catalog_required'});
  assert.equal(device.requests.length,before);
  const nothing=await call('validate_workflow',{workflowJson:known,includeNodeCandidates:true});
  assert.deepEqual(nothing.nodeCandidates,{state:'not_needed',reason:'no_missing_nodes_in_checked_graph'});
  const badOption=await raw('ui_workflow_action',{action:'run',workflowId:'test-not-executed',includeNodeCandidates:true});
  assert.equal(badOption.isError,true);
  assert.equal(unpack(badOption).code,'WORKFLOW_OPTION_UNSUPPORTED');
  const noCallerPath=await raw('validate_workflow',{...request,nodeCandidateFile:filename()});
  assert.equal(noCallerPath.isError,true);

  await call('connect',{url:other.base,autoDetect:false});
  assert.equal((await call('validate_workflow',request)).nodeCandidates.state,'not_configured','first endpoint evidence cannot cross to second');
  await setMap({version:1,endpoint:device.base,mapping},other.base);
  assert.equal((await call('validate_workflow',request)).nodeCandidates.state,'unavailable','embedded endpoint must match filename and target');
  await writeFile(filename(other.base),Buffer.alloc(4*1024*1024+1,0x20));
  assert.equal((await call('validate_workflow',request)).nodeCandidates.state,'unavailable');
  await setMap({version:1,endpoint:other.base,mapping:{'fixture-registry-id':[['FixtureMissingNode'],{}],bad:null}},other.base);
  const partial=(await call('validate_workflow',request)).nodeCandidates;
  assert.equal(partial.state,'available');
  assert.equal(partial.mappingPartial,true);
  assert.equal(partial.rows.find(r=>r.classType==='FixtureNotListed').candidateStatus,'unknown_snapshot_partial');
  assert.ok([...device.requests,...other.requests].every(r=>!r.includes('/customnode/')&&!r.includes('/manager/')));
  assert.equal(device.wirePrompts.length+other.wirePrompts.length,0);
});

test('guarded legacy workspaces refuse the native snapshot option rather than implying a scan', {timeout:15000},async t=>{
  const {device,raw,call}=await setup(t);
  const {sessionKey}=await call('open_session',{});
  await call('connect',{sessionKey,url:device.base});
  const {workflow}=await call('import_workflow',{sessionKey,name:'legacy candidate guard',graph:known});
  const args={workflowId:workflow.id,includeNodeCandidates:true};
  let answer=await raw('validate_workflow',{...args,sessionKey});
  assert.equal(answer.isError,true);
  assert.equal(unpack(answer).code,'WORKFLOW_OPTION_UNSUPPORTED');
  await call('restore_legacy',{sessionKey,confirm:true});
  answer=await raw('validate_workflow',args);
  assert.equal(answer.isError,true);
  assert.equal(unpack(answer).code,'WORKFLOW_OPTION_UNSUPPORTED');
  answer=await raw('ui_workflow_action',{action:'validate',...args});
  assert.equal(answer.isError,true);
  assert.equal(unpack(answer).code,'WORKFLOW_OPTION_UNSUPPORTED');
  assert.equal(device.wirePrompts.length,0);
});
