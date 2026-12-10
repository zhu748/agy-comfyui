import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ComfyClient } from "../.test-dist/comfyui/client.js";
import { ComfyWsMonitor } from "../.test-dist/comfyui/ws-monitor.js";
import { JobManager } from "../.test-dist/jobs/job-manager.js";
import { LOCAL_NODE_CLASSES } from "../.test-dist/scoped/library/graph.js";
import { VERSION } from "../.test-dist/scoped/service/common.js";
import { PluginStore } from "../.test-dist/store/store.js";
import { validateWorkflow } from "../.test-dist/workflows/analyze.js";
import { convertWorkflowToApi } from "../.test-dist/workflows/convert.js";
import {
  enrichWorkflowParamsLive,
  extractWorkflowParams,
  extractWorkflowTopology,
} from "../.test-dist/workflows/params.js";
import { startMockComfyServer, TINY_PNG } from "./mock-comfyui.mjs";

const rootDir = path.resolve(import.meta.dirname, "..");

function unpackResult(res) {
  if (res.structuredContent) return res.structuredContent;
  const txt = res.content?.find((c) => c.type === "text")?.text || "{}";
  return JSON.parse(txt);
}

describe("Batch 1 & Batch 2 Optimizations and Enhanced ComfyUI Controls", () => {
  let mock;

  before(async () => {
    mock = await startMockComfyServer({ stepCount: 2, stepDelayMs: 10 });
  });

  after(async () => {
    await mock?.close();
  });

  test("version matches package.json/plugin.json and LOCAL_NODE_CLASSES includes EmptyWanLatentVideo", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
    const plugin = JSON.parse(fs.readFileSync(path.join(rootDir, "plugin.json"), "utf8"));
    assert.equal(VERSION, pkg.version);
    assert.equal(VERSION, plugin.version);
    assert.ok(LOCAL_NODE_CLASSES.has("EmptyWanLatentVideo"));
    assert.ok(LOCAL_NODE_CLASSES.has("StyleModelLoader"));
    assert.ok(LOCAL_NODE_CLASSES.has("DifferentialDiffusion"));
    assert.ok(LOCAL_NODE_CLASSES.has("SaveAnimatedWEBP"));
  });

  test("validateWorkflow checks CLIPVisionLoader.clip_name against clip_vision rather than text_encoders", () => {
    const wf = {
      "1": { class_type: "CLIPVisionLoader", inputs: { clip_name: "sigclip_vision.safetensors" } },
      "2": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "out" } },
    };
    const ctxOk = {
      modelsByFolder: {
        text_encoders: ["t5xxl.safetensors"],
        clip_vision: ["sigclip_vision.safetensors"],
      },
    };
    const okRes = validateWorkflow(wf, ctxOk);
    assert.equal(okRes.missingModels.length, 0);

    const ctxMissing = {
      modelsByFolder: {
        text_encoders: ["sigclip_vision.safetensors"],
        clip_vision: ["other_vision.safetensors"],
      },
    };
    const missRes = validateWorkflow(wf, ctxMissing);
    assert.equal(missRes.missingModels.length, 1);
    assert.equal(missRes.missingModels[0].modelType, "clip_vision");
  });

  test("convertWorkflowToApi handles forceInput, image_upload, multi-slot bypass, and nested definitions.subgraphs", () => {
    const objectInfo = {
      CustomForcedNode: {
        input: {
          required: {
            forced_str: ["STRING", { forceInput: true, default: "ignored" }],
            steps: ["INT", { default: 20 }],
            image: [["a.png"], { image_upload: true }],
            note: ["STRING", { default: "ok" }],
          },
        },
      },
    };

    // 1. forceInput + image_upload widget slot alignment
    const uiForced = {
      nodes: [
        {
          id: 1,
          type: "CustomForcedNode",
          widgets_values: [15, "a.png", "image", "hello"],
          inputs: [{ name: "forced_str", type: "STRING", link: null }],
        },
        {
          id: 2,
          type: "SaveImage",
          widgets_values: ["prefix"],
          inputs: [{ name: "images", type: "IMAGE", link: null }],
        },
      ],
      links: [],
    };
    const forcedApi = convertWorkflowToApi(uiForced, objectInfo).apiPrompt;
    assert.equal(forcedApi["1"].inputs.steps, 15);
    assert.equal(forcedApi["1"].inputs.image, "a.png");
    assert.equal(forcedApi["1"].inputs.note, "hello");

    // 2. Multi-slot bypass (mode === 4): slot 0 positive -> positive, slot 1 negative -> negative
    const uiBypass = {
      nodes: [
        { id: 1, type: "CLIPTextEncode", widgets_values: ["pos"] },
        { id: 2, type: "CLIPTextEncode", widgets_values: ["neg"] },
        {
          id: 3,
          type: "ControlNetApplyAdvanced",
          mode: 4,
          inputs: [
            { name: "positive", type: "CONDITIONING", link: 10 },
            { name: "negative", type: "CONDITIONING", link: 11 },
            { name: "image", type: "IMAGE", link: null },
          ],
          outputs: [
            { name: "positive", type: "CONDITIONING", links: [12] },
            { name: "negative", type: "CONDITIONING", links: [13] },
          ],
        },
        {
          id: 4,
          type: "KSampler",
          widgets_values: [1, "fixed", 10, 7, "euler", "normal", 1],
          inputs: [
            { name: "positive", type: "CONDITIONING", link: 12 },
            { name: "negative", type: "CONDITIONING", link: 13 },
          ],
        },
      ],
      links: [
        [10, 1, 0, 3, 0, "CONDITIONING"],
        [11, 2, 0, 3, 1, "CONDITIONING"],
        [12, 3, 0, 4, 0, "CONDITIONING"],
        [13, 3, 1, 4, 1, "CONDITIONING"],
      ],
    };
    const bypassApi = convertWorkflowToApi(uiBypass).apiPrompt;
    assert.deepEqual(bypassApi["4"].inputs.positive, ["1", 0]);
    assert.deepEqual(bypassApi["4"].inputs.negative, ["2", 0]);

    // 3. definitions.subgraphs expansion (-10 input boundary, -20 output boundary)
    const sgId = "11111111-2222-3333-4444-555555555555";
    const uiSubgraph = {
      definitions: {
        subgraphs: [
          {
            id: sgId,
            nodes: [
              {
                id: 10,
                type: "CLIPTextEncode",
                widgets_values: ["inner prompt"],
                inputs: [{ name: "clip", type: "CLIP", link: 1 }],
              },
            ],
            links: [
              [1, -10, 0, 10, 0, "CLIP"],
              [2, 10, 0, -20, 0, "CONDITIONING"],
            ],
          },
        ],
      },
      nodes: [
        { id: 1, type: "CheckpointLoaderSimple", widgets_values: ["sdxl.safetensors"] },
        {
          id: 2,
          type: sgId,
          inputs: [{ name: "clip", type: "CLIP", link: 100 }],
          outputs: [{ name: "CONDITIONING", type: "CONDITIONING", links: [101] }],
        },
        {
          id: 3,
          type: "KSampler",
          widgets_values: [42, "fixed", 20, 7, "euler", "normal", 1],
          inputs: [{ name: "positive", type: "CONDITIONING", link: 101 }],
        },
      ],
      links: [
        [100, 1, 1, 2, 0, "CLIP"],
        [101, 2, 0, 3, 0, "CONDITIONING"],
      ],
    };
    const flatApi = convertWorkflowToApi(uiSubgraph).apiPrompt;
    assert.equal(flatApi["2"], undefined, "subgraph wrapper node should be replaced");
    const expandedClip = Object.entries(flatApi).find(([, n]) => n.class_type === "CLIPTextEncode");
    assert.ok(expandedClip, "expanded inner CLIPTextEncode node should exist");
    assert.deepEqual(expandedClip[1].inputs.clip, ["1", 1]);
    assert.deepEqual(flatApi["3"].inputs.positive, [expandedClip[0], 0]);
  });

  test("extractWorkflowParams, enrichWorkflowParamsLive, and extractWorkflowTopology cover extended nodes", () => {
    const prompt = {
      "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "base.safetensors" } },
      "2": { class_type: "LoraLoader", inputs: { model: ["1", 0], clip: ["1", 1], lora_name: "detail.safetensors", strength_model: 0.8, strength_clip: 0.6 } },
      "3": { class_type: "FluxGuidance", inputs: { conditioning: ["4", 0], guidance: 3.5 } },
      "4": { class_type: "CLIPTextEncode", inputs: { clip: ["2", 1], text: "a cat" } },
      "5": { class_type: "ControlNetLoader", inputs: { control_net_name: "canny.safetensors" } },
      "6": { class_type: "UpscaleModelLoader", inputs: { model_name: "4x_upscaler.pth" } },
      "7": { class_type: "KSampler", inputs: { model: ["2", 0], positive: ["3", 0], negative: ["4", 0], seed: 1, steps: 20, cfg: 7, sampler_name: "euler", scheduler: "normal", denoise: 1 } },
    };
    const { params } = extractWorkflowParams(prompt);
    const keys = new Set(params.map((p) => p.key));
    assert.ok(keys.has("lora_strength_model"));
    assert.ok(keys.has("lora_strength_clip"));
    assert.ok(keys.has("guidance"));
    assert.ok(keys.has("controlnet"));
    assert.ok(keys.has("upscale_model"));

    const liveInfo = {
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [["base.safetensors", "flux1.safetensors"]] } } },
      KSampler: { input: { required: { sampler_name: [["euler", "dpmpp_2m"]] } } },
    };
    const enriched = enrichWorkflowParamsLive(params, liveInfo);
    assert.deepEqual(enriched.find((p) => p.key === "model")?.choices, ["base.safetensors", "flux1.safetensors"]);
    assert.deepEqual(enriched.find((p) => p.key === "sampler")?.choices, ["euler", "dpmpp_2m"]);

    const topo = extractWorkflowTopology(prompt);
    assert.equal(topo.length, 7);
    const loraTopo = topo.find((n) => n.id === "2");
    assert.deepEqual(loraTopo.inputs.model, { type: "link", fromNodeId: "1", fromSlot: 0 });
  });

  test("ComfyClient persists verified upload receipts across restart and JobManager returns fresh canceled status", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-client-receipts-"));
    try {
      const receiptsPath = path.join(tmp, "receipts.json");
      const client1 = new ComfyClient(mock.url);
      client1.setUploadReceiptsFile(receiptsPath);
      const peer = new ComfyClient(mock.url);
      peer.setUploadReceiptsFile(receiptsPath);
      assert.deepEqual(peer.recentInputMedia("scope_a"), []);
      const uploaded = await client1.uploadMedia(TINY_PNG, "ref.png", { studioScope: "scope_a" });
      assert.equal(uploaded.name, "ref.png");
      await Promise.all([
        peer.uploadMedia(TINY_PNG, "peer.png", { studioScope: "scope_b" }),
        client1.uploadMedia(TINY_PNG, "second.png", { studioScope: "scope_a" }),
      ]);
      assert.deepEqual(peer.recentInputMedia("scope_a").map(row => row.relativePath).sort(), ["ref.png", "second.png"]);

      const client2 = new ComfyClient(mock.url);
      client2.setUploadReceiptsFile(receiptsPath);
      const persisted = client2.recentInputMedia("scope_a");
      assert.deepEqual(persisted.map(row => row.relativePath).sort(), ["ref.png", "second.png"]);
      assert.deepEqual(client2.recentInputMedia("scope_b").map(row => row.relativePath), ["peer.png"]);

      const store = new PluginStore(path.join(tmp, "store"));
      const ws = new ComfyWsMonitor({ httpUrl: mock.url });
      try {
        const jm = new JobManager(store, client2, ws);
        await ws.ready();
        mock.holdNextPrompt();
        const job = await jm.submitWorkflow({
          prompt: {
            "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "sdxl_base_v1.safetensors" } },
            "2": { class_type: "CLIPTextEncode", inputs: { text: "p", clip: ["1", 1] } },
            "3": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
            "4": { class_type: "KSampler", inputs: { model: ["1", 0], seed: 1, steps: 2, cfg: 7, sampler_name: "euler", scheduler: "normal", positive: ["2", 0], negative: ["2", 0], latent_image: ["3", 0], denoise: 1 } },
            "5": { class_type: "VAEDecode", inputs: { samples: ["4", 0], vae: ["1", 2] } },
            "6": { class_type: "SaveImage", inputs: { images: ["5", 0], filename_prefix: "test" } },
          },
          workflowName: "cancel-test",
          mode: "async",
        });
        ws.emit("progress_state", {
          promptId: job.promptId,
          nodes: { "1": { value: 1, max: 1, state: "finished" }, "2": { value: 0, max: 1, state: "running" } },
        });
        ws.emit("text_output", { promptId: job.promptId, nodeId: "2", text: "Hello text node" });
        const liveAfterEvents = store.getJob(job.id);
        assert.equal(liveAfterEvents?.textOutputs?.[0]?.text, "Hello text node");
        assert.equal(liveAfterEvents?.progress?.nodeStates?.["1"]?.state, "finished");

        const canceled = await jm.cancelJob(job.id);
        assert.equal(canceled.status, "canceled");
      } finally {
        ws.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("packaged stdio MCP exercises untrustedNodes, configure --list/multi-trust, queue inspect, control actions, front/sweep batches, and update/delete workflow", { timeout: 30000 }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-opt-"));
    const env = {
      ...process.env,
      HOME: tmp,
      USERPROFILE: tmp,
      AGY_COMFY_HOME: path.join(tmp, "home"),
      AGY_COMFYUI_DATA_DIR: path.join(tmp, "data"),
      AGY_COMFYUI_NO_POINTER: "1",
    };

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(rootDir, "dist/mcp-server.mjs")],
      cwd: rootDir,
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "opt-test-client", version: "1.0.0" });

    try {
      await client.connect(transport);
      await client.callTool({ name: "comfyui_connect", arguments: { url: mock.url, autoDetect: false } });

      // 1. Validate installed-but-untrusted custom nodes -> structured untrustedNodes
      mock.objectInfo.CustomUnknownA = {
        input: { required: { model: ["MODEL"] } },
        output: ["MODEL"],
        output_node: false,
        python_module: "custom_nodes.example_pack",
      };
      mock.objectInfo.CustomUnknownB = {
        input: { required: { model: ["MODEL"] } },
        output: ["IMAGE"],
        output_node: false,
        python_module: "custom_nodes.example_pack",
      };
      const customPrompt = {
        "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "sdxl_base_v1.safetensors" } },
        "2": { class_type: "CustomUnknownA", inputs: { model: ["1", 0] } },
        "3": { class_type: "CustomUnknownB", inputs: { model: ["2", 0] } },
        "4": { class_type: "SaveImage", inputs: { images: ["3", 0], filename_prefix: "custom" } },
      };
      const valRaw = unpackResult(
        await client.callTool({
          name: "comfyui_validate_workflow",
          arguments: { workflowJson: customPrompt },
        }),
      );
      assert.equal(valRaw.valid, false);
      assert.ok(valRaw.untrustedNodes?.length >= 2);
      assert.deepEqual(valRaw.untrustedNodes.map((u) => u.classType).sort(), ["CustomUnknownA", "CustomUnknownB"]);

      // 2. Local CLI configure --trust-device-node multi-class & --list-device-nodes
      const confPath = path.join(rootDir, "dist/scoped/configure.mjs");
      const trustRun = spawnSync(
        process.execPath,
        [confPath, "--trust-device-node", "CustomUnknownA", "CustomUnknownB", "--device-url", mock.url],
        { env, encoding: "utf8" },
      );
      assert.equal(trustRun.status, 0, trustRun.stderr);
      const valTrusted = unpackResult(
        await client.callTool({
          name: "comfyui_validate_workflow",
          arguments: { workflowJson: customPrompt },
        }),
      );
      assert.equal(valTrusted.valid, true);
      delete mock.objectInfo.CustomUnknownA;
      delete mock.objectInfo.CustomUnknownB;
      const listRun = spawnSync(
        process.execPath,
        [confPath, "--list-device-nodes", "--device-url", mock.url],
        { env, encoding: "utf8" },
      );
      assert.equal(listRun.status, 0, listRun.stderr);
      const listedGrants = JSON.parse(listRun.stdout);
      assert.deepEqual(listedGrants.trustedNodes, ["CustomUnknownA", "CustomUnknownB"]);

      // 3. Import, get (liveChoices + topology), update, delete workflows
      const dualSamplerPrompt = {
        "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "sdxl_base_v1.safetensors" } },
        "2": { class_type: "CLIPTextEncode", inputs: { text: "p", clip: ["1", 1] } },
        "3": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
        "4": { class_type: "KSampler", inputs: { model: ["1", 0], seed: 100, steps: 10, cfg: 7, sampler_name: "euler", scheduler: "normal", positive: ["2", 0], negative: ["2", 0], latent_image: ["3", 0], denoise: 1 } },
        "5": { class_type: "KSampler", inputs: { model: ["1", 0], seed: 200, steps: 8, cfg: 6, sampler_name: "euler", scheduler: "normal", positive: ["2", 0], negative: ["2", 0], latent_image: ["4", 0], denoise: 0.5 } },
        "6": { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["1", 2] } },
        "7": { class_type: "SaveImage", inputs: { images: ["6", 0], filename_prefix: "dual" } },
      };
      const imported = unpackResult(
        await client.callTool({
          name: "comfyui_import_workflow",
          arguments: { name: "DualSamplerSweep", workflowJson: dualSamplerPrompt },
        }),
      );
      const wfId = imported.workflow.id;
      const details = unpackResult(
        await client.callTool({
          name: "comfyui_get_workflow",
          arguments: { workflowId: wfId, includeTopology: true, liveChoices: true },
        }),
      );
      assert.equal(details.topology.length, 7);
      assert.ok(details.params.find((p) => p.key === "model")?.choices?.includes("flux1-dev.safetensors"));

      const updated = unpackResult(
        await client.callTool({
          name: "comfyui_update_workflow",
          arguments: { workflowId: wfId, description: "Updated desc", params: { steps: 12 } },
        }),
      );
      assert.equal(updated.updated, true);

      // 4. Managed batch with paramOverrides + skip_entry + single job retry + __ALL__ seeds + front
      const sweepRes = unpackResult(
        await client.callTool({
          name: "comfyui_run_workflow",
          arguments: {
            workflowId: wfId,
            managedBatch: true,
            startPaused: true,
            seedStrategy: "increment",
            seedKey: "__ALL__",
            paramOverrides: [{ cfg: 5 }, { cfg: 8 }],
          },
        }),
      );
      assert.equal(sweepRes.batch.entries.length, 2);
      const skippedRes = unpackResult(
        await client.callTool({
          name: "comfyui_batch_control",
          arguments: { action: "skip_entry", batchId: sweepRes.batch.id, jobId: sweepRes.batch.entries[1].jobId },
        }),
      );
      assert.equal(skippedRes.batch.entries[1].status, "skipped");
      await client.callTool({
        name: "comfyui_batch_control",
        arguments: { action: "cancel", batchId: sweepRes.batch.id, confirm: true },
      });

      // 5. Queue inspection & priority front queueing
      mock.setAutoComplete(false);
      await client.callTool({
        name: "comfyui_run_workflow",
        arguments: { workflowId: wfId, mode: "async", params: { cfg: 6 } },
      });
      await client.callTool({
        name: "comfyui_run_workflow",
        arguments: { workflowId: wfId, mode: "async", params: { cfg: 9 }, front: true },
      });
      const qRes = unpackResult(await client.callTool({ name: "comfyui_get_queue", arguments: {} }));
      assert.equal(qRes.pendingCount, 2);
      assert.equal(mock.pending[0][2]["4"].inputs.cfg, 9, "front:true should insert ahead in mock pending queue");
      await client.callTool({ name: "comfyui_control", arguments: { action: "clear_pending_queue", confirm: true } });
      mock.setAutoComplete(true);

      // 6. Control actions: free_memory_only, clear_history, save_userdata_workflow & system_info extras
      const freeCallsBefore = mock.getFreeMemoryCalls();
      await client.callTool({ name: "comfyui_control", arguments: { action: "free_memory_only" } });
      assert.equal(mock.getFreeMemoryCalls(), freeCallsBefore + 1);

      const unconfirmedHist = await client.callTool({
        name: "comfyui_control",
        arguments: { action: "clear_history" },
      });
      assert.equal(unconfirmedHist.isError, true);

      mock.history["dummy-hist-1"] = { status: { status_str: "success", completed: true }, outputs: {} };
      await client.callTool({ name: "comfyui_control", arguments: { action: "clear_history", confirm: true } });
      assert.equal(Object.keys(mock.history).length, 0);

      const savePush = unpackResult(
        await client.callTool({
          name: "comfyui_control",
          arguments: { action: "save_userdata_workflow", workflowId: wfId, confirm: true },
        }),
      );
      assert.ok(savePush.savedPath.startsWith("workflows/"));

      const sys = unpackResult(
        await client.callTool({
          name: "comfyui_system_info",
          arguments: { includeQueueDetails: true, includeLogs: true, includeEmbeddings: true, includeExtensions: true },
        }),
      );
      assert.ok(sys.logs?.entries?.length >= 1);
      assert.deepEqual(sys.embeddings, ["easynegative.safetensors"]);
      assert.deepEqual(sys.extensions, ["core/index.js"]);

      // 7. Delete workflow requires confirm:true
      const delNoConfirm = await client.callTool({
        name: "comfyui_delete_workflow",
        arguments: { workflowId: wfId },
      });
      assert.equal(delNoConfirm.isError, true);
      const delOk = unpackResult(
        await client.callTool({
          name: "comfyui_delete_workflow",
          arguments: { workflowId: wfId, confirm: true },
        }),
      );
      assert.equal(delOk.deleted, true);
    } finally {
      await client.close().catch(() => {});
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
