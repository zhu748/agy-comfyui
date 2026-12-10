import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mock, snooze, until } from "./scoped/engine/mock.mjs";

const root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL("../", import.meta.url));
const catalog = {
  KSampler: { python_module:"nodes", input:{required:{seed:["INT",{min:0,max:18446744073709551615}],steps:["INT"]}}, output:["IMAGE"] },
  SaveImage: { python_module:"nodes", input:{required:{images:["IMAGE"],filename_prefix:["STRING"]}}, output:[], output_node:true },
};
const graph = {
  "4": { class_type:"KSampler",inputs:{seed:1,steps:4} },
  "7": { class_type:"SaveImage",inputs:{filename_prefix:"Agy",images:["4",0]} },
  "8": { class_type:"SaveImage",inputs:{filename_prefix:"Independent",images:["4",0]} },
};

async function fixture(t, settings = {}) {
  const dir = await mkdtemp(join(tmpdir(),"agy-control-merge-"));
  const m = await mock({objectInfo:catalog,...settings});
  const opened = [];
  t.after(async () => {
    for(const client of opened) await client.close().catch(()=>{});
    await m.stop();
    await rm(dir,{recursive:true,force:true});
  });
  async function open() {
    const client = new Client({name:"control-merge",version:"1"});
    opened.push(client);
    await client.connect(new StdioClientTransport({command:process.execPath,args:[join(root,"dist/mcp-server.mjs")],
      env:{...process.env,AGY_COMFYUI_NATIVE_HOST:"",AGY_COMFYUI_PREFLIGHT:"1",AGY_COMFYUI_NO_POINTER:"1",
        AGY_COMFY_HOME:join(dir,"old"),AGY_COMFYUI_DATA_DIR:join(dir,"new")},stderr:"pipe"}));
    const raw = (name,args={}) => client.callTool({name:"comfyui_"+name,arguments:args});
    const call = async (name,args={})=>{
      const result = await raw(name,args);
      assert.equal(!!result.isError,false,result.content[0]?.text);
      return result.structuredContent ?? JSON.parse(result.content[0].text);
    };
    await call("connect",{url:m.base,autoDetect:false});
    return {client,call,raw};
  }
  return {m,open};
}

test("native workflow preserves a raw unsigned 64-bit Seed and runs only the requested output",async t=>{
  const {m,open} = await fixture(t);
  const {call,raw} = await open();
  const source = JSON.stringify(graph).replace('"seed":1','"seed":18446744073709551615');
  const data = await call("import_workflow",{name:"Exact seed",workflowJson:source,autoValidate:false});
  const workflowId = data.workflow.id;
  const info=await call("get_workflow",{workflowId,includePromptGraph:true,includeOutputNodes:true});
  assert.equal(info.apiPrompt["4"].inputs.seed,"18446744073709551615");
  assert.deepEqual(info.outputNodes.map(n=>n.id),["7","8"]);
  assert.equal((await call("validate_workflow",{workflowId,outputNodes:["7"],params:{seed:"18446744073709551615"}})).valid,true);
  assert.equal((await call("validate_workflow",{workflowId,outputNodes:["4"]})).valid,false);
  const options={workflowId,outputNodes:["7"],mode:"async",idempotencyKey:"selected"};
  const {job}=await call("run_workflow",options);
  assert.equal(job.submissionStatus,"accepted");
  assert.match(m.wirePrompts[0],/"seed":18446744073709551615(?=[,}])/);
  assert.deepEqual(m.posts[0].partial_execution_targets,["7"]);
  assert.equal(Object.hasOwn(m.posts[0].prompt,"8"),false);
  assert.equal((await raw("run_workflow",{...options,outputNodes:["8"]})).isError,true);
  assert.equal(m.posts.length,1);
  await call("cancel_job",{jobId:job.id});
  await call("retry_job",{jobId:job.id,idempotencyKey:"same-seed"});
  assert.match(m.wirePrompts[1],/"seed":18446744073709551615(?=[,}])/);
  assert.deepEqual(m.posts[1].partial_execution_targets,["7"]);
});

test("adoption requires a real device ID, stays scoped and recovers late external history",async t=>{
  const {m,open}=await fixture(t);
  const {call,raw}=await open(), second=await open();
  const promptId=randomUUID();
  const post=await fetch(m.base+"/prompt",{method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({prompt_id:promptId,client_id:randomUUID(),prompt:graph})});
  assert.equal(post.ok,true);
  const {job}=await call("attach_job",{promptId,name:"Desktop"});
  assert.equal(job.origin,"external");
  assert.equal(job.status,"queued");
  assert.equal(job.progress.queuePosition,1);
  assert.equal((await second.raw("attach_job",{promptId})).isError,true);
  assert.equal((await raw("cancel_job",{jobId:job.id})).isError,true);
  assert.equal(m.cancelRoutes.length,0);
  m.event(promptId,"execution_start");
  assert.equal((await call("get_job",{jobId:job.id,reconcile:true})).job.status,"running");
  m.finish(promptId,{notify:false,outputs:{}});
  assert.equal((await call("get_job",{jobId:job.id,reconcile:true})).job.status,"completed");
  assert.equal((await raw("retry_job",{jobId:job.id})).isError,true);
  assert.equal(m.posts.length,1);
});

test("managed batches keep planned seeds, pause between items and retry only the failed job",async t=>{
  const {m,open}=await fixture(t);
  const {call,raw}=await open();
  const {workflow}=await call("import_workflow",{workflowJson:graph,name:"Controlled batch",autoValidate:false});
  const args={workflowId:workflow.id,mode:"async",managedBatch:true,startPaused:true,batchCount:3,seedStrategy:"increment",
    params:{seed:"18446744073709551613"},idempotencyKey:"managed"};
  const {batch}=await call("run_workflow",args);
  assert.equal(batch.paused,true);
  assert.deepEqual(batch.entries.map(entry=>entry.params.seed),["18446744073709551613","18446744073709551614","18446744073709551615"]);
  assert.equal((await call("find_submission",{idempotencyKey:"managed"})).batch.id,batch.id);
  assert.equal((await call("run_workflow",args)).batch.id,batch.id);
  assert.equal(m.posts.length,0);
  await call("batch_control",{action:"resume",batchId:batch.id});
  const first=await until(()=>m.posts[0],5000);
  const state=async()=> (await call("batch_control",{action:"get",batchId:batch.id})).batch;
  await until(async()=> (await state()).entries[0].status==="queued",5000);
  await call("batch_control",{action:"pause",batchId:batch.id});
  m.finish(first.id,{status:"error",outputs:{}});
  await until(async()=> (await state()).entries[0].status==="failed",5000);
  await snooze(130);
  assert.equal(m.posts.length,1);
  await call("batch_control",{action:"resume",batchId:batch.id});
  await until(()=>m.posts[1],5000);
  await until(async()=> (await state()).entries[1].status==="queued",5000);
  const canceled=await call("batch_control",{action:"cancel",batchId:batch.id,confirm:true});
  assert.equal(canceled.batch.entries[2].status,"skipped");
  // A caller saw one failed job, but the device-backed batch now has a
  // different failed job. Equal counts do not prove the same approval.
  const retry={action:"retry_failed",batchId:batch.id,confirm:true,idempotencyKey:"retry-managed"};
  const refused=await raw("batch_control",{...retry,expectedFailedJobIds:[batch.entries[1].jobId]});
  assert.equal(refused.isError,true);
  const refusal=refused.structuredContent??JSON.parse(refused.content[0].text);
  assert.equal(refusal.code,"BATCH_RETRY_TARGET_CHANGED");
  assert.equal(refusal.submitted,false);
  assert.deepEqual(refusal.actualFailedJobIds,[batch.entries[0].jobId]);
  assert.equal((await call("find_submission",{idempotencyKey:retry.idempotencyKey})).found,false);
  assert.equal(m.posts.length,2);
  const expectedFailedJobIds=[batch.entries[0].jobId];
  const redo=await call("batch_control",{...retry,expectedFailedJobIds});
  assert.equal(redo.batch.entries.length,1);
  await until(()=>m.posts[2],5000);
  assert.match(m.wirePrompts[2],/"seed":18446744073709551613(?=[,}])/);
  assert.deepEqual((await call("batch_control",{...retry,expectedFailedJobIds})).batch.id,redo.batch.id);
  assert.equal(m.posts.length,3);
});

test("native rejection includes the stored task ID and node errors instead of reporting submission",async t=>{
  const {m,open}=await fixture(t,{
    onSubmit:(state,id,d,_req,res)=>{
      state.queue.delete(id);
      res.writeHead(400,{"content-type":"application/json"});
      res.end(JSON.stringify({error:{message:"Invalid"},node_errors:{
        "4":{errors:[{type:"bad_value",message:"Rejected input",details:"seed"}]},
      }}));
    },
  });
  const {call,raw}=await open();
  const result=await raw("run_workflow",{workflowJson:graph,mode:"async",idempotencyKey:"rejected"});
  assert.equal(result.isError,true);
  const data=result.structuredContent??JSON.parse(result.content[0].text);
  assert.equal(data.submitted,false);
  assert.equal(data.job.submissionStatus,"rejected");
  assert.equal(data.job.submissionIssues[0].nodeId,"4");
  assert.equal((await call("find_submission",{idempotencyKey:"rejected"})).job.id,data.job.id);
  assert.equal(m.posts.length,1);
});

test("MCP control and Studio distinguish a lost queue readback from an unsent write, and never replay",async t=>{
  let afterWrite=false,blockBefore=false,peer;
  const {m,open}=await fixture(t,{onQueueSnapshot(){
    if(blockBefore || afterWrite && peer.cancelRoutes.length) throw Error("simulated readback unavailable");
  }});
  peer=m;
  const {call,raw}=await open();
  const wf=(await call("import_workflow",{name:"Mutation readback",workflowJson:graph,autoValidate:false})).workflow;
  const job=(await call("run_workflow",{workflowId:wf.id,mode:"async",idempotencyKey:"r6-queue-control"})).job;
  afterWrite=true;
  const cleared=await call("control",{action:"clear_pending_queue",confirm:true});
  assert.deepEqual([cleared.receipt.requestStatus,cleared.receipt.verificationStatus],["acknowledged","failed"]);
  assert.equal(cleared.ok,false); assert.equal(cleared.clearedQueuedJobs,0);
  assert.equal(cleared.receipt.diagnostic.phase,"verify");
  assert.equal(Object.hasOwn(cleared.receipt.diagnostic,"message"),false);
  assert.equal(m.cancelRoutes.length,1);
  blockBefore=true;
  const denied=await raw("ui_job_action",{action:"clear_pending_queue",confirm:true});
  assert.equal(denied.isError,true);
  assert.equal(denied.structuredContent.receipt.requestStatus,"not_sent");
  assert.equal(m.cancelRoutes.length,1);
  blockBefore=false; afterWrite=false;
  const canceled=await call("ui_job_action",{action:"cancel",jobId:job.id});
  assert.equal(canceled.receipt.requestStatus,"acknowledged");
  assert.equal(canceled.receipt.verificationStatus,"confirmed");
  assert.equal(canceled.job.status,"canceled");
  const observed=await call("cancel_job",{jobId:job.id});
  assert.equal(observed.receipt.requestStatus,"not_needed");
  assert.equal(m.cancelRoutes.length,2); assert.equal(m.posts.length,1);
});

test("saved parameter discovery pages through real device choices, never includes the graph or values",async t=>{
  const samplers=Array.from({length:610},(_,i)=>"sampler-"+String(i).padStart(3,"0"));
  const live={...catalog,KSampler:{...catalog.KSampler,input:{required:{
    ...catalog.KSampler.input.required,sampler_name:["COMBO",{options:samplers}],
  }}}};
  const {m,open}=await fixture(t,{objectInfo:live});
  const {call,raw}=await open();
  const secret="private-user-default-must-not-leak";
  const g=structuredClone(graph);
  g["4"].inputs.sampler_name=samplers[0];g["7"].inputs.filename_prefix=secret;
  const imported=await call("import_workflow",{name:"Scoped parameter list",workflowJson:g,notes:secret,autoValidate:false});
  const id=imported.workflow.id;
  const counts=()=>m.requests.filter(s=>s==="GET /object_info").length;
  const before=counts();
  const initial=await call("get_workflow",{workflowId:id,parameterView:{limit:1}});
  assert.equal(initial.parameterPage.items.length,1);
  assert.equal(initial.parameterPage.nextOffset,1);
  assert.equal(initial.catalogState,"not_requested");assert.equal(counts(),before);
  assert.ok(!("params" in initial));assert.ok(!("apiPrompt" in initial));
  assert.ok(!JSON.stringify(initial).includes(secret));
  const page=await call("get_workflow",{id,parameterView:{search:"sampler_name",includeChoices:true,choiceOffset:503,choiceLimit:2}});
  assert.equal(page.catalogState,"available");assert.equal(page.parameterPage.total,1);
  const item=page.parameterPage.items[0];assert.equal(item.inputName,"sampler_name");
  assert.equal(item.choiceCount,610);assert.deepEqual(item.choicePage.items,samplers.slice(503,505));
  assert.equal(item.choicePage.nextOffset,505);
  assert.equal((await raw("get_workflow",{workflowId:id,includePromptGraph:true,parameterView:{}})).isError,true);
  assert.equal((await call("get_workflow",{workflowId:id,liveChoices:false})).notes,secret);
  assert.equal(m.posts.length,0);
});

test("Studio snapshot advertises bounded editor access and omits the big row before detail is requested", async t=>{
  const {m,open}=await fixture(t);const {call}=await open();
  const huge="sensitive-template-note-"+("n".repeat(12000));
  const {workflow}=await call("import_workflow",{name:"Large native row",workflowJson:graph,notes:huge,autoValidate:false});
  for(const tool of ["ui_state","snapshot"]){
    const snap=await call(tool,{jobLimit:1,assetLimit:1});
    const row=snap.workflows.find(w=>w.id===workflow.id);
    assert.equal(row.lazyDetails,true);assert.equal(row.editorPaging,true);
    assert.equal(row.parameterCount,workflow.params.length);
    assert.deepEqual(row.params,[]);assert.equal(JSON.stringify(row).includes("sensitive-template-note-"),false);
  }
  assert.equal(m.posts.length,0);
});
