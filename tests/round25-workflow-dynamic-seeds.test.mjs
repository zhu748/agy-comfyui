import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { normalizeWorkflow, validateWorkflow } from "../src/scoped/library/graph.ts";
import { applyWorkflowParams, extractWorkflowParams } from "../src/workflows/params.ts";
import { deviceSeedRange, MAX_SEED, parseObjectInfoJson, parseWorkflowJson, wirePromptSeeds } from "../src/workflows/seed.ts";
import { mock } from "./scoped/engine/mock.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const seed = "18446744073709551614", maxSeed = "18446744073709551615";
const minSeed = "18446744073709551613", seedField = "sampling_mode.seed";
const fixtureJson = `{"1":{"class_type":"TextGenerateV2","inputs":{"sampling_mode":"on","sampling_mode.seed":${seed}}},
  "2":{"class_type":"SaveImage","inputs":{"images":["1",0],"filename_prefix":"demo"}}}`;
const catalog = parseObjectInfoJson(`{"TextGenerateV2":{"input":{"required":{"sampling_mode":["COMFY_DYNAMICCOMBO_V3",{"options":[
  {"key":"on","inputs":{"required":{"seed":["INT",{"min":${minSeed},"max":${maxSeed}}]}}},
  {"key":"tail","inputs":{"required":{"seed":["INT",{"min":23,"max":23}]}}},
  {"key":"off","inputs":{"required":{}}},
  {"key":"string","inputs":{"required":{"seed":["STRING",{}]}}}
]}]}},"output":["IMAGE"],"python_module":"comfy_extras.nodes_textgen"},
"SaveImage":{"input":{"required":{"images":["IMAGE"],"filename_prefix":["STRING"]}},"output":[],"output_node":true,"python_module":"nodes"}}`);
const options = {trustedClasses:["TextGenerateV2"]};

test("dotted UINT64 imports, guarded validation, exact raw wire, scope and another branch type", () => {
  const graph = normalizeWorkflow(fixtureJson);
  assert.equal(graph[1].inputs[seedField], seed);
  assert.deepEqual(deviceSeedRange(catalog, "TextGenerateV2", seedField, graph[1].inputs), {min: BigInt(minSeed), max:MAX_SEED});
  assert.equal(validateWorkflow(graph, catalog).valid, false, "catalog is not authority to trust a class");
  assert.equal(validateWorkflow(graph, catalog, options).valid, true);
  assert.ok(JSON.stringify(wirePromptSeeds(graph, catalog)).includes('"sampling_mode.seed":'+seed));
  assert.ok(JSON.stringify(wirePromptSeeds(graph)).includes('"sampling_mode.seed":'+seed));
  assert.deepEqual(parseWorkflowJson(fixtureJson)[1].inputs, graph[1].inputs);
  graph[1].inputs[seedField] = "42";
  assert.equal(validateWorkflow(graph, catalog, options).valid, false);
  graph[1].inputs.sampling_mode = "off";
  assert.throws(() => deviceSeedRange(catalog, "TextGenerateV2", seedField, graph[1].inputs), /整数输入/);
  assert.equal(validateWorkflow(graph, catalog, options).valid, false);
  assert.equal(extractWorkflowParams(graph).params.some(p=>p.kind==="seed"), false);
  graph[1].inputs.sampling_mode = "string";
  assert.throws(() => deviceSeedRange(catalog, "TextGenerateV2", seedField, graph[1].inputs), /整数输入/);
  assert.equal(validateWorkflow(graph, catalog, options).valid, true);
  assert.ok(JSON.stringify(wirePromptSeeds(graph,catalog)).includes('"sampling_mode.seed":"42"'));
  graph[1].inputs.sampling_mode = "on";
  const ambiguous = structuredClone(catalog);
  const {options: branches}=ambiguous.TextGenerateV2.input.required.sampling_mode[1];
  branches.push(structuredClone(branches[0]));
  assert.throws(() => deviceSeedRange(ambiguous, "TextGenerateV2", seedField, graph[1].inputs), /整数输入/);
  assert.equal(validateWorkflow(graph, ambiguous, options).valid, false);
});

test("draws inspect final selector even when edited in a later layer", () => {
  const graph = parseWorkflowJson(fixtureJson);
  const {params} = extractWorkflowParams(graph);
  const calls = [];
  const randomSeed = (target, inputs) => {
    calls.push([target.inputName,inputs.sampling_mode]);
    return deviceSeedRange(catalog,target.nodeType,target.inputName,inputs).min.toString();
  };
  const applied=applyWorkflowParams(graph,params,{"1.sampling_mode.seed":"random"},{randomSeed});
  assert.equal(applied.prompt[1].inputs[seedField],minSeed);
  assert.throws(() => applyWorkflowParams(graph,params,{"1.sampling_mode.seed":"random"},{
    randomSeed, additionalOverrideLayers:[{"1.sampling_mode":"off"}],
  }), /整数输入/);
  assert.deepEqual(calls,[[seedField,"on"],[seedField,"off"]]);
  assert.equal(graph[1].inputs[seedField],seed);
});

test("MCP exposes exact branch bounds without public value; preflight refuses invalid variants before dispatch", {timeout:18000}, async t=>{
  const home=await mkdtemp(path.join(os.tmpdir(),"agy-r25-workflow-"));
  const device=await mock({objectInfo:catalog});
  const client=new Client({name:"r25-workflow-dynamic-seed",version:"1"});
  t.after(async()=>{await client.close();await device.stop();await rm(home,{recursive:true,force:true});});
  const mcp=process.env.AGY_R25_WORKFLOW_MCP_ENTRY ?? path.join(process.env.AGY_BUNDLE_DIR ?? root, "dist/mcp-server.mjs");
  const data=path.join(home,"native");
  await client.connect(new StdioClientTransport({
    command:process.execPath,cwd:root,args:mcp.endsWith(".ts")?["--import","tsx",mcp]:[mcp],stderr:"pipe",
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,"legacy"),AGY_COMFYUI_DATA_DIR:data,
      AGY_COMFYUI_NATIVE_HOST:"",AGY_COMFYUI_NO_POINTER:"1",AGY_COMFYUI_PREFLIGHT:"1"},
  }));
  const raw=(name,args)=>client.callTool({name:"comfyui_"+name,arguments:args},undefined,{timeout:8000});
  const call=async(name,args)=>{
    const r=await raw(name,args);assert.notEqual(r.isError,true,r.content[0]?.text);
    return r.structuredContent??JSON.parse(r.content[0].text);
  };
  await call("connect",{url:device.base,autoDetect:false});
  const {workflow}=await call("import_workflow",{workflowJson:fixtureJson,name:"Dynamic seed",autoValidate:false});
  const {id:workflowId}=workflow, base={workflowId,includePlan:true};
  const page=(await call("get_workflow",{workflowId, parameterView:{kind:"seed",includeSeedRange:true}})).parameterPage;
  assert.equal(page.items[0].inputName,seedField);
  assert.deepEqual(page.items[0].seedRange,{source:"live",min:minSeed,max:maxSeed});
  assert.ok(!JSON.stringify(page).includes(seed));
  const offline=await call("validate_workflow",{...base,checkRemoteServer:false,params:{text_sampling_seed:"random"}});
  assert.equal(offline.liveValidated,false);
  assert.equal(offline.executionPlan.batch.seedStatus,"unverified");
  const denied=await call("validate_workflow",base);
  assert.equal(denied.valid,false);
  assert.ok(JSON.stringify(denied.issues).includes("LOCAL_POLICY"));
  await mkdir(path.join(home,"legacy","operator"),{recursive:true});
  await writeFile(path.join(home,"legacy","operator/native-local-nodes-v1.json"),JSON.stringify({
    version:1,endpoints:{[device.base]:["TextGenerateV2"]},
  }));
  const off={...base,params:{text_sampling_seed:"random","1.sampling_mode":"off"}};
  assert.equal((await call("validate_workflow",off)).executionPlan.batch.seedStatus,"invalid");
  const bogus={...base,params:{text_sampling_seed:"random","1.sampling_mode":"string"}};
  assert.equal((await call("validate_workflow",bogus)).executionPlan.batch.seedStatus,"invalid");
  for (const [index,payload] of [off,bogus].entries()) {
    const idempotencyKey = "dynamic-seed-refusal-"+index;
    assert.equal((await raw("run_workflow",{workflowId,params:payload.params,mode:"async",idempotencyKey})).isError,true);
    assert.equal((await call("find_submission",{idempotencyKey})).found,false);
  }
  assert.equal(device.wirePrompts.length,0);
  const exact=await call("validate_workflow",base);
  assert.equal(exact.valid,true,JSON.stringify(exact));
  const batch={workflowId,batchCount:2,seedStrategy:"increment",seedKey:page.items[0].key};
  const verified=await call("validate_workflow",{...batch,includePlan:true});
  assert.equal(verified.valid,true,JSON.stringify(verified));
  await call("run_workflow",{...batch,mode:"async"});
  assert.deepEqual(device.wirePrompts.map(s=>s.match(/"sampling_mode\.seed":(\d+)/)?.[1]),[seed,maxSeed]);

  const split={...batch,seedStrategy:"random",paramOverrides:[{},{"1.sampling_mode":"tail"}]};
  const splitPlan=await call("validate_workflow",{...split,includePlan:true});
  assert.equal(splitPlan.valid,true,JSON.stringify(splitPlan));
  await call("run_workflow",{...split,mode:"async",expectedPlanRevision:splitPlan.executionPlan.planRevision});
  const seeds=device.wirePrompts.slice(-2).map(s=>s.match(/"sampling_mode\.seed":(\d+)/)?.[1]);
  assert.ok([minSeed,seed,maxSeed].includes(seeds[0]));
  assert.equal(seeds[1],"23","the second row draws from its own dynamic branch");
});
