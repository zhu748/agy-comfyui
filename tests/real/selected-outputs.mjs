// Opt-in acceptance against an installed, trusted ComfyUI checkout; does not use a running device.
// node tests/real/selected-outputs.mjs /path/to/ComfyUI /path/to/its/python
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { nestedInvertCanvas, assertNestedGraph } from './nested-invert-fixture.mjs';
import { mixedSelectorsCpu } from './fresh18-mixed-selectors.mjs';
import { selectorEffectsCpu } from './fresh19-selector-effects.mjs';
import { multiOutputCpu } from './fresh17-multi-output.mjs';
import { assertScopedCanvasWidths } from './fresh17-virtual-scope.mjs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

assert.equal(process.argv.length, 4, 'Usage: node tests/real/selected-outputs.mjs COMFY_DIR PYTHON');
const [deviceDir, python] = process.argv.slice(2).map(p => path.resolve(p));
const root = fileURLToPath(new URL('../../', import.meta.url));
const bundleDir = path.resolve(process.env.AGY_BUNDLE_DIR || root);
const bundle = path.join(bundleDir, 'dist/mcp-server.mjs');
const { prepare, check } = await import(pathToFileURL(path.join(bundleDir,'scripts/windows/host-proof.mjs')).href);
const home = await mkdtemp(path.join(os.tmpdir(), 'agy-real-cpu-'));
let proc, closed;
const client = new Client({ name:'selected-outputs-acceptance', version:'1' });
async function stopDevice() {
  if (!proc || !closed) return;
  if (proc.exitCode === null && proc.signalCode === null) proc.kill();
  const hard = setTimeout(() => proc.kill('SIGKILL'), 2000);
  try { await closed; } finally { clearTimeout(hard); }
}
try {
  const listener = net.createServer(); listener.listen(0, '127.0.0.1'); await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close(e => e ? reject(e) : resolve()));
  const url = 'http://127.0.0.1:' + port;
  const env = {...process.env, HOME:home, USERPROFILE:home, XDG_CONFIG_HOME:home, XDG_CACHE_HOME:home};
  proc = spawn(python, [path.join(deviceDir,'main.py'),'--cpu','--listen','127.0.0.1','--port',String(port),
    '--base-directory',home,'--disable-all-custom-nodes','--disable-auto-launch'], {
    cwd:deviceDir, env, stdio:['ignore','pipe','pipe'],
  });
  let log = '', ready = false;
  const receive = chunk => {
    log = (log + chunk).slice(-16384);
    // Require our own child's successful bind, never use a different service on the same port.
    if(log.includes('To see the GUI go to: ' + url)) ready = true;
  };
  proc.stdout.on('data',receive); proc.stderr.on('data',receive);
  closed = new Promise(resolve => {
    proc.once('error', error => { log += '\n' + error.message; resolve(); });
    proc.once('close', resolve);
  });
  const until = Date.now()+120000;
  while(!ready && Date.now()<until && proc.pid && proc.exitCode===null && proc.signalCode===null) await delay(100);
  assert.ok(ready, 'Isolated CPU backend did not start:\n' + log);
  const read = async route => {
    const response=await fetch(url+route,{signal:AbortSignal.timeout(10000)});
    assert.equal(response.status,200,route);
    return response;
  };
  assert.deepEqual(await (await read('/history')).json(), {});
  await client.connect(new StdioClientTransport({command:process.execPath,args:[bundle],stderr:'pipe',env:{
    ...env,AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NATIVE_HOST:'',
    AGY_COMFY_HOME:path.join(home,'legacy'), AGY_COMFYUI_DATA_DIR:path.join(home,'native'),
  }}));
  const call=async (name,args={})=>{
    const r=await client.callTool({name:'comfyui_'+name,arguments:args}); assert.ok(!r.isError,name+': '+r.content[0]?.text);
    return r.structuredContent ?? JSON.parse(r.content[0].text);
  };
  const endpoint=url+'/api';
  assert.equal((await call('connect',{url:endpoint,autoDetect:false})).connected,true);
  // R24: real input names and output-slot order, not class-name guesses.
  {
    const exact = async type => (await (await read('/api/object_info/'+type)).json())[type];
    for (const type of ['PrimitiveString', 'PrimitiveStringMultiline']) {
      const def=await exact(type);
      assert.equal(def.input.required.value[0], 'STRING');
      assert.equal(def.output[0], 'STRING');
    }
    assert.equal((await exact('CLIPTextEncode')).input.required.text[0], 'STRING');
    assert.equal((await exact('ConditioningSetProperties')).input.required.cond_NEW[0], 'CONDITIONING');
    const pair=await exact('PairConditioningSetPropertiesAndCombine');
    for (const key of ['positive', 'positive_NEW', 'negative', 'negative_NEW'])
      assert.equal(pair.input.required[key][0], 'CONDITIONING');
    assert.deepEqual(pair.output_name, ['positive','negative']);
    assert.deepEqual((await exact('ConditioningStableAudio')).output_name, ['positive','negative']);
    assert.deepEqual((await exact('WanPhantomSubjectToVideo')).output_name.slice(0,3), ['positive','negative_text','negative_img_text']);
    const n=(class_type,inputs)=>({class_type,inputs});
    const graph={
      1:n('CLIPTextEncode',{text:'orphan'}),
      2:n('PrimitiveString',{value:'active'}),
      3:n('CLIPTextEncode',{text:['2',0]}),
      4:n('ConditioningSetProperties',{cond_NEW:['3',0], strength:1,set_cond_area:'default'}),
      5:n('BasicGuider',{conditioning:['4',0]}),
    };
    const saved=(await call('import_workflow',{name:'Actual object_info prompt proof',workflowJson:graph,autoValidate:false})).workflow;
    const res=await call('get_workflow',{workflowId:saved.id, parameterView:{search:'prompt'}, liveChoices:true});
    const control=res.parameterPage.items.find(x=>x.key==='positive_prompt');
    assert.equal(control.nodeId, '2');
    assert.equal(control.inputName, 'value');
    assert.deepEqual(await (await read('/api/history')).json(), {});
    console.log('PASS official ComfyUI /api/object_info core primitive and conditioning socket contracts, MCP prompt readback, zero submissions.');
    // Identify a known output using this device's declarations, then check the
    // installed MCP's semantic edit plan. No checkpoint or sampler is run.
    for (const [cls,isOutput] of [['CLIPTextEncode',false],['KSampler',false],['VAEDecode',false],['SaveImage',true]])
      assert.equal((await exact(cls)).output_node,isOutput,cls);
    const branched = {
      1:n('CLIPTextEncode',{text:'unused'}), 2:n('KSampler',{positive:['1',0]}),
      3:n('CLIPTextEncode',{text:'feeds output'}), 4:n('KSampler',{positive:['3',0]}),
      5:n('VAEDecode',{samples:['4',0]}), 6:n('SaveImage',{images:['5',0],filename_prefix:'proof'}),
    };
    const imported=(await call('import_workflow',{name:'Declared output ancestry',workflowJson:branched,autoValidate:false})).workflow;
    const page=(await call('get_workflow',{workflowId:imported.id,parameterView:{search:'prompt'},liveChoices:true})).parameterPage;
    assert.equal(page.items.find(p=>p.key==='positive_prompt').nodeId,'3');
    const plan=await call('validate_workflow',{workflowId:imported.id,checkRemoteServer:false,includePlan:true,params:{positive_prompt:'edited'}});
    assert.deepEqual(plan.executionPlan.parameterEffects.changedNodeIds,['3']);
    assert.deepEqual(await (await read('/api/history')).json(),{});
    console.log('PASS device-declared output ancestry: MCP prompt alias and edit plan select only the sampler feeding SaveImage; no model loaded or job submitted.');
    // Both positive text inputs now feed independently declared stock outputs.
    // A shorthand must not silently change one of the two captions.
    const twoBranches={...branched,7:n('VAEDecode',{samples:['2',0]}),
      8:n('SaveImage',{images:['7',0],filename_prefix:'other'})};
    const both=(await call('import_workflow',{name:'Two active captions',workflowJson:twoBranches,autoValidate:false})).workflow;
    const parameters={workflowId:both.id,includePlan:true,checkRemoteServer:false};
    const ambiguous=await call('validate_workflow',{...parameters,params:{positive_prompt:'replacement'}});
    assert.equal(ambiguous.valid,false);
    assert.ok(ambiguous.issues.some(issue=>issue.code==='INVALID_OVERRIDE'));
    for (const id of ['1','3']){
      const explicit=await call('validate_workflow',{...parameters,params:{[id+'.text']:'replacement'}});
      assert.deepEqual(explicit.executionPlan.parameterEffects.changedNodeIds,[id]);
    }
    assert.deepEqual(await (await read('/api/history')).json(),{});
    console.log('PASS two active stock output branches: semantic override rejected, each exact node edit affects only that encoder; planning only.');
    // R29: a syntactically reachable conditioning input is not necessarily
    // evidence that changing its text will steer the selected output.
    const zero=await exact('ConditioningZeroOut');
    assert.equal(zero.input.required.conditioning[0],'CONDITIONING');
    assert.deepEqual(zero.output,['CONDITIONING']);
    const muted=(await call('import_workflow',{name:'Zeroed stock conditioning',autoValidate:false,
      workflowJson:{
        1:n('CLIPTextEncode',{text:'spare'}), 2:n('ConditioningZeroOut',{conditioning:['1',0]}),
        3:n('KSampler',{positive:['2',0]}), 4:n('VAEDecode',{samples:['3',0]}),
        5:n('SaveImage',{images:['4',0],filename_prefix:'unsubmitted'}),
      }})).workflow;
    const mutePlan={workflowId:muted.id,checkRemoteServer:false,includePlan:true};
    const mutedAlias=await call('validate_workflow',{...mutePlan,params:{positive_prompt:'replace'}});
    assert.equal(mutedAlias.valid,false);
    assert.ok(mutedAlias.issues.some(x=>x.code==='INVALID_OVERRIDE'));
    const direct=await call('validate_workflow',{...mutePlan,params:{'1.text':'intentional edit'}});
    assert.deepEqual(direct.executionPlan.parameterEffects.changedNodeIds,['1']);
    assert.deepEqual(await (await read('/api/history')).json(),{});
    console.log('PASS stock ConditioningZeroOut declaration: no friendly alias on the muted-only route; exact edit changes only node 1, without loading a model or sending a prompt.');
    // R28: the only real SaveImage has no dependency on this spare text node.
    // The model must neither promise to change the image nor delete a newer template.
    const spare=(await call('import_workflow',{name:'Detached stock caption',autoValidate:false,workflowJson:{
      1:n('CLIPTextEncode',{text:'spare'}),
      2:n('EmptyImage',{width:64,height:64,batch_size:1,color:1}),
      3:n('SaveImage',{images:['2',0],filename_prefix:'unsubmitted'}),
    }})).workflow;
    const args={workflowId:spare.id,checkRemoteServer:false,includePlan:true};
    const ignored=await call('validate_workflow',{...args,params:{positive_prompt:'not active'}});
    assert.equal(ignored.valid,false);
    assert.ok(ignored.issues.some(x=>x.code==='INVALID_OVERRIDE'));
    const edited=await call('validate_workflow',{...args,params:{'1.text':'exact edit'}});
    assert.deepEqual(edited.executionPlan.parameterEffects.changedNodeIds,['1']);
    const changed=(await call('update_workflow',{workflowId:spare.id,expectedWorkflowUpdatedAt:spare.updatedAt,
      description:'keep this edit until reviewed'})).workflow;
    assert.notEqual(changed.updatedAt,spare.updatedAt);
    const stale=await client.callTool({name:'comfyui_delete_workflow',arguments:{
      workflowId:spare.id,expectedWorkflowUpdatedAt:spare.updatedAt,confirm:true,
    }});
    assert.equal(stale.isError,true);
    assert.equal((stale.structuredContent??JSON.parse(stale.content[0].text)).code,'WORKFLOW_REVISION_MISMATCH');
    assert.equal((await call('get_workflow',{workflowId:spare.id})).description,'keep this edit until reviewed');
    const deletion=await call('delete_workflow',{workflowId:spare.id,expectedWorkflowUpdatedAt:changed.updatedAt,confirm:true});
    assert.equal(deletion.deletedWorkflowUpdatedAt,changed.updatedAt);
    assert.deepEqual(await (await read('/api/history')).json(),{});
    console.log('PASS real stock graph: no friendly override for detached caption, exact input plan retained; stale deletion refused, current revision deleted, zero device submissions.');
  }
  // R21: use the device's raw numeric tokens here; JSON numbers above
  // MAX_SAFE_INTEGER must never be compared after binary64 rounding.
  const noiseInfo=JSON.parse(await (await read('/api/object_info/RandomNoise')).text(),
    (k,v,ctx)=>typeof v==='number' && (k==='min'||k==='max') ? ctx.source : v);
  const bounds=noiseInfo.RandomNoise.input.required.noise_seed[1];
  assert.deepEqual([bounds.min,bounds.max], ['0','18446744073709551615']);
  const seeded=(await call('import_workflow',{name:'Seed range evidence',autoValidate:false,
    workflowJson:{1:{class_type:'RandomNoise',inputs:{noise_seed:'18446744073709551612'}}}})).workflow;
  const readSeeds=await call('get_workflow',{workflowId:seeded.id,liveChoices:true,
    parameterView:{kind:'seed',includeSeedRange:true}});
  assert.deepEqual(readSeeds.parameterPage.items.map(r=>r.seedRange),[{source:'live',min:bounds.min,max:bounds.max}]);
  assert.ok(!JSON.stringify(readSeeds).includes('18446744073709551612'));
  const textInfo=JSON.parse(await (await read('/api/object_info/TextGenerateV2')).text(),
    (k,v,ctx)=>typeof v==='number' && (k==='min'||k==='max') ? ctx.source : v);
  const sampling=textInfo.TextGenerateV2.input.required.sampling_mode;
  assert.equal(sampling[0],'COMFY_DYNAMICCOMBO_V3');
  const samplingSeed=sampling[1].options.find(o=>o.key==='on').inputs.required.seed;
  assert.equal(samplingSeed[0],'INT');
  assert.deepEqual([samplingSeed[1].min,samplingSeed[1].max],['0','18446744073709551615']);
  const textSeeded=(await call('import_workflow',{name:'Text seed range evidence',autoValidate:false,
    workflowJson:'{"7":{"class_type":"TextGenerateV2","inputs":{"sampling_mode":"on","sampling_mode.seed":18446744073709551612}}}'})).workflow;
  const textSeedPage=await call('get_workflow',{workflowId:textSeeded.id,liveChoices:true,
    parameterView:{kind:'seed',includeSeedRange:true}});
  assert.equal(textSeedPage.parameterPage.items[0].inputName,'sampling_mode.seed');
  assert.deepEqual(textSeedPage.parameterPage.items[0].seedRange,{source:'live',min:'0',max:'18446744073709551615'});
  assert.ok(!JSON.stringify(textSeedPage).includes('18446744073709551612'));
  console.log('PASS official TextGenerateV2 active DynamicCombo Seed UINT64 readback; no model load or inference.');
  for(const tool of ['get_queue','system_info']){
    const summary=await call(tool,{expectedComfyUrl:endpoint});
    assert.equal(summary.url,endpoint);
    assert.deepEqual(tool==='get_queue'?[summary.runningCount,summary.pendingCount]:
      [summary.queue.runningCount,summary.queue.pendingCount],[0,0]);
    const denied=await client.callTool({name:'comfyui_'+tool,arguments:{expectedComfyUrl:url}});
    assert.equal(denied.isError,true);
    assert.equal((denied.structuredContent??JSON.parse(denied.content[0].text)).code,'COMFY_ENDPOINT_MISMATCH');
  }
  assert.deepEqual(await (await read('/api/history')).json(),{});
  console.log('PASS real /api/RandomNoise UINT64 seed bounds exactly match raw object_info; both queue/system tools reject the wrong mount and return the selected empty device queue. No prompt submitted.');
  const expectedFolders=(await (await read('/api/models')).json()).sort();
  assert.ok(expectedFolders.includes('checkpoints') && expectedFolders.length>2);
  const catalog=await call('list_models',{expectedComfyUrl:endpoint,limit:2});
  assert.equal(catalog.source,'live-comfyui'); assert.equal(catalog.comfyUrl,endpoint);
  assert.equal(catalog.nextOffset,2); assert.match(catalog.revision,/^[0-9a-f]{64}$/);
  const continuation=await call('list_models',{expectedComfyUrl:endpoint,expectedRevision:catalog.revision,
    offset:catalog.nextOffset,limit:300});
  assert.deepEqual([...catalog.folders,...continuation.folders],expectedFolders);
  const {models}=await call('list_models',{type:'checkpoints',expectedComfyUrl:endpoint});
  assert.deepEqual(models,(await (await read('/api/models/checkpoints')).json()).sort());
  const wrong=await client.callTool({name:'comfyui_list_models',arguments:{type:'checkpoints',expectedRevision:catalog.revision}});
  assert.equal(wrong.isError,true); assert.equal((wrong.structuredContent??JSON.parse(wrong.content[0].text)).code,'MODEL_CATALOG_CHANGED');
  console.log('PASS live ComfyUI model catalog: '+expectedFolders.length+' folders match /api/models; a folder token cannot pin checkpoint names.');
  const info=await (await read('/api/object_info')).json();
  const category='audio', keys=Object.keys(info).filter(k=>info[k].category?.toLowerCase().startsWith(category)).sort();
  assert.ok(keys.length>3);
  const firstNodes=await call('list_nodes',{category,limit:3,expectedComfyUrl:endpoint});
  assert.equal(firstNodes.totalInstalled,Object.keys(info).length); assert.equal(firstNodes.matched,keys.length);
  assert.deepEqual(firstNodes.nodes.map(n=>n.classType),keys.slice(0,3)); assert.equal(firstNodes.nextOffset,3);
  const nextNodes=await call('list_nodes',{category,limit:3,offset:firstNodes.nextOffset,
    expectedRevision:firstNodes.revision,expectedComfyUrl:endpoint});
  assert.deepEqual(nextNodes.nodes.map(n=>n.classType),keys.slice(3,6));
  const otherCategory=await client.callTool({name:'comfyui_list_nodes',arguments:{category:'image',expectedRevision:firstNodes.revision}});
  assert.equal(otherCategory.isError,true); assert.equal((otherCategory.structuredContent??JSON.parse(otherCategory.content[0].text)).code,'NODE_CATALOG_CHANGED');
  console.log('PASS real /api/object_info: '+firstNodes.totalInstalled+' classes, '+keys.length+' in audio category; exact first two pages and cross-filter refusal.');
  const graph={
    '1':{class_type:'EmptyImage',inputs:{width:80,height:72,batch_size:1,color:12345}},
    '2':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'selected/image'}},
    '3':{class_type:'EmptyAudio',inputs:{duration:1,sample_rate:16000,channels:1}},
    '4':{class_type:'SaveAudioAdvanced',inputs:{audio:['3',0],filename_prefix:'selected/audio',format:'flac'}},
    '5':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'excluded/image'}},
  };
  // Ask the public tools what this official device actually declares. The two
  // branches have the same leaf name, but deliberately different quality lists.
  const type='SaveAudioAdvanced', def=(await (await read('/api/object_info/'+type)).json())[type];
  const quality=branch=>def.input.required.format[1].options.find(o=>o.key===branch).inputs.required.quality;
  const declared=branch=>{
    const entry=quality(branch);
    return Array.isArray(entry[0]) ? entry[0] : entry[1].options;
  };
  const pathFor=branch=>['format',branch,'quality'];
  const choices=(branch,opts={})=>call('list_nodes',{nodeType:type,choicePage:{path:pathFor(branch),...opts}});
  const {choicePage:first}=await choices('mp3',{limit:1});
  assert.deepEqual(first.items,declared('mp3').slice(0,1));
  assert.match(first.revision,/^[0-9a-f]{64}$/);
  const {choicePage:rest}=await choices('mp3',{offset:first.nextOffset,expectedRevision:first.revision});
  assert.deepEqual([...first.items,...rest.items],declared('mp3'));
  const crossed=await client.callTool({name:'comfyui_list_nodes',arguments:{nodeType:type,
    choicePage:{path:pathFor('opus'),expectedRevision:first.revision}}});
  assert.equal(crossed.isError,true); assert.equal((crossed.structuredContent??JSON.parse(crossed.content[0].text)).code,'NODE_CHOICES_CHANGED');
  assert.notDeepEqual(declared('mp3'),declared('opus'));
  const alt=structuredClone(graph);
  Object.assign(alt['4'].inputs,{format:'opus','format.quality':'128k'});
  const alternate=(await call('import_workflow',{name:'Read-only Opus quality discovery',workflowJson:alt})).workflow;
  const {parameterPage}=await call('get_workflow',{workflowId:alternate.id,parameterView:{search:'format.quality',includeChoices:true,choiceLimit:8}});
  const row=parameterPage.items.find(p=>p.nodeId==='4' && p.inputName==='format.quality');
  assert.equal(row?.choiceSource,'live'); assert.deepEqual(row.choicePage.items,declared('opus'));
  // The workbench parameter list has its own token, not the node catalogue token.
  const savedView={workflowId:alternate.id,expectedWorkflowUpdatedAt:alternate.updatedAt,expectedComfyUrl:endpoint};
  const filter={includeChoices:true,exactKeys:[row.key],choiceLimit:1};
  const firstChoice=await call('get_workflow',{...savedView,parameterView:filter});
  assert.equal(firstChoice.comfyUrl,endpoint);
  const pageToken=firstChoice.parameterPage.revision, page1=firstChoice.parameterPage.items[0].choicePage;
  assert.ok(pageToken); assert.deepEqual(page1.items,declared('opus').slice(0,1)); assert.equal(page1.nextOffset,1);
  const nextChoice=await call('get_workflow',{...savedView,parameterView:{...filter,expectedRevision:pageToken,choiceOffset:page1.nextOffset,choiceLimit:8}});
  assert.equal(nextChoice.parameterPage.revision,pageToken);
  assert.deepEqual([...page1.items,...nextChoice.parameterPage.items[0].choicePage.items],declared('opus'));
  const otherView=await client.callTool({name:'comfyui_get_workflow',arguments:{...savedView,parameterView:{...filter,exactKeys:['audio_format'],expectedRevision:pageToken}}});
  assert.equal(otherView.isError,true);
  assert.equal((otherView.structuredContent??JSON.parse(otherView.content[0].text)).code,'WORKFLOW_PARAMETER_PAGE_CHANGED');
  console.log('PASS real saved Opus quality list: exact five device choices over two pinned pages; changed filter rejected.');
  assert.deepEqual(await (await read('/history')).json(),{});
  console.log('PASS real SaveAudioAdvanced /object_info: pinned MP3 continuation, crossed Opus pin refused, saved Opus parameter choices match the device; zero jobs.');
  const {workflow}=await call('import_workflow',{name:'Test selected outputs',workflowJson:graph});
  const pinnedRead={workflowId:workflow.id,expectedWorkflowUpdatedAt:workflow.updatedAt,expectedComfyUrl:endpoint};
  const exactRead=await call('get_workflow',{...pinnedRead,includePromptGraph:true,includeOutputNodes:true});
  assert.deepEqual(exactRead.apiPrompt,graph);
  assert.deepEqual(exactRead.outputNodes.map(n=>n.id).sort(),['2','4','5']);
  assert.equal(exactRead.comfyUrl,endpoint);assert.equal(exactRead.updatedAt,workflow.updatedAt);
  console.log('PASS real pinned API graph and output-node readback exactly matches saved graph and three device output nodes.');
  // The Studio button submits this exact pinned action. Verify the official
  // service actually wrote our private fixture, not just a successful tool reply.
  const push={action:'save_comfy_userdata',workflowId:workflow.id,confirm:true,expectedWorkflowUpdatedAt:workflow.updatedAt,expectedComfyUrl:endpoint};
  const desktopPath='workflows/Test_selected_outputs.json', desktopRoute='/api/userdata/'+encodeURIComponent(desktopPath);
  const wrongPush=await client.callTool({name:'comfyui_ui_workflow_action',arguments:{...push,expectedComfyUrl:url}});
  assert.equal(wrongPush.isError,true);
  assert.equal((wrongPush.structuredContent??JSON.parse(wrongPush.content[0].text)).code,'COMFY_ENDPOINT_MISMATCH');
  const missing=await fetch(url+desktopRoute); assert.equal(missing.status,404); await missing.body?.cancel();
  const saved=await call('ui_workflow_action',push); assert.equal(saved.ok,true); assert.equal(saved.comfyUrl,endpoint);
  assert.equal(saved.savedPath,desktopPath); assert.equal(saved.workflowUpdatedAt,workflow.updatedAt);
  assert.deepEqual(await (await read(desktopRoute)).json(),graph);
  assert.deepEqual(await (await read('/api/history')).json(),{});
  console.log('PASS real pinned Studio Desktop-save action: wrong displayed device wrote no file; correct action returned exact revision, full userdata graph matched, zero jobs.');
  const directory=await call('ui_workflow_action',{action:'list_comfy_userdata',expectedComfyUrl:endpoint});
  assert.equal(directory.comfyUrl,endpoint);
  const desktopFile=desktopPath.slice('workflows/'.length);
  assert.ok(directory.files.includes(desktopFile));
  const imported=await call('import_workflow',{fromComfyUserData:desktopFile,expectedComfyUrl:directory.comfyUrl,
    name:'Pinned Desktop round trip',autoValidate:true});
  assert.equal(imported.imported,true); assert.equal(imported.comfyUrl,endpoint);
  assert.equal(imported.validation.valid,true);
  const listDesktop = {includeComfyUserData:true,comfyUserDataLimit:1,expectedComfyUrl:endpoint};
  const firstListing=await call('list_workflows',listDesktop);
  assert.deepEqual(firstListing.comfyUserDataWorkflows,[desktopFile]);
  assert.match(firstListing.comfyUserDataRevision,/^[a-f0-9]{64}$/);
  const desktopCopy=await call('ui_workflow_action',{action:'save_comfy_userdata',workflowId:imported.workflow.id,
    expectedComfyUrl:endpoint,expectedWorkflowUpdatedAt:imported.workflow.updatedAt,format:'original',confirm:true});
  assert.notEqual(desktopCopy.savedPath,desktopPath);
  assert.deepEqual(await (await read('/api/userdata/'+encodeURIComponent(desktopCopy.savedPath))).json(),graph);
  assert.deepEqual(await (await read('/api/history')).json(),{});
  console.log('PASS real Desktop list → endpoint-pinned import → separate userdata file: original graph content preserved and no device job.');
  // Official userdata has now acquired a second name. No inference about edits
  // to an existing file is possible from a filename-only listing revision.
  const staleListing=await client.callTool({name:'comfyui_list_workflows',arguments:{
    ...listDesktop,comfyUserDataOffset:1,comfyUserDataExpectedRevision:firstListing.comfyUserDataRevision,
  }});
  assert.equal(staleListing.isError,true);
  assert.equal((staleListing.structuredContent??JSON.parse(staleListing.content[0].text)).code,'USERDATA_CATALOG_CHANGED');
  const newListing=await call('list_workflows',listDesktop);
  assert.notEqual(newListing.comfyUserDataRevision,firstListing.comfyUserDataRevision);
  assert.equal(newListing.comfyUserDataNextOffset,1);
  const nextListing=await call('list_workflows',{...listDesktop,comfyUserDataOffset:newListing.comfyUserDataNextOffset,
    comfyUserDataExpectedRevision:newListing.comfyUserDataRevision});
  assert.equal(nextListing.comfyUserDataRevision,newListing.comfyUserDataRevision);
  assert.deepEqual([...newListing.comfyUserDataWorkflows,...nextListing.comfyUserDataWorkflows],
    [desktopFile,desktopCopy.savedPath.slice('workflows/'.length)].sort());
  console.log('PASS real Desktop filename continuation: second save invalidated old revision; two fresh one-name pages reconstruct exact device list.');
  const cyclic = {'1':{class_type:'ImageInvert',inputs:{image:['2',0]}},
    '2':{class_type:'ImageInvert',inputs:{image:['1',0]}},
    '3':{class_type:'SaveImage',inputs:{images:['2',0],filename_prefix:'unused-cycle'}}};
  const cyclePlan = await call('validate_workflow',{workflowJson:cyclic,expectedComfyUrl:endpoint,includePlan:true});
  assert.equal(cyclePlan.valid,false);
  const cycleIssues=cyclePlan.issues.filter(i=>i.code==='GRAPH_CYCLE');
  assert.equal(cycleIssues.length,1);
  assert.ok(['1','2'].includes(cycleIssues[0].nodeId)); assert.equal(cycleIssues[0].inputName,'image');
  assert.deepEqual(await (await read('/api/history')).json(),{});
  console.log('PASS exact cyclic ImageInvert input identified with stock CPU node declarations; device history still empty.');
  // R23: one scalar cannot mean two different widths in a single override map.
  // On this real (initially empty) server check that both validation and dispatch
  // refuse the request without creating a prompt, including a queued prompt.
  const select={workflowId:workflow.id,outputNodes:['2','4'],expectedComfyUrl:endpoint};
  const conflict={...select,params:{width:96,'1.width':128}};
  const rejectedPlan=await call('validate_workflow',{...conflict,includePlan:true});
  assert.equal(rejectedPlan.valid,false);
  assert.ok(rejectedPlan.issues.some(i=>i.code==='INVALID_OVERRIDE'));
  const rejected=await client.callTool({name:'comfyui_run_workflow',arguments:{...conflict,mode:'async'}});
  assert.equal(rejected.isError,true);
  const failure=rejected.structuredContent??JSON.parse(rejected.content[0].text);
  assert.equal(failure.code,'INVALID_OVERRIDE'); assert.equal(failure.submitted,false);
  assert.deepEqual(await (await read('/api/history')).json(),{});
  const queue=await (await read('/api/queue')).json();
  assert.deepEqual([queue.queue_running,queue.queue_pending],[[],[]]);
  // A per-row override is intentionally a different layer. Agreeing aliases
  // inside the row still select the original 96 px width for the PNG below.
  const args={...select,params:{width:88},paramOverrides:[{width:96,'1.width':96}]};
  const plan=(await call('validate_workflow',{...args,includePlan:true})).executionPlan;
  assert.equal(plan.nodeCountAfterSelection,4); assert.equal(plan.nodeCountBeforeSelection,5);
  assert.equal(plan.outputSelection.status,'verified'); assert.deepEqual(plan.outputSelection.outputIds,['2','4']);
  const req={...args,expectedComfyUrl:endpoint,expectedWorkflowUpdatedAt:plan.workflowUpdatedAt,
    expectedPlanRevision:plan.planRevision,idempotencyKey:'real-selected-outputs',mode:'async'};
  assert.match(plan.planRevision,/^[a-f0-9]{64}$/);
  const changed=await client.callTool({name:'comfyui_run_workflow',arguments:{
    ...req,paramOverrides:[{width:112,'1.width':112}],
  }});
  assert.equal(changed.isError,true);
  assert.equal((changed.structuredContent??JSON.parse(changed.content[0].text)).code,'WORKFLOW_PLAN_CHANGED');
  assert.equal((await call('find_submission',{idempotencyKey:req.idempotencyKey})).found,false);
  assert.deepEqual(await (await read('/api/history')).json(),{});
  assert.deepEqual(await (await read('/api/queue')).json(),{queue_running:[],queue_pending:[]});
  console.log('PASS changed reviewed sweep refused before reservation or dispatch on stock ComfyUI.');
  const {job}=await call('run_workflow',req);
  assert.equal((await call('wait_job',{jobId:job.id,timeoutSec:30})).job.status,'completed');
  const replay=await call('run_workflow',req); assert.equal(replay.replayed,true); assert.equal(replay.job.id,job.id);
  const history=await (await read('/history')).json(); assert.deepEqual(Object.keys(history),[job.promptId]);
  // An unrelated workflow ID may not silently turn this into a whole-device
  // history deletion. This is an isolated disposable device with one result.
  const wrongTarget=await client.callTool({name:'comfyui_control',arguments:{
    action:'clear_history',workflowId:workflow.id,confirm:true,expectedComfyUrl:endpoint}});
  assert.equal(wrongTarget.isError,true);
  const refusedTarget=wrongTarget.structuredContent ?? JSON.parse(wrongTarget.content[0].text);
  assert.equal(refusedTarget.receipt?.requestStatus,'not_sent');
  assert.deepEqual(await (await read('/history')).json(),history);
  console.log('PASS real populated history unchanged after mismatched clear target; receipt reports not_sent.');
  const entry=history[job.promptId]; assert.deepEqual(Object.keys(entry.prompt[2]).sort(),['1','2','3','4']);
  assert.deepEqual(Object.keys(entry.outputs).sort(),['2','4']);
  assert.equal(entry.prompt[2]['1'].inputs.width,96);
  const expected={};
  for (const [node,key,kind] of [['2','images','image'],['4','audio','audio']]) {
    const [r]=entry.outputs[node][key], q=new URLSearchParams({filename:r.filename,subfolder:r.subfolder,type:r.type});
    expected[kind]=Buffer.from(await (await read('/view?'+q)).arrayBuffer());
  }
  assert.equal(expected.image.readUInt32BE(16),96); assert.equal(expected.image.readUInt32BE(20),72);
  assert.equal(expected.audio.toString('ascii',0,4),'fLaC');
  console.log('PASS real duplicate aliases: conflicting width rejected with no queue/history change; agreeing row aliases overrode global width, device prompt and 96x72 output agree.');
  // Exercise the operator's read-only checker too. This job is sent by an SDK
  // client, not by Antigravity: verifying its device half is not host acceptance.
  const nonce=randomUUID().replaceAll('-','');
  const prepared=JSON.parse(prepare(endpoint,nonce).split('\n').find(line=>line.startsWith('{')));
  const hostPlan=await call('validate_workflow',{workflowJson:prepared,includePlan:true});
  assert.equal(hostPlan.valid,true); assert.equal(hostPlan.executionPlan.comfyUrl,endpoint);
  const checkerJob=(await call('run_workflow',{workflowJson:prepared,mode:'async',expectedComfyUrl:endpoint,idempotencyKey:'host-'+nonce})).job;
  assert.equal((await call('wait_job',{jobId:checkerJob.id,timeoutSec:30})).job.status,'completed');
  const proof=await check(endpoint,nonce,checkerJob.id,checkerJob.promptId);
  assert.deepEqual([proof.width,proof.height],[128,96]);
  console.log('PASS device half of host-proof: exact job marker, selected graph and 128x96 stock RGB PNG, all pixels; not an AGY turn.');

  // Unlike a catalog-only test, exercise the stock V3 encoder with the exact
  // nested MP4/H.264 branch. No checkpoints, model downloads or trust grants.
  const videoGraph={
    '1':{class_type:'EmptyImage',inputs:{width:64,height:48,batch_size:3,color:2631980}},
    '2':{class_type:'CreateVideo',inputs:{images:['1',0],fps:6}},
    '3':{class_type:'SaveVideo',inputs:{video:['2',0],filename_prefix:'selected/clip',format:'mp4',
      'format.codec':'h264','format.codec.encoding':'re-encode','format.codec.encoding.crf':24}},
  };
  const request={workflowJson:videoGraph,outputNodes:['3'],expectedComfyUrl:endpoint};
  const vp=await call('validate_workflow',{...request,includePlan:true});
  assert.equal(vp.valid,true,JSON.stringify(vp.errors)); assert.equal(vp.liveValidated,true);
  assert.deepEqual(vp.executionPlan.outputSelection.outputIds,['3']);
  const clip=(await call('run_workflow',{...request,mode:'async',idempotencyKey:'real-stock-mp4'})).job;
  const done=(await call('wait_job',{jobId:clip.id,timeoutSec:45})).job;
  assert.equal(done.status,'completed',JSON.stringify(done.error));
  const vHistory=await (await read('/api/history/'+clip.promptId)).json();
  const vRow=vHistory[clip.promptId]; assert.equal(vRow.prompt[3].agy_job_id,clip.id);
  assert.deepEqual(vRow.prompt[2]['3'].inputs,videoGraph['3'].inputs);
  // Stock PreviewVideo returns "images" even for MP4. Verify what was actually encoded.
  const [vr]=vRow.outputs['3'].images; assert.match(vr.filename,/\.mp4$/);
  const deviceVideo=Buffer.from(await (await read('/api/view?'+new URLSearchParams({
    filename:vr.filename,subfolder:vr.subfolder,type:vr.type}))).arrayBuffer());
  const decoded=spawnSync(python,['-c',[
    'import av, io, json, sys',
    'c=av.open(io.BytesIO(sys.stdin.buffer.read())); s=c.streams.video[0]',
    'print(json.dumps([s.codec_context.name,s.width,s.height,s.average_rate.numerator,s.average_rate.denominator,sum(1 for _ in c.decode(s))]))',
  ].join('\n')],{input:deviceVideo,encoding:'utf8',timeout:15000});
  assert.equal(decoded.status,0,decoded.error?.message??decoded.stderr);
  assert.deepEqual(JSON.parse(decoded.stdout),['h264',64,48,6,1,3]);
  // Stock SaveImage exposes its IMAGE as an output. Its consumer here rounds
  // the legal 0.01 scale factor to zero pixels, a normal execution error. This
  // tests what the server retained *before* the later node failed.
  const partialGraph={
    '1':{class_type:'EmptyImage',inputs:{width:16,height:16,batch_size:1,color:0x215379}},
    '2':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'partial/kept'}},
    '3':{class_type:'ImageScaleBy',inputs:{image:['2',0],upscale_method:'nearest-exact',scale_by:0.01}},
    '4':{class_type:'SaveImage',inputs:{images:['3',0],filename_prefix:'partial/not-written'}},
  };
  const partialReq={workflowJson:partialGraph,expectedComfyUrl:endpoint,outputNodes:['2','4']};
  const partialPlan=await call('validate_workflow',{...partialReq,includePlan:true});
  assert.equal(partialPlan.valid,true,JSON.stringify(partialPlan.issues));
  const partial=(await call('run_workflow',{...partialReq,mode:'async',idempotencyKey:'real-partial-output'})).job;
  const failedWait=await client.callTool({name:'comfyui_wait_job',arguments:{jobId:partial.id,timeoutSec:30}});
  assert.equal(failedWait.isError,true);
  const failedJob=(failedWait.structuredContent??JSON.parse(failedWait.content[0].text)).job;
  assert.equal(failedJob.status,'failed'); assert.equal(failedJob.error.nodeId,'3');
  let partialRecord;
  for (let n=0;n<40 && !partialRecord;n++) {
    const records=await (await read('/api/history/'+partial.promptId)).json();
    partialRecord=records[partial.promptId]; if(!partialRecord) await delay(50);
  }
  assert.equal(partialRecord?.prompt[3].agy_job_id,partial.id);
  assert.equal(partialRecord.status.status_str,'error'); assert.deepEqual(Object.keys(partialRecord.outputs),['2']);
  const enriched=(await call('get_job',{jobId:partial.id,reconcile:true})).job;
  assert.equal(enriched.status,'failed'); assert.deepEqual(enriched.error,failedJob.error);
  const partialFiles=(await call('get_outputs',{jobId:partial.id,includeImageBlocks:false})).outputs;
  assert.equal(partialFiles.length,1); assert.equal(partialFiles[0].jobId,partial.id);
  const [descriptor]=partialRecord.outputs['2'].images;
  const earlyImage=Buffer.from(await (await read('/api/view?'+new URLSearchParams({
    filename:descriptor.filename,type:descriptor.type,subfolder:descriptor.subfolder}))).arrayBuffer());
  const partialMedia=await call('get_media',{jobId:partial.id,outputId:partialFiles[0].outputId,limit:65536});
  assert.deepEqual(Buffer.from(partialMedia.data,'base64'),earlyImage);
  assert.deepEqual([earlyImage.readUInt32BE(16),earlyImage.readUInt32BE(20)],[16,16]);
  console.log('PASS real partial output: SaveImage succeeded before ImageScaleBy failed, preserved error on node 3 and recovered the exact earlier 16x16 PNG from the original job.');
  // Exercise the public upload entry point against the real multipart service.
  // Two different, patterned RGB fixtures under the same requested name force
  // ComfyUI (not the client) to choose a non-clobber name. Trust its exact receipt.
  function imageScript(code, input) {
    const out=spawnSync(python,['-c',code],{input,timeout:15000});
    assert.equal(out.status,0,out.error?.message??out.stderr.toString());
    return out.stdout;
  }
  const w=13,h=7;
  function pattern(shift) {
    const rgb=Buffer.alloc(w*h*3);
    for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
      const i=(y*w+x)*3;
      rgb[i]=(x*17+y+shift)%256; rgb[i+1]=(x+y*29+shift)%256; rgb[i+2]=(x*7+y*11+shift)%256;
    }
    return rgb;
  }
  const pngFor=rgb=>imageScript("from PIL import Image; import sys; Image.frombytes('RGB',(13,7),sys.stdin.buffer.read()).save(sys.stdout.buffer,'PNG')",rgb);
  const [one,two]=[pattern(3),pattern(37)], [png1,png2]=[pngFor(one),pngFor(two)];
  const filename='agy-acceptance-pattern.png';
  const wrongName='wrong-endpoint-pattern.png';
  const noUpload=await client.callTool({name:'comfyui_upload_media',arguments:{filename:wrongName,base64:png1.toString('base64'),expectedComfyUrl:url}});
  assert.equal(noUpload.isError,true);
  assert.equal((noUpload.structuredContent??JSON.parse(noUpload.content[0].text)).code,'COMFY_ENDPOINT_MISMATCH');
  const absent=await fetch(url+'/api/view?'+new URLSearchParams({filename:wrongName,type:'input'}));
  assert.equal(absent.status,404); await absent.body?.cancel();
  const upload=async(bytes)=>(await call('upload_media',{filename,base64:bytes.toString('base64'),overwrite:false,expectedComfyUrl:endpoint})).uploaded;
  const receipt1=await upload(png1), receipt2=await upload(png2);
  assert.deepEqual(receipt1,{name:filename,type:'input',subfolder:''});
  assert.equal(receipt2.type,'input'); assert.equal(receipt2.subfolder,''); assert.notEqual(receipt2.name,receipt1.name);
  const fromInput=async r=>Buffer.from(await (await read('/api/view?'+new URLSearchParams({filename:r.name,subfolder:r.subfolder,type:r.type}))).arrayBuffer());
  assert.deepEqual(await fromInput(receipt1),png1); assert.deepEqual(await fromInput(receipt2),png2);
  const mediaGraph={'1':{class_type:'LoadImage',inputs:{image:receipt2.name}},
    '2':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'selected/uploaded-pattern'}}};
  const mediaRequest={workflowJson:mediaGraph,outputNodes:['2'],expectedComfyUrl:endpoint};
  const mp=await call('validate_workflow',{...mediaRequest,includePlan:true});
  assert.equal(mp.valid,true,JSON.stringify(mp.errors)); assert.equal(mp.liveValidated,true);
  const beforeMedia=Object.keys(await (await read('/api/history')).json()).sort();
  const mediaJob=(await call('run_workflow',{...mediaRequest,mode:'async',idempotencyKey:'real-upload-pattern'})).job;
  assert.equal((await call('wait_job',{jobId:mediaJob.id,timeoutSec:30})).job.status,'completed');
  const afterMedia=await (await read('/api/history')).json(),mediaRow=afterMedia[mediaJob.promptId];
  assert.deepEqual(Object.keys(afterMedia).sort(),[...beforeMedia,mediaJob.promptId].sort());
  assert.equal(mediaRow.prompt[2]['1'].inputs.image,receipt2.name);
  assert.equal(mediaRow.prompt[3].agy_job_id,mediaJob.id);
  const [mr]=mediaRow.outputs['2'].images;
  const fromMedia=Buffer.from(await (await read('/api/view?'+new URLSearchParams({filename:mr.filename,subfolder:mr.subfolder,type:mr.type}))).arrayBuffer());
  assert.equal(fromMedia.readUInt32BE(16),w); assert.equal(fromMedia.readUInt32BE(20),h);
  assert.deepEqual(imageScript("from PIL import Image; import io,sys; im=Image.open(io.BytesIO(sys.stdin.buffer.read())); assert im.mode=='RGB'; sys.stdout.buffer.write(im.tobytes())",fromMedia),two);
  // This backend and all its history are private to this test. A blank target
  // must not widen scope, and removing one history row must leave its siblings.
  const clear={action:'clear_history',confirm:true,expectedComfyUrl:endpoint};
  const refused=await client.callTool({name:'comfyui_control',arguments:{...clear,promptId:''}});
  assert.equal(refused.isError,true);
  assert.equal((refused.structuredContent??JSON.parse(refused.content[0].text)).receipt.requestStatus,'not_sent');
  const fullIds=Object.keys(afterMedia).sort();
  assert.ok(fullIds.length>1);
  assert.deepEqual(Object.keys(await (await read('/api/history')).json()).sort(),fullIds);
  const removed=await call('control',{...clear,promptId:mediaJob.promptId});
  assert.equal(removed.scope,'one_prompt'); assert.equal(removed.deletedPromptId,mediaJob.promptId);
  assert.equal(removed.receipt.endpoint,endpoint); assert.equal(removed.receipt.requestStatus,'acknowledged');
  assert.equal(removed.receipt.verificationStatus,'confirmed');
  assert.deepEqual(Object.keys(await (await read('/api/history')).json()).sort(),fullIds.filter(x=>x!==mediaJob.promptId));
  console.log('PASS real history: blank prompt ID made no change, exact delete removed one fixture row and preserved '+(fullIds.length-1)+' siblings.');
  // The model-free nested canvas must execute the same exact graph shown
  // in preflight, not merely contain three independently available classes.
  {
    const canvas=nestedInvertCanvas();
    const bad=structuredClone(canvas);
    bad.definitions.subgraphs[0].definitions.subgraphs[0].outputs[0].linkIds=[22];
    const before=Object.keys(await (await read('/api/history')).json()).sort();
    const invalid=await call('validate_workflow',{workflowJson:bad,expectedComfyUrl:endpoint});
    assert.equal(invalid.valid,false); assert.match(invalid.issues[0].message,/outputs port links conflict/);
    const {workflow:nested}=await call('import_workflow',{name:'CPU nested inversion',workflowJson:canvas});
    const pinned={workflowId:nested.id,expectedComfyUrl:endpoint,expectedWorkflowUpdatedAt:nested.updatedAt};
    const details=await call('get_workflow',{...pinned,includePromptGraph:true});
    assertNestedGraph(details.apiPrompt);
    assert.deepEqual(Object.keys(await (await read('/api/history')).json()).sort(),before);
    const {job:inversion}=await call('run_workflow',{...pinned,mode:'async',idempotencyKey:'real-nested-invert'});
    assert.equal((await call('wait_job',{jobId:inversion.id,timeoutSec:30})).job.status,'completed');
    const rows=await (await read('/api/history')).json();
    assert.deepEqual(Object.keys(rows).sort(),[...before,inversion.promptId].sort());
    const row=rows[inversion.promptId]; assertNestedGraph(row.prompt[2]);assert.equal(row.prompt[3].agy_job_id,inversion.id);
    assert.deepEqual(Object.keys(row.outputs),['3']);
    const image=row.outputs['3'].images[0],png=Buffer.from(await (await read('/api/view?'+new URLSearchParams(image))).arrayBuffer());
    const pixels=imageScript("from PIL import Image; import io,sys; im=Image.open(io.BytesIO(sys.stdin.buffer.read())); assert im.size==(64,64) and im.mode=='RGB'; sys.stdout.buffer.write(im.tobytes())",png);
    assert.deepEqual(pixels,Buffer.alloc(64*64*3,255));
    console.log('PASS real nested canvas: mismatched inner pointer rejected; one pinned EmptyImage→ImageInvert→SaveImage job returned all 4,096 expected white pixels.');
  }
  // A deep legal canvas must resolve without recursive call-stack failure;
  // compare the advertised link with the actual device history and PNG.
  {
    const last=4930, end=String(last+1), color=0x28476a;
    const nodes=[{id:1,type:'EmptyImage',widgets_values:{width:32,height:32,batch_size:1,color}}], links=[];
    for(let id=2;id<=last+1;id++){
      const sink=id===last+1;
      nodes.push({id,type:sink?'SaveImage':'Reroute',inputs:[{name:sink?'images':'in',link:id-1}],
        ...(sink?{widgets_values:{filename_prefix:'selected/deep-route'}}:{})});
      links.push([id-1,id-1,0,id,0,'IMAGE']);
    }
    const before=Object.keys(await (await read('/api/history')).json()).sort();
    const {workflow:saved}=await call('import_workflow',{workflowJson:{nodes,links},name:'Deep stock color proof'});
    const pin={workflowId:saved.id,expectedWorkflowUpdatedAt:saved.updatedAt,expectedComfyUrl:endpoint};
    const {apiPrompt}=await call('get_workflow',{...pin,includePromptGraph:true});
    assert.deepEqual(Object.keys(apiPrompt),['1',end]);assert.deepEqual(apiPrompt[end].inputs.images,['1',0]);
    assert.deepEqual(Object.keys(await (await read('/api/history')).json()).sort(),before);
    const {job:deep}=await call('run_workflow',{...pin,mode:'async',idempotencyKey:'deep-color'});
    assert.equal((await call('wait_job',{jobId:deep.id,timeoutSec:30})).job.status,'completed');
    const hist=await (await read('/api/history')).json(),row=hist[deep.promptId];
    assert.deepEqual(Object.keys(hist).sort(),[...before,deep.promptId].sort());
    assert.equal(row.prompt[3].agy_job_id,deep.id);assert.deepEqual(row.prompt[2][end].inputs.images,['1',0]);
    assert.deepEqual(Object.keys(row.prompt[2]),['1',end]);
    const f=row.outputs[end].images[0],png=Buffer.from(await (await read('/api/view?'+new URLSearchParams(f))).arrayBuffer());
    const pixels=imageScript("from PIL import Image; import io,sys; im=Image.open(io.BytesIO(sys.stdin.buffer.read())); assert im.size==(32,32) and im.mode=='RGB'; sys.stdout.buffer.write(im.tobytes())",png);
    assert.deepEqual(pixels,Buffer.alloc(32*32*3,Buffer.from([0x28,0x47,0x6a])));
    console.log('PASS deep canvas: 4,929 reroutes, exactly two executed stock nodes, one history entry, all 1,024 RGB pixels match.');
  }
  await assertScopedCanvasWidths({ call, read, endpoint, imageScript });
  // Exercise the installed compatibility adapter against real stored output
  // representations, not synthetic chunks. Use a separate disposable scope.
  const linked=new Client({name:'linked-asset-acceptance',version:'1'});
  try {
    const privateHome=path.join(home,'second-sdk');
    await linked.connect(new StdioClientTransport({command:process.execPath,args:[bundle],stderr:'pipe',
      env:{...env,HOME:privateHome,USERPROFILE:privateHome,AGY_COMFYUI_NO_POINTER:'1',
        AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NATIVE_HOST:'',AGY_COMFY_HOME:path.join(privateHome,'private'),
        AGY_COMFYUI_DATA_DIR:path.join(privateHome,'native')}}));
    const tool=async(name,args={})=>{
      const r=await linked.callTool({name:'comfyui_'+name,arguments:args});
      assert.ok(!r.isError,name+': '+r.content[0]?.text);
      return r.structuredContent??JSON.parse(r.content[0].text);
    };
    const {sessionKey}=await tool('open_session');
    await tool('connect',{sessionKey,url});
    // 384x384 RGB noise is incompressible, so its re-encoded PNG exceeds
    // the single compatibility reply limit without involving a model.
    const large=imageScript("from PIL import Image; import sys,random; Image.frombytes('RGB',(384,384),random.Random(26).randbytes(384*384*3)).save(sys.stdout.buffer,'PNG')");
    const up=await tool('upload_media',{sessionKey,filename:'r26-noise.png',mime:'image/png',data:large.toString('base64')});
    const largeInput=up.relativePath??[up.subfolder,up.name].filter(Boolean).join('/');
    const graph={
      1:{class_type:'EmptyImage',inputs:{width:16,height:16,batch_size:1,color:63}},
      2:{class_type:'SaveImage',inputs:{filename_prefix:'agy-studio/r26-small',images:['1',0]}},
      3:{class_type:'LoadImage',inputs:{image:largeInput}},
      4:{class_type:'SaveImage',inputs:{filename_prefix:'agy-studio/r26-large',images:['3',0]}},
    };
    const {workflow}=await tool('import_workflow',{sessionKey,name:'Two scoped output sizes',graph});
    await tool('restore_legacy',{sessionKey,confirm:true});
    const {job}=await tool('run_workflow',{workflowId:workflow.id,mode:'async',idempotencyKey:'r26-legacy-media'});
    assert.equal((await tool('wait_job',{jobId:job.id,timeoutSec:30})).job.status,'completed');
    const assets=(await tool('get_outputs',{jobId:job.id,includeImage:false})).assets;
    assert.equal(assets.length,2);
    const history=(await (await read('/api/history/'+job.promptId)).json())[job.promptId];
    const sizes=[];
    for(const [id,prefix] of [['2','r26-small'],['4','r26-large']]){
      const [m]=history.outputs[id].images;
      const raw=Buffer.from(await (await read('/api/view?'+new URLSearchParams({filename:m.filename,subfolder:m.subfolder,type:m.type}))).arrayBuffer());
      const asset=assets.find(a=>a.filename===m.filename); assert.ok(asset && m.filename.startsWith(prefix));
      const r=await tool('ui_job_media',{mode:'asset',jobId:job.id,assetId:asset.id});
      assert.equal(r.sizeBytes,raw.length);sizes.push(raw.length);
      if(id==='2') assert.deepEqual(Buffer.from(r.dataUrl.split(',')[1],'base64'),raw);
      else { assert.ok(raw.length>384*1024);assert.equal(r.tooLargeForInline,true);assert.equal(r.dataUrl,undefined); }
    }
    for(const [index,total] of sizes.entries()){
      const descriptor=history.outputs[index===0?'2':'4'].images[0];
      const asset=assets.find(a=>a.filename===descriptor.filename);
      const args={jobId:job.id,outputId:asset.outputId};
      const refused=async overrides=>{
        const response=await linked.callTool({name:'comfyui_get_media',arguments:{...args,...overrides}});
        const detail=response.structuredContent??JSON.parse(response.content[0].text);
        assert.equal(response.isError,true); assert.equal(detail.code,'MEDIA_CONTINUATION_UNVERIFIED');
        assert.equal(detail.data,undefined); assert.equal(detail.nextOffset,undefined);
        return detail;
      };
      if(index===0){
        const whole=await tool('get_media',args);
        const original=Buffer.from(await (await read('/api/view?'+new URLSearchParams(descriptor))).arrayBuffer());
        assert.deepEqual(Buffer.from(whole.data,'base64'),original);assert.equal(whole.total,total);
        assert.equal((await refused({limit:24})).total,total);
      } else assert.equal((await refused({})).total,total);
      await refused({offset:1});
    }
    console.log('PASS real linked Studio and canonical MCP: full small PNG ('+sizes[0]+' B) equals /view; large PNG ('+sizes[1]+' B) and short/unpinned ranges return no partial data.');
  } finally { await linked.close(); }
  await mixedSelectorsCpu({ call, read, endpoint, imageScript });
  await selectorEffectsCpu({ call, read, endpoint, imageScript });
  const checkMultiOutputArchive = await multiOutputCpu({ call, read, endpoint, imageScript });
  await stopDevice(); // Range reads must now come from the archive, not an online device.
  const {outputs:clips}=await call('get_outputs',{jobId:clip.id,includeImageBlocks:false});
  assert.equal(clips.length,1); assert.equal(clips[0].kind,'video'); assert.equal(clips[0].jobId,clip.id);
  async function assertArchived(row,expectedBytes){
    const chunks=[]; let offset=0,revision;
    while(offset!==undefined) {
      const chunk=await call('get_media',{jobId:row.jobId,outputId:row.outputId,offset,limit:512,
        ...(revision?{mediaRevision:revision}:{})});
      assert.equal(chunk.offset,offset); assert.equal(chunk.total,expectedBytes.length);
      assert.match(chunk.mediaRevision,/^[0-9a-f]{64}$/); revision??=chunk.mediaRevision; assert.equal(chunk.mediaRevision,revision);
      const bytes=Buffer.from(chunk.data,'base64'); assert.ok(bytes.length>0 && bytes.length<=512);
      assert.equal(chunk.nextOffset,offset+bytes.length<chunk.total?offset+bytes.length:undefined);
      chunks.push(bytes); offset=chunk.nextOffset;
    }
    assert.deepEqual(Buffer.concat(chunks),expectedBytes);
    return chunks.length;
  }
  await checkMultiOutputArchive(assertArchived);
  const {outputs:patternFiles}=await call('get_outputs',{jobId:mediaJob.id,includeImageBlocks:false});
  assert.equal(patternFiles.length,1); assert.equal(patternFiles[0].kind,'image'); assert.equal(patternFiles[0].jobId,mediaJob.id);
  await assertArchived(patternFiles[0],fromMedia);
  console.log('PASS real public upload twice under one name: both original byte streams retained; runner used device-renamed input, all '+(w*h)+' RGB pixels and offline output archive match.');
  const pieces=await assertArchived(clips[0],deviceVideo);
  console.log('PASS SDK-driven stock MP4/H.264 re-encode: 3 decoded 64x48 frames at 6 fps; '+
    deviceVideo.length+' B recovered offline in '+pieces+' revision-pinned chunks.');
  const {outputs}=await call('get_outputs',{jobId:job.id,includeImageBlocks:false});
  assert.deepEqual(outputs.map(r=>r.kind).sort(),['audio','image']);
  for(const row of outputs) {
    assert.equal(row.jobId,job.id);
    await assertArchived(row,expected[row.kind]);
  }
  console.log('PASS isolated CPU /api: 2 selected outputs, 1 excluded; 1 history entry after replay; offline archive equals device PNG/FLAC ('+
    expected.image.length+'/'+expected.audio.length+' B).');
} finally {
  await client.close().catch(()=>{});
  await stopDevice();
  await rm(home,{recursive:true,force:true,maxRetries:3,retryDelay:80});
}
