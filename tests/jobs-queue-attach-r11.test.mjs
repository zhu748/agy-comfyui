import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { PluginStore } from "../src/store/store.ts";
import { PNG } from "./scoped/engine/mock.mjs";

const root=fileURLToPath(new URL("..",import.meta.url));
const shared="prompt-same-both-devices";
const other="prompt-different-item";
const historyId="prompt-history-only";
const archiveId="prompt-history-archive";
const legacyId="prompt-legacy-unknown-source";
const owner="receipt-origin-studio";
const receiptPattern=/^qar1\.[0-9a-f]{64}$/;
const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);

async function device(t,label) {
  const requests = [];
  const pending=[shared,other,legacyId].map((id,i)=>[i,id,{n:{class_type:"TextNode",inputs:{text:"private graph "+label}}},{client_id:"device-"+label}]);
  const history={
    [historyId]: {prompt:[1,historyId,{}, {client_id:"device-"+label}],
      status:{status_str:"success",completed:true},outputs:{out:{text:"history from "+label}}},
    [archiveId]: {prompt:[1,archiveId,{}, {client_id:"device-"+label}],
      status:{status_str:"success",completed:true},outputs:{out:{images:[{filename:"result.png",type:"output",subfolder:""}]}}},
  };
  let block;
  const server=createServer(async(req,res)=>{
    const route=new URL(req.url,"http://127.0.0.1").pathname;
    requests.push(`${req.method} ${route}`);
    if(block?.route===route) {
      const gate=block;
      block=undefined;
      res.once("close",gate.closed.resolve);
      gate.entered.resolve();
      await gate.release.promise;
    }
    const json=(value,status=200)=>{
      res.writeHead(status,{"content-type":"application/json"});res.end(JSON.stringify(value));
    };
    if(route==="/system_stats")return json({system:{comfyui_version:"fixture"},devices:[]});
    if(route==="/queue")return json({queue_running:[],queue_pending:pending});
    if(route==="/history")return json(history);
    if(route==="/view"){
      res.writeHead(200,{"content-type":"image/png","content-length":PNG.length});
      return res.end(PNG);
    }
    if(route.startsWith("/history/")){
      const pid=route.slice("/history/".length);
      return json(Object.hasOwn(history,pid)?{[pid]:history[pid]}:{});
    }
    return json({},404);
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const gates=[];
  t.after(async()=>{
    for(const gate of gates)gate.release.resolve();
    const closing=new Promise(resolve=>server.close(resolve));
    server.closeAllConnections();
    await closing;
  });
  return {
    endpoint:`http://127.0.0.1:${server.address().port}`,
    reads:()=>requests.filter(r=>r==="GET /queue" || r.startsWith("GET /history")),
    writes:()=>requests.filter(r=>r.startsWith("POST ")),
    hold(route){
      block={route,entered:Promise.withResolvers(),release:Promise.withResolvers(),closed:Promise.withResolvers()};
      const gate=block;gates.push(gate);
      return {started:gate.entered.promise,finish:gate.release.resolve,closed:gate.closed.promise};
    },
  };
}

async function fixture(t) {
  process.env.AGY_COMFYUI_NO_POINTER="1";
  const a=await device(t,"A"),b=await device(t,"B");
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"agy-queue-attach-r11-"));
  const dataDir=path.join(home,"native");
  const store=new PluginStore(dataDir);
  store.updateSettings({comfyUrl:a.endpoint,autoDetect:false});
  const clients=[];
  t.after(async()=>{for(const c of clients)await c.close();fs.rmSync(home,{recursive:true,force:true});});
  async function start() {
    const client=new Client({name:"queue receipt R11",version:"1"});
    clients.push(client);
    const transport=new StdioClientTransport({command:process.execPath,
      args:["--import","tsx",path.join(root,"src","mcp","server.ts")],cwd:root,stderr:"pipe",
      env:{HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,"legacy"),AGY_COMFYUI_DATA_DIR:dataDir,
        AGY_COMFYUI_NATIVE_HOST:"1",AGY_COMFYUI_NO_POINTER:"1",AGY_COMFYUI_PREFLIGHT:"1"}});
    transport.stderr?.resume();
    await client.connect(transport);
    const raw=(name,args,scope=owner,options={})=>client.callTool({name:"comfyui_"+name,arguments:args,
      ...(scope===null?{}:{_meta:{"antigravity.google/root_conversation_id":scope}})},undefined,{timeout:5000,...options});
    const call=async(name,args,scope=owner)=>{const result=await raw(name,args,scope);
      assert.ok(!result.isError,result.content[0]?.text);return unpack(result);};
    return {raw,call,client,connect:(endpoint)=>call("connect",{url:endpoint,autoDetect:false})};
  }
  const jobs=()=>{store.syncIfModifiedExternally();return store.listJobs();};
  return {a,b,store,start,jobs};
}

function stale(result) {
  assert.equal(result.isError,true);
  const value=unpack(result);
  assert.equal(value.code,"QUEUE_ATTACH_RECEIPT_STALE");
  assert.equal(value.attached,false);
  assert.equal(value.job,undefined);
  assert.equal(value.jobId,undefined);
}

test("real stdio receipts reject the same prompt ID on another device, including switch-away-and-back", {timeout:16000}, async t=>{
  const f=await fixture(t), c=await f.start();
  const observed=await c.call("get_queue",{includeHistory:false});
  const proof=observed.pending.find(row=>row.promptId===shared).attachReceipt;
  assert.match(proof,receiptPattern);
  assert.ok(!JSON.stringify(observed).includes("private graph"));

  await c.connect(f.b.endpoint);
  const beforeB=f.b.reads();
  stale(await c.raw("attach_job",{promptId:shared,attachReceipt:proof}));
  assert.deepEqual(f.b.reads(),beforeB,"do not consult the newly selected device for a stale receipt");
  assert.deepEqual(f.jobs(),[]);

  const b=await c.call("get_queue",{includeHistory:false});
  const bProof=b.pending.find(row=>row.promptId===shared).attachReceipt;
  assert.match(bProof,receiptPattern);
  const created=await c.call("attach_job",{promptId:shared,attachReceipt:bProof,name:"explicitly selected B"});
  assert.equal(created.job.workflowName,"explicitly selected B");
  assert.equal(f.jobs().find(j=>j.promptId===shared).comfyUrl,f.b.endpoint);

  await c.connect(f.a.endpoint);
  const beforeA=f.a.reads();
  stale(await c.raw("attach_job",{promptId:shared,attachReceipt:proof}));
  assert.deepEqual(f.a.reads(),beforeA,"the previous A receipt is stale even after returning to A");
  const manual=await c.call("attach_job",{promptId:shared,name:"manual on A"});
  assert.notEqual(manual.job.id,created.job.id);
  assert.equal((await c.call("attach_job",{promptId:shared})).job.id,manual.job.id);
  assert.equal(f.jobs().length,2);
  assert.deepEqual(f.a.writes(),[]);
  assert.deepEqual(f.b.writes(),[]);
});

test("queue proof binds exact prompt/context/runtime; anonymous views cannot mint a receipt", {timeout:16000}, async t=>{
  const f=await fixture(t), c=await f.start();
  const snapshot=await c.call("get_queue",{includeHistory:false});
  const proof=snapshot.pending.find(r=>r.promptId===shared).attachReceipt;
  assert.match(proof,receiptPattern);
  const before=f.a.reads();
  stale(await c.raw("attach_job",{promptId:other,attachReceipt:proof}));
  stale(await c.raw("attach_job",{promptId:shared,attachReceipt:proof},"different-authorized-owner"));
  stale(await c.raw("attach_job",{promptId:shared,attachReceipt:"not-a-proof"}));
  assert.deepEqual(f.a.reads(),before);
  assert.equal((await c.call("get_queue",{includeHistory:false},null)).pending.find(r=>r.promptId===shared).attachReceipt,undefined);
  await c.client.close();
  const restarted=await f.start();
  const afterRestart=f.a.reads();
  stale(await restarted.raw("attach_job",{promptId:shared,attachReceipt:proof}));
  assert.deepEqual(f.a.reads(),afterRestart);
  assert.deepEqual(f.jobs(),[]);
});

test("device switch while awaited exact history is open never links a different device row", {timeout:16000}, async t=>{
  const f=await fixture(t), c=await f.start();
  const snapshot=await c.call("get_queue",{includeHistory:true});
  const proof=snapshot.history.find(r=>r.promptId===historyId).attachReceipt;
  assert.match(proof,receiptPattern);
  const gate=f.a.hold("/history/"+historyId);
  const attaching=c.raw("attach_job",{promptId:historyId,attachReceipt:proof});
  await gate.started;
  await c.connect(f.b.endpoint);
  gate.finish();
  stale(await attaching);
  assert.deepEqual(f.jobs(),[]);
  assert.deepEqual(f.b.reads(),[]);
  const onB=await c.call("get_queue",{includeHistory:true});
  const checkpoint=f.b.reads().length;
  const chosen=await c.call("attach_job",{promptId:historyId,attachReceipt:onB.history.find(r=>r.promptId===historyId).attachReceipt});
  assert.equal(chosen.job.status,"completed");
  const [stored]=f.jobs();
  assert.equal(stored.comfyUrl,f.b.endpoint);
  assert.equal(stored.textOutputs[0].text,"history from B");
  assert.deepEqual(f.b.reads().slice(checkpoint),["GET /queue","GET /history/"+historyId],
    "association reuses its already verified exact history instead of querying twice");
});

test("device switch during post-commit archival reports the already-owned original association", {timeout:16000}, async t=>{
  const f=await fixture(t), c=await f.start();
  const snapshot=await c.call("get_queue",{includeHistory:true});
  const proof=snapshot.history.find(r=>r.promptId===archiveId).attachReceipt;
  assert.match(proof,receiptPattern);
  const gate=f.a.hold("/view");
  const attaching=c.raw("attach_job",{promptId:archiveId,attachReceipt:proof});
  await gate.started;
  const [committed]=f.jobs();
  assert.equal(committed.promptId,archiveId);
  assert.equal(committed.comfyUrl,f.a.endpoint);
  await c.connect(f.b.endpoint);
  gate.finish();
  const reply=await attaching;
  assert.equal(reply.isError,true);
  const result=unpack(reply);
  assert.equal(result.code,"QUEUE_ATTACH_READBACK_CHANGED");
  assert.equal(result.attached,true);
  assert.equal(result.jobId,committed.id);
  assert.equal(result.job,undefined,"do not serialize stale result data");
  assert.equal(f.jobs().length,1);
  assert.deepEqual(f.b.reads(),[]);
});

test("legacy rows whose endpoint was inferred cannot become a visible device mapping or attach receipt", {timeout:16000}, async t=>{
  const f=await fixture(t), c=await f.start();
  const known=await c.call("attach_job",{promptId:other,name:"real local record"});
  const seed=f.jobs().find(j=>j.id===known.job.id);
  f.store.saveJob({...seed,id:"old-local",promptId:legacyId,comfyUrl:undefined,status:"completed"});
  // Reload when saving an unrelated setting; the inference marker must survive
  // the now-materialized fallback URL and a later store recreation.
  f.store.updateSettings({});
  const reopened=new PluginStore(f.store.paths.dataDir).getJob("old-local");
  assert.equal(reopened.comfyUrl,f.a.endpoint);
  assert.equal(reopened.comfyEndpointInferred,true);
  const {pending}=await c.call("get_queue",{includeHistory:false});
  const legacy=pending.find(r=>r.promptId===legacyId);
  assert.equal(legacy.knownJobId,undefined);
  assert.equal(legacy.attachReceipt,undefined);
  assert.equal(pending.find(r=>r.promptId===other).knownJobId,known.job.id);
  assert.match(pending.find(r=>r.promptId===shared).attachReceipt,receiptPattern);
});

test("manual exact prompt IDs pin the reviewed device and refuse an in-flight reselection", {timeout:16000}, async t=>{
  const f=await fixture(t), c=await f.start();
  const schema=(await c.client.listTools()).tools.find(tool=>tool.name==="comfyui_attach_job");
  assert.ok(schema.inputSchema.properties.expectedComfyUrl);
  await c.connect(f.b.endpoint);
  const beforeB=f.b.reads().slice();
  const wrong=await c.raw("attach_job",{promptId:shared,expectedComfyUrl:f.a.endpoint});
  assert.equal(wrong.isError,true);
  assert.equal(unpack(wrong).code,"COMFY_ENDPOINT_MISMATCH");
  assert.equal(unpack(wrong).attached,false);
  assert.deepEqual(f.b.reads(),beforeB);

  await c.connect(f.a.endpoint);
  const gate=f.a.hold("/history/"+historyId);
  const pending=c.raw("attach_job",{promptId:historyId,expectedComfyUrl:f.a.endpoint});
  await gate.started;
  await c.connect(f.b.endpoint);
  gate.finish();
  const raced=await pending;
  assert.equal(raced.isError,true);
  assert.equal(unpack(raced).code,"QUEUE_ATTACH_DEVICE_CHANGED");
  assert.equal(unpack(raced).attached,false);
  assert.deepEqual(f.jobs(),[]);
  const ok=await c.call("attach_job",{promptId:historyId,expectedComfyUrl:f.b.endpoint});
  assert.equal(ok.job.promptId,historyId);
  assert.equal(f.jobs()[0].comfyUrl,f.b.endpoint);
  assert.deepEqual([...f.a.writes(),...f.b.writes()],[]);
});

test("canceling a native stdio attachment aborts its in-flight queue or exact-history read", {timeout:16000}, async t=>{
  const f=await fixture(t), c=await f.start();
  const seeded=await c.call("attach_job",{promptId:other});
  assert.equal(seeded.job.promptId,other);
  const cases=[["/queue",shared],["/history/"+historyId,historyId],["/history/"+other,other]];
  for(const [route,id] of cases){
    const gate=f.a.hold(route);
    const ctrl=new AbortController();
    const requested=c.raw("attach_job",{promptId:id},owner,{signal:ctrl.signal});
    const canceled=assert.rejects(requested,/cancel attachment/);
    await gate.started;
    ctrl.abort(new Error("cancel attachment"));
    await canceled;
    let deadline;
    try {
      await Promise.race([
        gate.closed,
        new Promise((_,reject)=>{deadline=setTimeout(()=>reject(Error("abandoned device read stayed open: "+route)),1500);}),
      ]);
    } finally {
      clearTimeout(deadline);
      gate.finish();
    }
    assert.deepEqual(f.jobs().map(job=>job.id),[seeded.job.id]);
  }
  assert.deepEqual(f.a.writes(),[]);
});
