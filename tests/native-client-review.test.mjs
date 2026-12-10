import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ComfyClient, ComfyResponseTooLargeError, UserDataSaveUnconfirmedError } from "../src/comfyui/client.ts";
import { ComfyWsMonitor } from "../src/comfyui/ws-monitor.ts";
import { JobManager } from "../src/jobs/job-manager.ts";
import { PluginStore } from "../src/store/store.ts";
import { createComfyMcpRuntime } from "../src/mcp/server.ts";
import { descriptor, mock, PNG, until } from "./scoped/engine/mock.mjs";

const devUrl = "http://127.0.0.1:8188";
const tmpStore = (t) => {
  process.env.AGY_COMFYUI_NO_POINTER = "1";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-native-review-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new PluginStore(dir);
};

test("native ComfyUI consumes recursive v2 workflow listing in one request", async () => {
  const client = new ComfyClient(devUrl);
  const routes = [];
  client.requestRaw = async (url) => {
    routes.push(url);
    return Response.json([
      { type: "directory", path: "workflows/folder" },
      { type: "directory", path: "workflows/folder/dots" },
      { type: "file", path: "workflows/folder/dots/样例.json" },
      { type: "file", path: "workflows/top.json" },
      { type: "file", path: "workflows/top.json" },
      { type: "file", path: "workflows/notes.txt" },
      { type: "directory", path: "workflows/archive.json" },
      null,
    ]);
  };
  assert.deepEqual(await client.listUserDataWorkflows(), ["folder/dots/样例.json", "top.json"]);
  assert.deepEqual(routes, ["/api/v2/userdata?path=workflows"]);
});

test("older ComfyUI gets a recursive v1 workflow listing with the same cap", async () => {
  const client = new ComfyClient(devUrl);
  const routes = [];
  client.requestRaw = async (url) => {
    routes.push(url);
    return routes.length === 1
      ? new Response(null, { status: 404 })
      : Response.json(Array.from({ length: 250 }, (_, i) => `nested/${i}.json`));
  };
  const files = await client.listUserDataWorkflows();
  assert.equal(files.length, 200);
  assert.equal(files[0], "nested/0.json");
  assert.deepEqual(routes, ["/api/v2/userdata?path=workflows", "/api/userdata?dir=workflows&recurse=true"]);
});

test("workflow listing and file reading enforce their byte budgets before buffering", async () => {
  const client = new ComfyClient(devUrl);
  let calls = 0;
  client.requestRaw = async () => {
    calls += 1;
    return new Response("{}", { headers: { "content-length": String(33 * 1024 * 1024) } });
  };
  await assert.rejects(client.listUserDataWorkflows(), ComfyResponseTooLargeError);
  assert.equal(calls, 1);
  await assert.rejects(client.getUserDataFile("workflows/example.json"), ComfyResponseTooLargeError);
  assert.equal(calls, 2);
});

test("userdata save requires the device to acknowledge the exact destination", async () => {
  const client = new ComfyClient(devUrl);
  const path = "workflows/sub/sample.JSON";
  const responses = [
    Response.json("workflows\\sub\\sample.JSON"),
    Response.json("workflows/sub/another.JSON"),
    new Response(null, { status: 204 }),
    new Response("internal error", { status: 500 }),
    new Response("already exists", { status: 409 }),
  ];
  client.requestRaw = async (route, init) => {
    assert.equal(route, "/api/userdata/" + encodeURIComponent(path) + "?overwrite=false");
    assert.equal(init.method, "POST");
    return responses.shift();
  };
  const save = () => client.saveUserDataFile("sub/sample.JSON", "{}", { overwrite: false });
  assert.equal(await save(), path);
  for (const status of [200, 204, 500])
    await assert.rejects(save, error => error instanceof UserDataSaveUnconfirmedError &&
      error.targetPath === path && error.status === status);
  await assert.rejects(save, /HTTP 409/);
  assert.equal(responses.length, 0);
});

test("prompt send fence runs after route negotiation and prevents late admissions", async (t) => {
  const device = await mock();
  t.after(() => device.stop());
  const client = new ComfyClient(device.base);
  const stats = client.getSystemStats.bind(client);
  let stillAdmitted = true;
  client.getSystemStats = async (...args) => {
    const result = await stats(...args);
    stillAdmitted = false;
    return result;
  };
  await assert.rejects(client.queuePrompt({}, {
    clientId: "test",
    beforeDispatch() {
      if (!stillAdmitted) throw Error("Admission withdrawn");
    },
  }), /Admission withdrawn/);
  assert.equal(device.wirePrompts.length, 0);
});

test("independent catalog reads reuse the newest submission evidence until the device selection changes", async (t) => {
  const device = await mock();
  t.after(() => device.stop());
  const client = new ComfyClient(device.base);
  const [first, second] = await Promise.all([client.getObjectInfo(), client.getObjectInfo()]);
  assert.notStrictEqual(first, second);
  assert.strictEqual(await client.catalogForSubmit(first), second);
  client.setEndpoint(devUrl === device.base ? "http://127.0.0.1:8189" : devUrl);
  client.setEndpoint(device.base);
  assert.notStrictEqual(await client.catalogForSubmit(first), first);
  assert.equal(device.requests.filter(route => route === "GET /object_info").length, 3);
});

const smoke = {
  "1": {class_type: "EmptyImage", inputs: {width: 64, height: 64}},
  "2": {class_type: "SaveImage", inputs: {images: ["1", 0], filename_prefix: "review"}},
};

async function toolFixture(t, options = {}) {
  const objectInfo = {
    EmptyImage: {input:{required:{width:["INT"],height:["INT"]}},output:["IMAGE"],python_module:"nodes"},
    SaveImage: {input:{required:{images:["IMAGE"],filename_prefix:["STRING"]}},output:[],output_node:true,python_module:"nodes"},
  };
  const device = await mock({ objectInfo, ...options });
  const runtime = createComfyMcpRuntime({ dataDir: tmpStore(t).paths.dataDir });
  const client = new Client({ name: "native-controls-review", version: "1" });
  const [local, server] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await runtime.shutdown(); await device.stop(); });
  await runtime.server.connect(server);
  await client.connect(local);
  const raw = (name, args) => client.callTool({ name: `comfyui_${name}`, arguments: args });
  const unpack = result => result.structuredContent ?? JSON.parse(result.content[0].text);
  const call = async (name, args) => {
    const result = await raw(name,args);
    assert.ok(!result.isError, result.content[0]?.text);
    return unpack(result);
  };
  await call("connect", { url: device.base, autoDetect: false });
  return {call, raw, unpack, device, runtime, objectInfo};
}

test("a failed connection probe preserves the selected device and its existing monitor", async t => {
  const { call, raw, unpack, device, runtime } = await toolFixture(t);
  const unreachable = await mock({ failStats: true });
  t.after(() => unreachable.stop());
  await runtime.ws.ready();
  const firstSocket = device.sockets.get(runtime.ws.getClientId());
  const failed = await raw("connect", { url: unreachable.base, autoDetect: true });
  const receipt = unpack(failed);
  assert.equal(failed.isError, true);
  assert.equal(receipt.code, "COMFY_CONNECT_FAILED");
  assert.equal(receipt.attemptedUrl, unreachable.base);
  assert.equal(receipt.url, device.base);
  assert.equal((await call("system_info", {})).url, device.base);
  const { settings, activeComfyUrl } = await call("get_settings", {});
  assert.equal(settings.comfyUrl, device.base);
  assert.equal(settings.autoDetect, false);
  assert.equal(activeComfyUrl, device.base);
  assert.equal(device.sockets.get(runtime.ws.getClientId()), firstSocket);
  assert.equal(unreachable.wsCount, 0);
});

test("native validation, run and controls honor the reviewed device, while replay can recover across a switch", async t => {
  const { call, raw, unpack, device, runtime, objectInfo } = await toolFixture(t);
  const next = await mock({ objectInfo });
  t.after(() => next.stop());
  const { workflow } = await call("import_workflow", { workflowJson: smoke, name: "Pinned device" });
  const request = {
    workflowId: workflow.id, expectedWorkflowUpdatedAt: workflow.updatedAt, expectedComfyUrl: device.base,
  };
  const plan = await call("validate_workflow", { ...request, includePlan: true });
  assert.equal(plan.valid, true);
  assert.equal(plan.executionPlan.comfyUrl, device.base);
  const run = { ...request, mode: "async", idempotencyKey: "accepted-on-first-device" };
  const accepted = await call("run_workflow", run);
  assert.equal(accepted.submitted, true);

  // A preference edited by another process does not identify this runtime's
  // selected connection or the source of the telemetry it returns.
  runtime.store.updateSettings({ comfyUrl: next.base });
  const snapshot = await call("ui_state", {});
  assert.equal(snapshot.settings.comfyUrl, next.base);
  assert.equal(snapshot.activeComfyUrl, device.base);
  assert.equal(snapshot.systemStats.system.os, "mock");

  await call("connect", { url: next.base, autoDetect: false });
  for (const [tool, args] of [
    ["validate_workflow", { ...request, includePlan: true }],
    ["run_workflow", { ...run, idempotencyKey: "fresh-stale-device" }],
    ["ui_workflow_action", { ...request, action: "run", idempotencyKey: "fresh-stale-studio" }],
    ["control", { expectedComfyUrl: device.base, action: "free_memory_only" }],
    ["ui_job_action", { expectedComfyUrl: device.base, action: "clear_pending_queue", confirm: true }],
  ]) {
    const refused = await raw(tool, args);
    assert.equal(refused.isError, true);
    assert.equal(unpack(refused).code, "COMFY_ENDPOINT_MISMATCH");
    assert.equal(unpack(refused).submitted, false);
  }
  assert.equal((await call("find_submission", { idempotencyKey: "fresh-stale-device" })).found, false);
  assert.equal((await call("run_workflow", run)).job.id, accepted.job.id);
  assert.equal(device.wirePrompts.length, 1);
  assert.ok(next.requests.every(route => !route.startsWith("POST ")));
});

test("API userdata export includes saved edits and guards revision and overwrite", async (t) => {
  const userData = new Map();
  const { call, raw, unpack } = await toolFixture(t, { userData });
  const {workflow} = await call("import_workflow", {workflowJson:smoke,name:"Export test"});
  const {workflow: updated} = await call("update_workflow", {workflowId:workflow.id,params:{"1.width":96}});
  const options = {action:"save_userdata_workflow",workflowId:workflow.id,format:"api",confirm:true};
  const stale = await raw("control", {...options,expectedWorkflowUpdatedAt:workflow.updatedAt});
  assert.equal(unpack(stale).code,"WORKFLOW_REVISION_MISMATCH");
  assert.equal(userData.size,0);
  const exported = await call("control", {...options,expectedWorkflowUpdatedAt:updated.updatedAt});
  assert.equal(exported.format,"api");
  assert.equal(userData.get(exported.savedPath)[1].inputs.width,96);
  const existing = await raw("control", options);
  assert.equal(existing.isError,true);
  assert.match(existing.content[0].text,/HTTP 409/);
  const original = await call("control", {...options,format:"original"});
  assert.equal(userData.get(original.savedPath)[1].inputs.width,64);
});

test("userdata sync reports skipped, invalid and imported files through the same Studio and MCP paths", async (t) => {
  const userData = new Map([
    ["workflows/folder/good.json", smoke],
    ["workflows/bad.json", { wrong: true }],
  ]);
  const { call } = await toolFixture(t, { userData });
  const first = await call("control", {action:"sync_userdata_workflows"});
  assert.equal(first.ok,false);
  assert.equal(first.found,2);
  assert.equal(first.imported[0].file,"folder/good.json");
  assert.deepEqual(first.failed,["bad.json"]);
  const again = await call("ui_workflow_action", {action:"sync_all_comfy_userdata"});
  assert.equal(again.importedCount,0);
  assert.deepEqual(again.skipped,["folder/good.json"]);
  assert.deepEqual(again.failed,["bad.json"]);
});

test("interrupted batch retains known jobs and cannot switch to a second device", async (t) => {
  const { call, device, runtime } = await toolFixture(t);
  const original = runtime.jobManager.submitWorkflow.bind(runtime.jobManager);
  runtime.jobManager.submitWorkflow = async options => {
    const result = await original(options);
    runtime.client.setEndpoint("http://127.0.0.1:1");
    return result;
  };
  const args = { workflowJson: smoke, batchCount: 3, mode: "async", idempotencyKey: "batch-changed-device" };
  const result = await call("run_workflow",args);
  assert.equal(result.code,"BATCH_DISPATCH_INTERRUPTED");
  assert.equal(result.submitted,true);
  assert.equal(result.failedBatchIndex,1);
  assert.equal(result.remainingUnattempted,1);
  assert.equal(result.jobs.length,1);
  assert.equal(result.jobs[0].id,result.jobIds[0]);
  const replay = await call("run_workflow",args);
  assert.equal(replay.replayed,true);
  assert.deepEqual(replay.jobIds,result.jobIds);
  assert.equal(device.posts.length,1);
});

test("a lost prompt acknowledgement stops a batch with an exact recovery key", async t => {
  const { call, device } = await toolFixture(t, {
    onSubmit(server, id, _data, _req, res) {
      if (server.posts.length === 2) res.destroy();
    },
  });
  const args = { workflowJson: smoke, batchCount: 4, mode: "async", idempotencyKey: "lost-batch-ack" };
  const result = await call("run_workflow", args);
  assert.equal(result.code, "BATCH_DISPATCH_INTERRUPTED");
  assert.equal(result.failedBatchIndex, 1);
  assert.equal(result.remainingUnattempted, 2);
  assert.equal(result.submitted, true);
  assert.equal(result.pendingConfirmation, true);
  assert.equal(result.jobs[1].submissionStatus, "unconfirmed");
  assert.equal(result.jobIds.length, 4);
  assert.deepEqual((await call("run_workflow", args)).jobIds, result.jobIds);
  const found = await call("find_submission", { idempotencyKey: args.idempotencyKey });
  assert.deepEqual(found.entries.slice(2).map(row => row.submissionStatus), ["reservation_only", "reservation_only"]);
  assert.equal(device.wirePrompts.length, 2);
});

test("native jobs keep waiting when success history is incomplete or contradicts observed media", async t => {
  const { call, device, runtime } = await toolFixture(t);
  const { job } = await call("run_workflow", { workflowJson: smoke, mode: "async" });
  const output = { images: [descriptor("confirmed-native.png")] };
  const status = { status_str: "success", completed: true };
  device.media.set("confirmed-native.png", PNG);
  device.event(job.promptId, "executed", { node: "2", output });
  await until(() => runtime.store.getJob(job.id)?.observedMediaNodes?.includes("2"));

  for (const fragment of [{}, { outputs: [] }, { outputs: { 2: null } }, { outputs: {} }]) {
    device.history.set(job.promptId, { status, ...fragment });
    const read = await call("get_job", { jobId: job.id, reconcile: true });
    assert.notEqual(read.job.status, "completed");
  }
  const waiting = call("wait_job", { jobId: job.id, timeoutSec: 3 });
  device.finish(job.promptId, { outputs: { 2: output }, notify: false });
  const { job: done } = await waiting;
  assert.equal(done.status, "completed");
  assert.equal((await call("get_outputs", { jobId: job.id, includeImageBlocks: false })).assets[0].filename,
    "confirmed-native.png");
  assert.equal(device.wirePrompts.length, 1);
});

test("retry reuses its verified catalog, records lineage and retains its key if dispatch is interrupted", async (t) => {
  const {call,raw,unpack,device,runtime} = await toolFixture(t,{
    onSubmit(server,id) { server.finish(id,{outputs:{}}); },
  });
  const {job:source} = await call("run_workflow",{workflowJson:smoke,mode:"async"});
  assert.equal((await call("wait_job",{jobId:source.id,timeoutSec:2})).job.status,"completed");
  const before = device.requests.filter(route=>route==="GET /object_info").length;
  const {job:retry} = await call("retry_job",{jobId:source.id,idempotencyKey:"successful-retry"});
  assert.equal(device.requests.filter(route=>route==="GET /object_info").length,before+1);
  assert.equal(retry.requeuedFromJobId,source.id);
  const send = runtime.client.queuePrompt.bind(runtime.client);
  runtime.client.queuePrompt = (...args) => {
    runtime.client.setEndpoint("http://127.0.0.1:1");
    runtime.client.setEndpoint(device.base);
    return send(...args);
  };
  const args = {jobId:source.id,idempotencyKey:"interrupted-retry"};
  const stopped = await raw("retry_job",args);
  assert.equal(stopped.isError,true);
  const result = unpack(stopped);
  assert.equal(result.code,"RETRY_DISPATCH_INTERRUPTED");
  assert.equal(result.reservationRetained,true);
  assert.deepEqual((await call("retry_job",args)).jobIds,result.jobIds);
  assert.equal(device.posts.length,2);
});

test("legacy ID job retains bounded WebSocket diagnostics received before HTTP acknowledgment", async (t) => {
  const store = tmpStore(t);
  const graph = {
    a: { class_type: "EmptyImage", inputs: { width: 64, height: 64, batch_size: 1, color: 1 } },
    b: { class_type: "SaveImage", inputs: { images: ["a", 0], filename_prefix: "review" } },
  };
  const message = "Failed early: " + "x".repeat(1800);
  let received;
  const m = await mock({
    legacyIds: true,
    objectInfo: {
      EmptyImage: {
        output: ["IMAGE"],
        input: { required: { width: ["INT"], height: ["INT"], batch_size: ["INT"], color: ["INT"] } },
        python_module: "nodes",
      },
      SaveImage: {
        output_node: true, output: [],
        input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } },
        python_module: "nodes",
      },
    },
    async onSubmit(s, id) {
      s.event(id, "execution_start");
      s.event(id, "execution_error", {
        node_id: "b",
        node_type: "SaveImage",
        exception_type: "RuntimeError",
        exception_message: message,
        traceback: ["debug trace not needed for early replay"],
      });
      await received;
      // The older backend can finish before history is visible to this process.
      s.queue.delete(id);
    },
  });
  const client = new ComfyClient(m.base);
  const ws = new ComfyWsMonitor({ httpUrl: m.base });
  const jm = new JobManager(store, client, ws);
  received = once(ws, "execution_error");
  t.after(async () => {
    ws.stop();
    await m.stop();
  });
  const job = await jm.submitWorkflow({
    prompt: graph, workflowName: "legacy early failure", mode: "async", noticePlan: null,
  });
  assert.equal(job.promptId, m.posts[0].id);
  assert.notEqual(job.promptId, m.posts[0].prompt_id);
  assert.equal(job.status, "failed");
  assert.equal(job.error.message, message.slice(0, 1600));
  assert.equal(job.error.nodeId, "b");
  assert.equal(job.error.nodeType, "SaveImage");
  assert.equal(job.error.exceptionType, "RuntimeError");
  assert.equal(job.error.traceback, undefined);
  assert.equal(m.posts.length, 1);
});

test("stale queue snapshot cannot adopt or mutate a job after endpoint switch away and back", async (t) => {
  const store = tmpStore(t);
  const client = new ComfyClient(devUrl);
  const jm = new JobManager(store, client, new EventEmitter());
  let posted = 0;
  const change = () => {
    client.setEndpoint("http://127.0.0.1:8189");
    client.setEndpoint(devUrl);
  };
  client.getQueue = async () => {
    change();
    return { queue_running: [[1, "native-job"]], queue_pending: [] };
  };
  client.getHistory = () => assert.fail("stale caller must not read history");
  client.clearPendingQueue = client.interruptActive = async () => { posted++; };
  await assert.rejects(jm.attachExternalJob("native-job", "test-scope"), /连接已切换/);
  await assert.rejects(jm.clearPendingQueue(), /no clear request was sent/);
  await assert.rejects(jm.interruptActive(), /no interrupt request was sent/);
  assert.equal(store.listJobs().length, 0);
  assert.equal(posted, 0);
});

test("progress clears stale queue position and does not borrow another node's identity", (t) => {
  const store = tmpStore(t);
  const client = new ComfyClient(devUrl);
  const ws = new EventEmitter();
  const jm = new JobManager(store, client, ws);
  store.saveJob({
    id: "local", comfyUrl: devUrl, promptId: "native-job", clientId: "client",
    createdAt: new Date().toISOString(), status: "queued", mode: "async",
    workflowName: "review", outputs: [],
    progress: {
      percent: null, isDeterminate: false, label: "queued", queuePosition: 3,
      currentNodeId: "old", currentNodeTitle: "Old node", currentNodeType: "OldClass",
    },
  });
  // A reconnected monitor may first see a progress message, not execution_start.
  ws.emit("progress", { promptId: "native-job", nodeId: "new", value: 1, max: 4 });
  const state = store.getJob("local");
  assert.equal(state.status, "running");
  assert.equal(state.progress.queuePosition, 0);
  assert.equal(state.progress.currentNodeTitle, "Node #new");
  assert.equal(state.progress.currentNodeType, undefined);

  ws.emit("progress", { promptId: "external-a", nodeId: "node-a", value: 1, max: 4 });
  ws.emit("progress", { promptId: "external-b", value: 1, max: 4 });
  assert.equal(jm.getExternalExecution()?.promptId, "external-b");
  assert.equal(jm.getExternalExecution()?.currentNodeId, undefined);
});

test("exact unresolved recovery requested during an ordinary queue refresh is coalesced, not dropped", async (t) => {
  const store = tmpStore(t);
  const client = new ComfyClient(devUrl);
  const jm = new JobManager(store, client, new EventEmitter());
  const job = (id, status) => ({
    id, comfyUrl: devUrl, promptId: `prompt-${id}`, clientId: "client",
    createdAt: new Date().toISOString(), status, mode: "async",
    workflowName: "recovery", outputs: [],
    progress: { percent: null, isDeterminate: false, label: status },
  });
  store.saveJob(job("active", "queued"));
  store.saveJob(job("needs-proof", "unresolved"));
  const pending = { queue_running: [], queue_pending: [[1, "prompt-active"]] };
  let releaseQueue;
  let queueCalls = 0;
  client.getQueue = async () => {
    if (++queueCalls === 1) return new Promise(resolve => { releaseQueue = resolve; });
    return pending;
  };
  const historyReads = [];
  client.getHistory = async (promptId) => {
    historyReads.push(promptId);
    return {
      [promptId]: {
        status: { status_str: "success", completed: true },
        outputs: { one: { text: ["late output"] } },
      },
    };
  };
  client.queuePrompt = () => assert.fail("reconciliation must never send a prompt");
  const regular = jm.reconcileActiveJobs();
  const first = jm.reconcileActiveJobs({ includeUnresolved: true });
  const second = jm.reconcileActiveJobs({ includeUnresolved: true });
  assert.deepEqual(historyReads, []);
  releaseQueue(pending);
  await Promise.all([regular, first, second]);
  assert.deepEqual(historyReads, ["prompt-needs-proof"]);
  assert.equal(store.getJob("needs-proof").status, "completed");
  assert.equal(store.getJob("active").status, "queued");
});

test("a reconnect on another device does not join the old device's recovery", {timeout:3000}, async (t) => {
  const store = tmpStore(t);
  const client = new ComfyClient(devUrl);
  const other = "http://127.0.0.1:8189";
  const jm = new JobManager(store, client, new EventEmitter());
  for (const [id, comfyUrl] of [["old", devUrl], ["new", other]]) {
    store.saveJob({id, comfyUrl, promptId:id, clientId:"client", status:"unresolved", mode:"async", outputs:[],
      createdAt:new Date().toISOString(),workflowName:id,progress:{percent:null,isDeterminate:false,label:"unresolved"}});
  }
  let releaseOld;
  const reads = [];
  client.getHistory = async id => {
    reads.push(id);
    if (id === "old") return new Promise(resolve => {releaseOld = resolve;});
    return {new:{status:{status_str:"success",completed:true},outputs:{}}};
  };
  client.queuePrompt = () => assert.fail("recovery cannot submit jobs");
  const old = jm.reconcileActiveJobs({includeUnresolved:true});
  try {
    client.setEndpoint(other);
    await jm.reconcileActiveJobs({includeUnresolved:true});
    assert.equal(store.getJob("new").status,"completed");
    assert.deepEqual(reads,["old","new"]);
  } finally {releaseOld?.({old:{status:{status_str:"success",completed:true},outputs:{}}});}
  await old;
  assert.equal(store.getJob("old").status,"unresolved");
});

test("device byte ranges verify the strong media version across equal-length replacements", async () => {
  const client = new ComfyClient(devUrl);
  let etag = '"revision-one"';
  const ref = {filename:"clip.webm",type:"output",subfolder:""};
  client.requestRaw = async (_route,options) => {
    const start = Number(/^bytes=(\d+)/.exec(options.headers.Range)[1]);
    return new Response(Buffer.from("abc"), {status:206, headers:{
      "content-range":`bytes ${start}-${start+2}/6`,etag,"content-type":"video/webm",
    }});
  };
  const first = await client.viewOutputRange(ref,0,3);
  assert.match(first.mediaRevision,/^[0-9a-f]{64}$/);
  const second = await client.viewOutputRange(ref,3,3,{mediaRevision:first.mediaRevision});
  assert.equal(second.mediaRevision,first.mediaRevision);
  etag = '"revision-two"';
  await assert.rejects(client.viewOutputRange(ref,3,3,{mediaRevision:first.mediaRevision}),/媒体版本已变化/);
});
