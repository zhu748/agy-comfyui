import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { strToU8, zipSync } from "fflate";
import { assertPathAuthorized } from "../.test-dist/config/paths.js";
import { logger } from "../.test-dist/shared/logger.js";
import { PluginStore } from "../.test-dist/store/store.js";
import { validateWorkflow } from "../.test-dist/workflows/analyze.js";
import { convertWorkflowToApi, flattenDynamicComboInputs } from "../.test-dist/workflows/convert.js";
import { findApiConnectedComponents } from "../.test-dist/workflows/graph.js";
import { applyWorkflowParams, extractWorkflowParams } from "../.test-dist/workflows/params.js";
import { readSkillPackFile, writeSkillPackFile } from "../.test-dist/workflows/skillpack.js";
import {
  exportWorkflowPresetZip,
  importWorkflowJson,
  importWorkflowPresetZip,
} from "../.test-dist/workflows/transfer.js";

const COMPLEX_UI_WORKFLOW = {
  nodes: [
    { id: 1, type: "CheckpointLoaderSimple", mode: 0, widgets_values: ["sdxl_base_v1.safetensors"], inputs: [] },
    { id: 2, type: "PrimitiveNode", mode: 0, widgets_values: ["minimalist studio watch photo"] },
    { id: 3, type: "CLIPTextEncode", mode: 0, title: "Positive", widgets_values: ["ignored"], inputs: [{ name: "text", link: 10 }, { name: "clip", link: 11 }] },
    { id: 4, type: "SetNode", mode: 0, widgets_values: ["pos_cond"], inputs: [{ name: "CONDITIONING", link: 12 }] },
    { id: 5, type: "GetNode", mode: 0, widgets_values: ["pos_cond"] },
    { id: 6, type: "Reroute", mode: 0, inputs: [{ name: "", link: 13 }] },
    { id: 7, type: "CLIPTextEncode", mode: 0, title: "Negative", widgets_values: ["blurry, watermark"], inputs: [{ name: "clip", link: 21 }] },
    { id: 8, type: "EmptyLatentImage", mode: 0, widgets_values: [1024, 1024, 1], inputs: [] },
    {
      id: 9,
      type: "KSampler",
      mode: 0,
      // Includes ComfyUI seed control_after_generate widget "randomize"!
      widgets_values: [123456, "randomize", 28, 6.5, "euler", "normal", 1.0],
      inputs: [
        { name: "model", link: 14 },
        { name: "positive", link: 15 },
        { name: "negative", link: 16 },
        { name: "latent_image", link: 17 },
      ],
    },
    { id: 10, type: "VAEDecode", mode: 0, inputs: [{ name: "samples", link: 18 }, { name: "vae", link: 19 }] },
    { id: 11, type: "LoadImage", mode: 0, widgets_values: ["ref.png", "image"], inputs: [] },
    { id: 12, type: "Note", mode: 0, widgets_values: ["ignore me"] },
    { id: 13, type: "SaveImage", mode: 0, widgets_values: ["ComfyUI"], inputs: [{ name: "images", link: 20 }] },
    { id: 14, type: "SaveImage", mode: 2, widgets_values: ["muted_node"], inputs: [] },
  ],
  links: [
    [10, 2, 0, 3, 0, "STRING"],
    [11, 1, 1, 3, 1, "CLIP"],
    [12, 3, 0, 4, 0, "CONDITIONING"],
    [13, 5, 0, 6, 0, "CONDITIONING"],
    [14, 1, 0, 9, 0, "MODEL"],
    [15, 6, 0, 9, 1, "CONDITIONING"],
    [16, 7, 0, 9, 2, "CONDITIONING"],
    [17, 8, 0, 9, 3, "LATENT"],
    [18, 9, 0, 10, 0, "LATENT"],
    [19, 1, 2, 10, 1, "VAE"],
    [20, 10, 0, 13, 0, "IMAGE"],
    [21, 1, 1, 7, 0, "CLIP"], // Second consumer of the same CLIP output, distinct cable.
  ],
};

describe("Workflow Graph Conversion, Params, Validation, SkillPacks & Zip Security", () => {
  let tmpRoot;
  let store;

  before(() => {
    logger.setStderrOutput(false);
    process.env.AGY_COMFYUI_NO_POINTER = "1";
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-comfy-wf-test-"));
    store = new PluginStore(tmpRoot);
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("converts UI graph with Set/Get, Reroute, PrimitiveNode, seed control_after_generate, and DynamicCombo V3", () => {
    const { format, apiPrompt } = convertWorkflowToApi(COMPLEX_UI_WORKFLOW);
    assert.equal(format, "ui");

    // Non-exec / muted nodes stripped
    assert.equal(apiPrompt["2"], undefined);
    assert.equal(apiPrompt["4"], undefined);
    assert.equal(apiPrompt["5"], undefined);
    assert.equal(apiPrompt["6"], undefined);
    assert.equal(apiPrompt["12"], undefined);
    assert.equal(apiPrompt["14"], undefined);

    assert.deepEqual(apiPrompt["3"].inputs.clip, ["1", 1]);
    assert.deepEqual(apiPrompt["7"].inputs.clip, ["1", 1]);

    // Primitive literal resolved
    assert.equal(apiPrompt["3"].inputs.text, "minimalist studio watch photo");
    // Set/Get + Reroute chain resolved back to CLIPTextEncode "3"
    assert.deepEqual(apiPrompt["9"].inputs.positive, ["3", 0]);
    // KSampler seed control_after_generate widget skipped properly!
    assert.equal(apiPrompt["9"].inputs.seed, 123456);
    assert.equal(apiPrompt["9"].inputs.steps, 28);
    assert.equal(apiPrompt["9"].inputs.cfg, 6.5);
    assert.equal(apiPrompt["9"].inputs.sampler_name, "euler");

    // V3 DynamicCombo flattening
    const flat = flattenDynamicComboInputs({
      noise_mode: { value: "gaussian", values: { std: 0.25, clamp: true } },
    });
    assert.equal(flat.noise_mode, "gaussian");
    assert.equal(flat.std, 0.25);
    assert.equal(flat.clamp, true);
  });

  test("extracts positive/negative prompts, Load Area slots, rounds integers, randomizes seed=-1 safely without mutating base workflow", () => {
    const { apiPrompt } = convertWorkflowToApi(COMPLEX_UI_WORKFLOW);
    const { params, loadArea } = extractWorkflowParams(apiPrompt);

    assert.ok(params.find((p) => p.key === "positive_prompt"));
    assert.ok(params.find((p) => p.key === "negative_prompt"));
    assert.equal(loadArea.length, 1);
    assert.equal(loadArea[0].slotId, "image_1");

    const { prompt: runPrompt } = applyWorkflowParams(apiPrompt, params, {
      positive_prompt: "luxury watch on marble",
      seed: -1,
      steps: 24.7,
      image_1: "custom_product.png",
    });

    assert.equal(runPrompt["3"].inputs.text, "luxury watch on marble");
    assert.equal(runPrompt["9"].inputs.steps, 25);
    assert.ok(typeof runPrompt["9"].inputs.seed === "number" && runPrompt["9"].inputs.seed > 0);
    assert.equal(runPrompt["11"].inputs.image, "custom_product.png");
    // Original apiPrompt untouched!
    assert.equal(apiPrompt["3"].inputs.text, "minimalist studio watch photo");
  });

  test("validates missing nodes, missing models, broken links, and connected subgraph components", () => {
    const api = convertWorkflowToApi(COMPLEX_UI_WORKFLOW).apiPrompt;
    const comps = findApiConnectedComponents(api);
    assert.equal(comps.length, 2); // main txt2img pipeline + standalone LoadImage

    const res = validateWorkflow(COMPLEX_UI_WORKFLOW, {
      objectInfo: {
        CheckpointLoaderSimple: {},
        CLIPTextEncode: {},
        EmptyLatentImage: {},
        VAEDecode: {},
        SaveImage: {},
        // Intentionally omit KSampler & LoadImage
      },
      modelsByFolder: {
        checkpoints: ["other_model.safetensors"],
      },
    });
    assert.equal(res.valid, false);
    assert.ok(res.missingNodes.includes("KSampler"));
    assert.equal(res.missingModels[0].value, "sdxl_base_v1.safetensors");
  });

  test("prevents silent workflow overwrite, supports zip preset roundtrip, and blocks ZipSlip / path traversal / unconfirmed asset delete", () => {
    const wf1 = importWorkflowJson(store, COMPLEX_UI_WORKFLOW, { name: "FLUX Product" });
    const wf2 = importWorkflowJson(store, COMPLEX_UI_WORKFLOW, { name: "FLUX Product" });
    assert.notEqual(wf1.id, wf2.id); // auto-suffixed "-2", never overwrote existing!

    writeSkillPackFile(store.paths.skillsDir, wf1.id, "references/tips.md", "# Tips\nUse CFG 6.5");
    const zip = exportWorkflowPresetZip(store, wf1.id);
    const reimported = importWorkflowPresetZip(store, zip.buffer, { nameOverride: "FLUX Restored" });
    assert.equal(
      readSkillPackFile(store.paths.skillsDir, reimported.id, "references/tips.md"),
      "# Tips\nUse CFG 6.5",
    );

    // Reject ZipSlip path traversal inside preset zip
    const evilZip = Buffer.from(
      zipSync({
        "workflow.json": strToU8(JSON.stringify(COMPLEX_UI_WORKFLOW)),
        "skill/../../pwned.txt": strToU8("nope"),
      }),
    );
    assert.throws(() => importWorkflowPresetZip(store, evilZip), /SecurityError/);

    // Reject path traversal in skillpack & path helper
    assert.throws(() => readSkillPackFile(store.paths.skillsDir, wf1.id, "../secret"), /SecurityError/);
    assert.throws(() => assertPathAuthorized("/etc/passwd", store.getAuthorizedDirs()), /SecurityError/);

    // Require confirm=true to delete assets
    store.saveAsset({
      id: "asset-test-1",
      jobId: "j1",
      promptId: "p1",
      workflowName: "wf",
      filename: "out.png",
      subfolder: "",
      type: "output",
      mimeType: "image/png",
      createdAt: new Date().toISOString(),
    });
    assert.throws(() => store.deleteAsset("asset-test-1", { confirm: false }), /confirm=true/);
    assert.equal(store.deleteAsset("asset-test-1", { confirm: true }), true);
  });
});
