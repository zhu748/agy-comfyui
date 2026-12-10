import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { leadingPendingQueue, projectedQueueNumber, summarizeQueueGraph } from "../src/comfyui/queue-readback.ts";
import { PluginStore } from "../src/store/store.ts";

const legacyClasses = graph => [...new Set(
  Object.values(graph).map(n => n && typeof n.class_type==="string"?n.class_type:"").filter(Boolean),
)].slice(0,10);
const legacyPending = rows => [...rows].sort((a,b)=>Number(a[0]??0)-Number(b[0]??0)).slice(0,100);
// ComfyUI heapq compares complete tuples; these fixtures use ASCII prompt IDs.
const officialPending = rows => [...rows].sort((a,b)=>a[0]-b[0] || (a[1]<b[1]?-1:a[1]>b[1]?1:0)).slice(0,100);
const selection = rows => rows.map(row=>row[1]);

test("large graph retains exact key count and stable class sample, but reads only the needed values", t=>{
  let reads=0;
  const graph={};
  for(let i=0;i<25000;i++)Object.defineProperty(graph,String(i),{enumerable:true,get(){
    reads++;
    return {class_type:"Class"+i,get inputs(){assert.fail("never read prompt inputs");}};
  }});
  const baseline=legacyClasses(graph), before=reads;
  assert.equal(before,25000);
  reads=0;
  const summary=summarizeQueueGraph(graph);
  assert.deepEqual(summary,{nodeCount:25000,classTypes:baseline,classTypesSampled:true});
  assert.equal(reads,10);
  t.diagnostic(`Graph values read: former ${before}; bounded sample ${reads}; exact keys counted 25000.`);
  const exactly=Object.fromEntries(Array.from({length:10},(_,i)=>[i,{class_type:"Class"+i}]));
  assert.equal(summarizeQueueGraph(exactly).classTypesSampled,undefined);
});

test("oversize escaped class names are omitted, not returned as invented clipped names", ()=>{
  const summary=summarizeQueueGraph({
    0:{class_type:"KnownClass"}, 1:{class_type:"\u0000".repeat(80)},
    2:{class_type:"a".repeat(200)}, 3:{class_type:"KnownClass"}, 4:{class_type:"另一种节点"},
  });
  assert.deepEqual(summary,{nodeCount:5,classTypes:["KnownClass","另一种节点"],classTypesSampled:true});
});

test("bounded priority heap matches ComfyUI tuple order including ties while reading each priority once", t=>{
  let visits=0, seed=917431;
  const rows=Array.from({length:8000},(_,i)=>{
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    const priority=seed%79-40;
    const row=[priority,`row-${i}`];
    Object.defineProperty(row,0,{get(){visits++;return priority;}});
    return row;
  });
  const original=selection(rows);
  const baseline=selection(officialPending(rows)), before=visits;
  visits=0;
  const selected=leadingPendingQueue(rows);
  assert.equal(selected.malformedPriorities,false);
  assert.deepEqual(selection(selected.rows),baseline);
  assert.equal(visits,rows.length);
  assert.deepEqual(selection(rows),original);
  assert.ok(before>visits*5,`${before} versus ${visits}`);
  t.diagnostic(`Priority reads for 8,000 rows: former ${before}; bounded window ${visits}; same 100 IDs/order.`);
});

test("malformed priorities preserve the former fallback order without claiming verified ranking", ()=>{
  const rows=[[4,"first"],["unknown","bad"],[-1,"third"],[null,"missing"],[4,"last"]];
  const selected=leadingPendingQueue(rows);
  assert.deepEqual(selection(selected.rows),selection(legacyPending(rows)));
  assert.equal(selected.malformedPriorities,true);
  assert.equal(projectedQueueNumber(rows[1]),null);
  assert.equal(projectedQueueNumber(rows[3]),null);
});

test("the real stdio queue reports bounded coverage and keeps HTTP requests, ownership receipts and ordering", {timeout:12000}, async t=>{
  process.env.AGY_COMFYUI_NO_POINTER="1";
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"agy-queue-readback-r12-"));
  const dataDir=path.join(home,"native");
  const root=fileURLToPath(new URL("..",import.meta.url));
  const client=new Client({name:"bounded queue readback R12",version:"1"});
  const graph=Object.fromEntries(Array.from({length:125},(_,i)=>[i,{class_type:"Class"+i,inputs:{text:"private graph payload"}}]));
  const queue_running=Array.from({length:23},(_,i)=>[i,`running-prompt-${i}`,graph]);
  const queue_pending=Array.from({length:151},(_,i)=>[i%12===0?-4:i%9,`pending-prompt-${i}`,graph]);
  const requests=[];
  const server=createServer((req,res)=>{
    requests.push(`${req.method} ${req.url}`);
    const json=(value,status=200)=>{res.writeHead(status,{"content-type":"application/json"});res.end(JSON.stringify(value));};
    if(req.url==="/queue")return json({queue_running,queue_pending});
    if(req.url==="/system_stats")return json({
      system:{os:"test",argv:["sensitive launch argument"],ram_total:1024},
      devices:[{name:"cpu",type:"cpu",privatePaths:["sensitive path"]}],
    });
    if(req.url==="/features")return json({});
    if(req.url.startsWith("/history?"))return json({
      "history-first":{status:{status_str:"success",completed:true}},
      "history-second":{status:{status_str:"success",completed:true},outputs:{
        first:{files:[{filename:"sample.flac",type:"output"}]},
        second:{images:[{filename:"sample.flac",type:"output"}, {filename:"ignore.txt",type:"output"}]},
      }},
    }); // deliberately model a legacy server that ignores max_items
    return json({},404);
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(async()=>{
    await client.close();
    const closed=new Promise(resolve=>server.close(resolve));server.closeAllConnections();await closed;
    fs.rmSync(home,{recursive:true,force:true});
  });
  const endpoint=`http://127.0.0.1:${server.address().port}`;
  new PluginStore(dataDir).updateSettings({comfyUrl:endpoint,autoDetect:false});
  const transport=new StdioClientTransport({command:process.execPath,
    args:["--import","tsx",path.join(root,"src","mcp","server.ts")],cwd:root,stderr:"pipe",
    env:{HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,"legacy"),AGY_COMFYUI_DATA_DIR:dataDir,
      AGY_COMFYUI_NATIVE_HOST:"1",AGY_COMFYUI_NO_POINTER:"1",AGY_COMFYUI_PREFLIGHT:"1"}});
  transport.stderr?.resume();
  await client.connect(transport);
  async function read(args){
    const result=await client.callTool({name:"comfyui_get_queue",arguments:args,
      _meta:{"antigravity.google/root_conversation_id":"checked-queue-scope"}},undefined,{timeout:5000});
    assert.ok(!result.isError,result.content[0]?.text);
    return result.structuredContent??JSON.parse(result.content[0].text);
  }
  const out=await read({includeHistory:false});
  assert.deepEqual(requests,["GET /queue"]);
  assert.equal(out.runningCount,23);
  assert.equal(out.pendingCount,151);
  assert.equal(out.runningTruncated,true);
  assert.equal(out.pendingTruncated,true);
  assert.deepEqual(out.running.map(row=>row.promptId),selection(queue_running.slice(0,20)));
  assert.deepEqual(out.pending.map(row=>row.promptId),selection(officialPending(queue_pending)));
  for(const row of [...out.running,...out.pending]){
    assert.equal(row.nodeCount,125);
    assert.deepEqual(row.classTypes,legacyClasses(graph));
    assert.equal(row.classTypesSampled,true);
    assert.match(row.attachReceipt,/^qar1\.[0-9a-f]{64}$/);
  }
  assert.ok(!JSON.stringify(out).includes("private graph payload"));
  assert.equal(out.history,undefined);
  const history=await read({includeHistory:true,historyLimit:1});
  assert.equal(history.historyLimitReached,true);
  assert.equal(history.historyTruncated,true);
  assert.deepEqual(history.history.map(row=>row.promptId),["history-second"]);
  assert.equal(history.history[0].outputsCount,1);
  const exact=await read({includeHistory:true,historyLimit:2});
  assert.equal(exact.historyLimitReached,true);
  assert.equal(exact.historyTruncated,undefined,"equal to the requested cap is not proof of unseen history");
  assert.deepEqual([...requests].sort(),["GET /queue","GET /queue","GET /history?max_items=1","GET /queue","GET /history?max_items=2"].sort());
  const system = await client.callTool({name:"comfyui_system_info",arguments:{includeQueueDetails:true}});
  assert.ok(!system.isError,system.content[0]?.text);
  const info = system.structuredContent ?? JSON.parse(system.content[0].text);
  assert.deepEqual(info.systemStats,{system:{os:"test",ram_total:1024},devices:[{name:"cpu",type:"cpu"}]});
  assert.deepEqual(info.queueDetails.pending.map(row=>row.promptId),selection(officialPending(queue_pending).slice(0,50)));
});
