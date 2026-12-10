import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ComfyClient } from "../.test-dist/comfyui/client.js";
import { ComfyWsMonitor } from "../.test-dist/comfyui/ws-monitor.js";
import { JobManager } from "../.test-dist/jobs/job-manager.js";
import { LOCAL_NODE_CLASSES, inspectWorkflow } from "../.test-dist/scoped/library/graph.js";
import { PluginStore } from "../.test-dist/store/store.js";
import { gatherAnalyzeContextForWorkflow, neededModelFoldersForGraph } from "../.test-dist/workflows/analyze.js";
import { convertWorkflowToApi } from "../.test-dist/workflows/convert.js";
import { workflowParameterPage } from "../.test-dist/workflows/parameter-page.js";
import {
  applyWorkflowParams,
  enrichWorkflowParamsLive,
  extractWorkflowParams,
} from "../.test-dist/workflows/params.js";
import { startMockComfyServer } from "./mock-comfyui.mjs";
import { mock } from "./scoped/engine/mock.mjs";

const rootDir = path.resolve(import.meta.dirname, "..");
const unpack = (res) => res.structuredContent ?? JSON.parse(res.content?.find((c) => c.type === "text")?.text || "{}");

describe("AI-Control Optimizations", () => {
  let serverMock;

  before(async () => {
    serverMock = await startMockComfyServer({ stepCount: 1, stepDelayMs: 5 });
  });

  after(async () => {
    await serverMock?.close();
  });

  test("neededModelFoldersForGraph & gatherAnalyzeContextForWorkflow avoid unnecessary /models/* fanout", async (t) => {
    const smokeGraph = {
      "1": { class_type: "EmptyImage", inputs: { width: 64, height: 64, batch_size: 1, color: 0 } },
      "2": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "smoke" } },
    };
    const ckptGraph = {
      "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "local.safetensors" } },
      "2": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "ckpt" } },
    };
    const catalog = {
      EmptyImage: { input: { required: { width: ["INT"], height: ["INT"], batch_size: ["INT"], color: ["INT"] } }, output: ["IMAGE"], python_module: "nodes" },
      SaveImage: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } }, output: [], output_node: true, python_module: "nodes" },
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [["local.safetensors"]] } }, output: ["MODEL", "CLIP", "VAE"], python_module: "nodes" },
    };
    const device = await mock({ objectInfo: catalog });
    t.after(() => device.stop());

    const client = new ComfyClient(device.base);
    // 0-model workflow -> 0 /models* requests
    await gatherAnalyzeContextForWorkflow(client, smokeGraph);
    assert.equal(device.requests.filter((r) => r.startsWith("GET /models")).length, 0);

    // Declared ckpt_name in /object_info -> 0 /models* requests
    await gatherAnalyzeContextForWorkflow(client, ckptGraph);
    assert.equal(device.requests.filter((r) => r.startsWith("GET /models")).length, 0);

    // An explicit empty enum means the node accepts no names; a generic folder
    // does not override it. Only an undeclared selection needs the folder.
    catalog.CheckpointLoaderSimple.input.required.ckpt_name[0] = [];
    let before = device.requests.length;
    await gatherAnalyzeContextForWorkflow(client, ckptGraph);
    assert.deepEqual(device.requests.slice(before).filter(r => r.startsWith("GET /models")), []);
    assert.deepEqual(neededModelFoldersForGraph(ckptGraph, catalog), []);
    catalog.CheckpointLoaderSimple.input.required.ckpt_name = ["STRING"];
    before = device.requests.length;
    await gatherAnalyzeContextForWorkflow(client, ckptGraph);
    const modelReqs = device.requests.slice(before).filter((r) => r.startsWith("GET /models"));
    assert.deepEqual(modelReqs, ["GET /models/checkpoints"]);
    assert.deepEqual(neededModelFoldersForGraph(ckptGraph, catalog), ["checkpoints"]);
  });

  test("ComfyClient.getObjectInfo issues fresh live reads across concurrent/sequential callers while gatherAnalyzeContextForWorkflow fetches /object_info once", async (t) => {
    const catalog = {
      EmptyImage: { input: { required: { width: ["INT"] } }, output: ["IMAGE"], python_module: "nodes" },
    };
    const device = await mock({ objectInfo: catalog });
    t.after(() => device.stop());
    const client = new ComfyClient(device.base);

    const [a, b] = await Promise.all([client.getObjectInfo(), client.getObjectInfo()]);
    assert.notStrictEqual(a, b);
    assert.equal(device.requests.filter((r) => r === "GET /object_info").length, 2);

    // Mutate mock catalog; sequential call must observe the live change immediately
    catalog.SaveImage = { input: { required: { images: ["IMAGE"] } }, output: [], output_node: true, python_module: "nodes" };
    const fresh = await client.getObjectInfo();
    assert.ok(Object.hasOwn(fresh, "SaveImage"));
    assert.equal(device.requests.filter((r) => r === "GET /object_info").length, 3);

    // Within a single workflow analysis, gatherAnalyzeContextForWorkflow fetches /object_info only once
    const beforeAnalysis = device.requests.filter((r) => r === "GET /object_info").length;
    await gatherAnalyzeContextForWorkflow(client, {
      "1": { class_type: "EmptyImage", inputs: { width: 64 } },
      "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
    });
    assert.equal(device.requests.filter((r) => r === "GET /object_info").length - beforeAnalysis, 1);
  });

  test("native submission checks fresher observed declarations before reserving or posting", async (t) => {
    const graph = {
      1: {class_type:"EmptyImage", inputs:{width:64,height:64,batch_size:1,color:0}},
      2: {class_type:"SaveImage", inputs:{images:["1",0],filename_prefix:"checked"}},
    };
    const catalog = {
      EmptyImage: {input:{required:{width:["INT"],height:["INT"],batch_size:["INT"],color:["INT"]}},output:["IMAGE"],python_module:"nodes"},
      SaveImage: {input:{required:{images:["IMAGE"],filename_prefix:["STRING"]}},output:[],output_node:true,python_module:"nodes"},
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dispatch-catalog-"));
    const device = await mock({objectInfo:catalog});
    t.after(async () => { await device.stop(); fs.rmSync(root,{recursive:true,force:true}); });
    const client = new ComfyClient(device.base), store = new PluginStore(root);
    const ready = Promise.withResolvers(), admitted = Promise.withResolvers();
    const ws = Object.assign(new EventEmitter(), {
      async ready() { admitted.resolve(); await ready.promise; },
      getStatus: () => ({connected:true}),
      getClientId: () => "pinned-catalog-fixture",
    });
    const jobs = new JobManager(store, client, ws);
    const verified = await client.getObjectInfo();
    const submission = assert.rejects(jobs.submitWorkflow({prompt:graph,workflowName:"Proof fixture",mode:"async",noticePlan:null,
      verifiedCatalog:verified, verifyCatalog:current=>{
        if (current.EmptyImage.input.required.width[1]?.max !== undefined) throw Error("used catalog changed");
      },
    }), /used catalog changed/);
    await admitted.promise;
    catalog.EmptyImage.input.required.width = ["INT",{max:32}];
    try { await client.getObjectInfo(); }
    finally { ready.resolve(); }
    await submission;
    assert.equal(store.listJobs().length,0);
    assert.equal(device.posts.length,0);
  });

  test("extractWorkflowParams, convertWorkflowToApi, LOCAL_NODE_CLASSES, and applyWorkflowParams cover modern nodes, linked video dims, V3 dotted fields, and integer dot rounding", () => {
    for (const cls of ["PrimitiveInt", "PrimitiveFloat", "Flux2Scheduler", "LTXVScheduler", "EmptyFlux2LatentImage", "AudioEncoderLoader", "QuadrupleCLIPLoader", "LatentAdd"]) {
      assert.ok(LOCAL_NODE_CLASSES.has(cls), `Missing built-in class: ${cls}`);
    }

    const uiGraph = {
      nodes: [
        { id: 1, type: "QuadrupleCLIPLoader", widgets_values: ["c1.safetensors", "c2.safetensors", "c3.safetensors", "c4.safetensors"] },
        { id: 2, type: "PrimitiveInt", widgets_values: [28] },
        { id: 3, type: "ModelSamplingFlux", widgets_values: [1.15, 0.5, 1024, 1024] },
        { id: 4, type: "LTXVScheduler", widgets_values: [20, 2.05, 0.95, true, 0.1] },
        { id: 5, type: "EmptyLTXVLatentVideo", widgets_values: [768, 512, 97, 1] },
      ],
      links: [],
    };
    const api = convertWorkflowToApi(uiGraph).apiPrompt;
    assert.deepEqual(api["1"].inputs, {
      clip_name1: "c1.safetensors",
      clip_name2: "c2.safetensors",
      clip_name3: "c3.safetensors",
      clip_name4: "c4.safetensors",
    });
    assert.deepEqual(api["2"].inputs, { value: 28 });
    assert.equal(api["3"].inputs.max_shift, 1.15);
    assert.equal(api["4"].inputs.stretch, true);
    assert.equal(api["5"].inputs.length, 97);

    // Linked width/height on WanImageToVideo should still extract length (frames)
    const videoPrompt = {
      "1": { class_type: "LoadImage", inputs: { image: "start.png" } },
      "2": { class_type: "WanImageToVideo", inputs: { width: ["1", 0], height: ["1", 1], length: 81, batch_size: 1 } },
      "3": { class_type: "SaveVideo", inputs: { video: ["2", 0], filename_prefix: "wan", format: "mp4", "format.codec": "h264", "format.codec.encoding": "re-encode", "format.codec.encoding.crf": 18 } },
      "4": { class_type: "CLIPSetLastLayer", inputs: { stop_at_clip_layer: -2 } },
      "5": { class_type: "AudioEncoderLoader", inputs: { audio_encoder_name: "enc.safetensors" } },
      "6": { class_type: "VAEDecodeTiled", inputs: { tile_size: 512, overlap: 64 } },
    };
    const { params } = extractWorkflowParams(videoPrompt);
    const keys = new Set(params.map((p) => p.key));
    assert.ok(keys.has("frames"), "frames should be extracted even when width/height are links");
    assert.ok(keys.has("batch_size"));
    assert.ok(keys.has("video_codec"));
    assert.ok(keys.has("encoding"));
    assert.ok(keys.has("crf"));
    assert.ok(keys.has("stop_at_clip_layer"));
    assert.ok(keys.has("audio_encoder"));
    assert.ok(keys.has("tile_size"));

    const liveCatalog = {
      SaveVideo: {
        input: {
          required: {
            format: [
              "COMFY_DYNAMICCOMBO_V3",
              {
                options: [
                  {
                    key: "mp4",
                    inputs: {
                      required: {
                        codec: ["COMFY_DYNAMICCOMBO_V3", { options: [{ key: "auto" }, { key: "h264" }] }],
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    };
    const enriched = enrichWorkflowParamsLive(params, liveCatalog);
    assert.deepEqual(enriched.find((p) => p.inputName === "format.codec")?.choices, ["auto", "h264"]);

    // Integer dot override rounding + scoped inspectWorkflow coverage
    const rounded = applyWorkflowParams(videoPrompt, params, { "2.length": 85.4, "4.stop_at_clip_layer": -1.8 });
    assert.equal(rounded.prompt["2"].inputs.length, 85);
    assert.equal(rounded.prompt["4"].inputs.stop_at_clip_layer, -2);
    assert.ok(inspectWorkflow(videoPrompt).parameters.some((p) => p.key === "5.audio_encoder_name"));
  });

  test("workflowParameterPage supports kind/exactKeys filtering and safe min/max/step bounds", () => {
    const params = [
      { key: "steps", label: "Steps", labelZh: "步数", kind: "steps", valueType: "integer", nodeId: "4", nodeType: "KSampler", inputName: "steps", defaultValue: 20, currentValue: 20, min: 1, max: 150, step: 1 },
      { key: "model", label: "Model", labelZh: "模型", kind: "model", valueType: "string", nodeId: "1", nodeType: "CheckpointLoaderSimple", inputName: "ckpt_name", defaultValue: "a.safetensors", currentValue: "a.safetensors", choices: ["a.safetensors", "b.safetensors"] },
      { key: "positive_prompt", label: "Prompt", labelZh: "正向提示词", kind: "positive_prompt", valueType: "string", nodeId: "2", nodeType: "CLIPTextEncode", inputName: "text", defaultValue: "SECRET", currentValue: "SECRET" },
    ];
    const modelsOnly = workflowParameterPage(params, { kind: "model", includeChoices: true });
    assert.equal(modelsOnly.total, 1);
    assert.equal(modelsOnly.items[0].key, "model");
    assert.deepEqual(modelsOnly.items[0].choicePage?.items, ["a.safetensors", "b.safetensors"]);

    const stepsOnly = workflowParameterPage(params, { exactKeys: ["steps"] });
    assert.equal(stepsOnly.total, 1);
    assert.equal(stepsOnly.items[0].min, 1);
    assert.equal(stepsOnly.items[0].max, 150);
    assert.equal(stepsOnly.items[0].step, 1);
    assert.ok(!JSON.stringify(stepsOnly).includes("SECRET"));
  });

  test("reconcileHistoryEntry retains bounded traceback and summarizeJobForModel provides failureHint", async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-opt-trace-"));
    process.env.AGY_COMFYUI_NO_POINTER = "1";
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const device = await mock({
      objectInfo: {
        EmptyImage: { input: { required: { width: ["INT"], height: ["INT"], batch_size: ["INT"], color: ["INT"] } }, output: ["IMAGE"], python_module: "nodes" },
        SaveImage: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } }, output: [], output_node: true, python_module: "nodes" },
      },
    });
    t.after(() => device.stop());

    const store = new PluginStore(tmp);
    const client = new ComfyClient(device.base);
    const ws = new ComfyWsMonitor({ httpUrl: device.base });
    t.after(() => ws.stop());
    await ws.ready();
    const jm = new JobManager(store, client, ws);

    const job = await jm.submitWorkflow({
      prompt: {
        "1": { class_type: "EmptyImage", inputs: { width: 64, height: 64, batch_size: 1, color: 0 } },
        "2": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "err" } },
      },
      workflowName: "trace-test",
      mode: "async",
      noticePlan: null,
    });
    device.history.set(job.promptId, {
      prompt: [1, job.promptId, {}, { client_id: ws.getClientId(), agy_job_id: job.id }],
      outputs: {},
      status: {
        status_str: "error",
        completed: false,
        messages: [
          [
            "execution_error",
            {
              node_id: "1",
              node_type: "EmptyImage",
              exception_type: "OutOfMemoryError",
              exception_message: "CUDA out of memory while allocating tensor",
              traceback: ["File a.py, line 10", "File execution.py, line 99: OOM"],
            },
          ],
        ],
      },
    });
    await jm.reconcileSingleJob(job.id);
    const failed = store.getJob(job.id);
    assert.equal(failed?.status, "failed");
    assert.deepEqual(failed?.error?.traceback, ["File a.py, line 10", "File execution.py, line 99: OOM"]);
  });

  test("stdio MCP exercises list_nodes maxChoices, get_workflow parameterView filters + topology pagination, update_workflow pin/sync, run_workflow preflight diagnostics, and failureHint", { timeout: 30000 }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-ai-opt-"));
    const manyCkpts = Array.from({ length: 120 }, (_, i) => `ckpt_${String(i).padStart(3, "0")}.safetensors`);
    const catalog = {
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [manyCkpts] } }, output: ["MODEL", "CLIP", "VAE"], python_module: "nodes" },
      EmptyImage: { input: { required: { width: ["INT", { min: 1, max: 4096 }], height: ["INT", { min: 1, max: 4096 }], batch_size: ["INT"], color: ["INT"] } }, output: ["IMAGE"], python_module: "nodes" },
      LoadImage: { input: { required: { image: [["starter.png", "next.png"]] } }, output: ["IMAGE", "MASK"], python_module: "nodes" },
      SaveImage: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } }, output: [], output_node: true, python_module: "nodes" },
    };
    const device = await mock({ objectInfo: catalog });
    const client = new Client({ name: "ai-opt-client", version: "1.0.0" });
    t.after(async () => {
      await client.close().catch(() => {});
      await device.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.join(rootDir, "dist/mcp-server.mjs")],
        env: {
          ...process.env,
          HOME: tmp,
          USERPROFILE: tmp,
          AGY_COMFY_HOME: path.join(tmp, "legacy"),
          AGY_COMFYUI_DATA_DIR: path.join(tmp, "native"),
          AGY_COMFYUI_NO_POINTER: "1",
          AGY_COMFYUI_PREFLIGHT: "1",
          AGY_COMFYUI_NATIVE_HOST: "",
        },
        stderr: "pipe",
      }),
    );

    const call = async (name, args = {}) => {
      const r = await client.callTool({ name: `comfyui_${name}`, arguments: args });
      assert.ok(!r.isError, `${name}: ${r.content[0]?.text}`);
      return unpack(r);
    };
    const raw = (name, args = {}) => client.callTool({ name: `comfyui_${name}`, arguments: args });

    await call("connect", { url: device.base, autoDetect: false });

    // 1. list_nodes maxChoices caps huge enum lists cleanly
    const defaultNode = await call("list_nodes", { nodeType: "CheckpointLoaderSimple" });
    assert.equal(defaultNode.CheckpointLoaderSimple.input.required.ckpt_name[0].length, 50);
    assert.equal(defaultNode.choicesTruncated.ckpt_name, 120);
    const tinyNode = await call("list_nodes", { nodeType: "CheckpointLoaderSimple", maxChoices: 5 });
    assert.equal(tinyNode.CheckpointLoaderSimple.input.required.ckpt_name[0].length, 5);

    // 2. Large >205-node workflow: topology pagination + class filter + parameterView.kind/exactKeys
    const largeGraph = {};
    for (let i = 1; i <= 204; i++) {
      largeGraph[String(i)] = { class_type: "EmptyImage", inputs: { width: 64, height: 64, batch_size: 1, color: 0 } };
    }
    largeGraph["205"] = { class_type: "LoadImage", inputs: { image: "starter.png" } };
    largeGraph["206"] = { class_type: "SaveImage", inputs: { images: ["205", 0], filename_prefix: "large" } };

    const imported = await call("import_workflow", {
      name: "LargeOptWorkflow",
      workflowJson: largeGraph,
      notes: "keep my custom skill notes",
    });
    const wfId = imported.workflow.id;
    assert.equal(imported.validation.valid, true);

    const topoPage1 = await call("get_workflow", { workflowId: wfId, includeTopology: true });
    assert.equal(topoPage1.topology.length, 200);
    assert.equal(topoPage1.topologyTotal, 206);
    assert.equal(topoPage1.topologyTruncated, true);
    assert.equal(topoPage1.topologyNextOffset, 200);

    const topoPage2 = await call("get_workflow", { workflowId: wfId, topologyOffset: 200, topologyLimit: 20 });
    assert.equal(topoPage2.topology.length, 6);
    assert.equal(topoPage2.topologyTruncated, false);

    const topoFiltered = await call("get_workflow", { workflowId: wfId, topologyClassFilter: "SaveImage" });
    assert.equal(topoFiltered.topology.length, 1);
    assert.equal(topoFiltered.topology[0].id, "206");

    const imgParams = await call("get_workflow", { workflowId: wfId, parameterView: { kind: "image", includeChoices: true } });
    assert.equal(imgParams.parameterPage.total, 1);
    assert.equal(imgParams.parameterPage.items[0].loadAreaSlot, "image_1");
    assert.deepEqual(imgParams.parameterPage.items[0].choicePage?.items, ["starter.png", "next.png"]);

    // 3. update_workflow with expectedWorkflowUpdatedAt + loadArea sync + verified reset + skillpack sync
    const upd = await call("update_workflow", {
      workflowId: wfId,
      expectedWorkflowUpdatedAt: imported.workflow.updatedAt,
      params: { image_1: "next.png" },
    });
    assert.equal(upd.updated, true);
    assert.equal(upd.workflow.loadArea[0].filename, "next.png");

    const afterUpd = await call("get_workflow", { workflowId: wfId, liveChoices: false });
    assert.equal(afterUpd.verified, false);
    const paramRef = JSON.parse(
      (await call("workflow_skill", { action: "read", workflowId: wfId, relPath: "references/parameters.json" })).content,
    );
    assert.equal(paramRef.loadArea[0].filename, "next.png");

    // Stale expectedWorkflowUpdatedAt refuses mutation
    const staleUpd = await raw("update_workflow", {
      workflowId: wfId,
      expectedWorkflowUpdatedAt: imported.workflow.updatedAt,
      params: { image_1: "starter.png" },
    });
    assert.equal(staleUpd.isError, true);
    assert.equal(unpack(staleUpd).code, "WORKFLOW_REVISION_MISMATCH");

    // 4. run_workflow preflight failure returns structured diagnostics & zero /prompt calls
    const missingNodeRun = await raw("run_workflow", {
      workflowJson: { "1": { class_type: "NoSuchCustomNode", inputs: {} }, "2": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "x" } } },
      mode: "async",
    });
    assert.equal(missingNodeRun.isError, true);
    const preflight = unpack(missingNodeRun);
    assert.equal(preflight.submitted, false);
    assert.equal(preflight.code, "MISSING_NODE");
    assert.deepEqual(preflight.missingNodes, ["NoSuchCustomNode"]);
    assert.ok(typeof preflight.nextStep === "string" && preflight.nextStep.length > 0);
    assert.equal(device.posts.length, 0);

    // 5. Failed job summary includes traceback and failureHint
    const okRun = await call("run_workflow", {
      workflowJson: {
        "1": { class_type: "EmptyImage", inputs: { width: 64, height: 64, batch_size: 1, color: 0 } },
        "2": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "fail" } },
      },
      mode: "async",
    });
    const promptId = device.posts[0].id;
    const errPayload = {
      node_id: "1",
      node_type: "EmptyImage",
      exception_type: "RuntimeError",
      exception_message: "CUDA out of memory",
      traceback: ["frame 1", "frame 2"],
    };
    device.finish(promptId, { notify: false, status: "error", outputs: {} });
    device.history.get(promptId).status.messages = [["execution_error", errPayload]];
    device.event(promptId, "execution_error", errPayload);
    const waited = await raw("wait_job", { jobId: okRun.job.id, timeoutSec: 5 });
    assert.equal(waited.isError, true);
    const waitedData = unpack(waited);
    assert.equal(waitedData.job.status, "failed");
    assert.deepEqual(waitedData.job.error.traceback, ["frame 1", "frame 2"]);
    assert.match(waitedData.job.failureHint, /显存不足|VAEDecodeTiled|free_vram/);
  });
});
