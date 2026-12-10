import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildWorkflowRecord, gatherAnalyzeContextForWorkflow, validateWorkflow } from "../src/workflows/analyze.ts";
import { convertWorkflowToApi } from "../src/workflows/convert.ts";
import { extractWorkflowParams } from "../src/workflows/params.ts";
import { workflowParameterPage } from "../src/workflows/parameter-page.ts";
import { parseObjectInfoJson, validateSeed } from "../src/workflows/seed.ts";
import { ensureWorkflowSkillPack, MAX_SKILL_FILE_BYTES, writeSkillPackFile } from "../src/workflows/skillpack.ts";
import { exportWorkflowPresetZip } from "../src/workflows/transfer.ts";
import { mock } from "./scoped/engine/mock.mjs";

const max = Number.MAX_SAFE_INTEGER;
const canvasFixture = () => ({
  nodes: [
    { id: max, type: "scoped" },
    { id: 10001, type: "SaveImage", widgets_values: ["round21"], inputs: [{ name: "images", link: max }] },
  ],
  links: [[max, max, 0, 10001, 0, "IMAGE"]],
  definitions: { subgraphs: [{
    id: "scoped",
    nodes: [
      { id: max, type: "EmptyImage", widgets_values: [64, 64, 1, 0] },
      { id: 2, type: "ImageInvert", inputs: [{ name: "image", link: 1 }] },
      { id: 3, type: "SaveImage", widgets_values: ["inside"], inputs: [{ name: "images", link: 2 }] },
    ],
    links: [
      [1, max, 0, 2, 0, "IMAGE"],
      [2, 2, 0, 3, 0, "IMAGE"],
      [3, 2, 0, -20, 0, "IMAGE"],
    ],
  }] },
});
test("subgraphs allocate distinct exact IDs even beside the largest safe canvas IDs", () => {
  const canvas = canvasFixture();
  const baseline = structuredClone(canvas);
  const { apiPrompt } = convertWorkflowToApi(canvas);
  assert.equal(Object.keys(apiPrompt).length, 4);
  const outer = apiPrompt["10001"];
  const linkedId = outer.inputs.images[0];
  const invert = apiPrompt[linkedId];
  assert.equal(invert.class_type, "ImageInvert");
  assert.equal(apiPrompt[invert.inputs.image[0]].class_type, "EmptyImage");
  const internalSave = Object.values(apiPrompt).find(node => node.inputs.filename_prefix === "inside");
  assert.deepEqual(internalSave.inputs.images, [linkedId, 0]);
  assert.deepEqual(canvas, baseline);
});

test("contextual port names and reserved subgraph boundary IDs cannot silently rebind an edge", () => {
  const canvas = canvasFixture();
  canvas.nodes[0].outputs = [{ name: "stale", links: [max] }];
  canvas.definitions.subgraphs[0].outputs = [{ name: "image" }];
  assert.throws(() => convertWorkflowToApi(canvas), /no longer matches the definition/);
  // Omitting legacy port-name data still permits unambiguous slot-index routing.
  delete canvas.nodes[0].outputs[0].name;
  assert.equal(Object.keys(convertWorkflowToApi(canvas).apiPrompt).length, 4);
  canvas.definitions.subgraphs[0].nodes.push({ id: "-10", type: "EmptyImage" });
  assert.throws(() => convertWorkflowToApi(canvas), /virtual boundary IDs/);
});

const checkpointGraph = (name) => ({ "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: name } } });
const checkpointCatalog = (choices) => ({
  CheckpointLoaderSimple: { input: { required: { ckpt_name: ["COMBO", { options: choices }] } }, output: ["MODEL", "CLIP", "VAE"] },
});
test("only exact or uniquely alignable advertised models are reported as usable", async () => {
  const slash = "pack/sub/model.safetensors";
  const backslash = "pack\\sub\\model.safetensors";
  const mixed = "pack\\sub/model.safetensors";
  const graph = checkpointGraph(mixed);
  const all = checkpointCatalog([slash, backslash]);
  const diagnosis = validateWorkflow(graph, { objectInfo: all });
  assert.equal(diagnosis.valid, false);
  assert.equal(diagnosis.issues[0].code, "AMBIGUOUS_MODEL_NAME");
  assert.deepEqual(diagnosis.missingModels, []);
  assert.equal(validateWorkflow(checkpointGraph(slash), { objectInfo: all }).valid, true);
  const normalized = validateWorkflow(graph, { objectInfo: checkpointCatalog([12, slash, slash]) });
  assert.equal(normalized.valid, true);
  assert.equal(normalized.apiPrompt["1"].inputs.ckpt_name, slash);
  assert.equal(graph["1"].inputs.ckpt_name, mixed);

  const requests = [];
  const fakeDevice = {
    getEndpointSignal: () => new AbortController().signal,
    getObjectInfo: async () => checkpointCatalog([]),
    getModels: async folder => { requests.push(folder); return [mixed]; },
  };
  const context = await gatherAnalyzeContextForWorkflow(fakeDevice, graph);
  assert.deepEqual(requests, []);
  assert.equal(validateWorkflow(graph, { ...context, modelsByFolder: { checkpoints: [mixed] } }).issues[0].code, "MISSING_MODEL");
  // A model-folder inventory remains useful if the node did not publish any enum.
  fakeDevice.getObjectInfo = async () => ({ CheckpointLoaderSimple: { input: { required: { ckpt_name: ["STRING"] } } } });
  const fallback = await gatherAnalyzeContextForWorkflow(fakeDevice, graph);
  assert.deepEqual(requests, ["checkpoints"]);
  assert.equal(validateWorkflow(graph, fallback).valid, true);
});

const secret = "private-marker-never-in-parameter-index";
const seedGraph = {
  "8": { class_type: "RandomNoise", inputs: { noise_seed: "18446744073709551613" }, _meta: { title: secret } },
  "9": { class_type: "CLIPTextEncode", inputs: { text: secret } },
};
const seedCatalog = parseObjectInfoJson('{"RandomNoise":{"input":{"required":{"noise_seed":["INT",{"min":18446744073709551612,"max":18446744073709551615}]}},"output":["NOISE"]}}');
const expectedRange = { source: "live", min: "18446744073709551612", max: "18446744073709551615" };
test("model-visible seed ranges share live exact bounds and do not include saved values", () => {
  const { params } = extractWorkflowParams(seedGraph);
  const project = catalog => workflowParameterPage(params, { kind: "seed" }, catalog, seedGraph).items[0];
  assert.deepEqual(project(seedCatalog).seedRange, expectedRange);
  assert.equal(project(undefined).seedRange, undefined);
  assert.deepEqual(project({}).seedRange, { source: "unavailable" });
  assert.equal(JSON.stringify(project(seedCatalog)).includes(seedGraph["8"].inputs.noise_seed), false);
  assert.equal(JSON.stringify(project(seedCatalog)).includes(secret), false);
  const catalog = structuredClone(seedCatalog);
  const metadata = catalog.RandomNoise.input.required.noise_seed[1];
  Object.assign(metadata, { min: -9.5, max: 2.9 });
  assert.deepEqual(project(catalog).seedRange, { source: "live", min: "0", max: "2" });
  assert.equal(validateSeed(2, -9.5, 2.9), true);
  assert.equal(validateSeed(3, -9.5, 2.9), false);
  metadata.max = Number.MAX_SAFE_INTEGER + 1; // rounded API metadata is not evidence
  assert.deepEqual(project(catalog).seedRange, { source: "unavailable" });
  assert.equal(validateSeed(0, metadata.min, metadata.max), false);
});

test("oversized workflow presets stop at the cumulative budget instead of reading subsequent files", async t => {
  const skillsDir = await mkdtemp(path.join(os.tmpdir(), "agy-round21-preset-"));
  t.after(() => rm(skillsDir, { recursive: true, force: true }));
  const workflow = buildWorkflowRecord({ id: "preset", name: "Preset", rawWorkflow: seedGraph });
  const pack = ensureWorkflowSkillPack(skillsDir, workflow);
  const store = { getWorkflow: () => workflow, paths: { skillsDir } };
  assert.ok(exportWorkflowPresetZip(store, workflow.id).buffer.length > 0);
  const data = "a".repeat(MAX_SKILL_FILE_BYTES);
  for (let i = 0; i < 20; i++) writeSkillPackFile(skillsDir, workflow.id, `references/data-${i}.txt`, data);
  // A later file is not valid UTF-8; reaching it would fail for the wrong reason.
  await writeFile(path.join(pack.dir, "references", "zzz.txt"), Uint8Array.of(255));
  assert.throws(() => exportWorkflowPresetZip(store, workflow.id), /Preset zip exceeds size or entry limit/);
});

test("compiled MCP provides exact live seed bounds on a saved workflow without issuing mutations", { timeout: 15000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-round21-workflow-"));
  const device = await mock({ objectInfo: seedCatalog });
  const client = new Client({ name: "round21-workflow", version: "1" });
  t.after(async () => {
    await client.close();
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  const root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL("../", import.meta.url));
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(root, "dist", "mcp-server.mjs")], stderr: "pipe",
    env: { ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: path.join(home, "legacy"),
      AGY_COMFYUI_DATA_DIR: path.join(home, "native"), AGY_COMFYUI_NATIVE_HOST: "",
      AGY_COMFYUI_NO_POINTER: "1", AGY_COMFYUI_PREFLIGHT: "1" },
  }));
  const call = async (name, args) => {
    const result = await client.callTool({ name: "comfyui_" + name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  assert.equal((await call("connect", { url: device.base, autoDetect: false })).connected, true);
  const { workflow } = await call("import_workflow", { name: "Round21 range", workflowJson: seedGraph, autoValidate: false });
  const offline = await call("get_workflow", { workflowId: workflow.id, parameterView: { kind: "seed" } });
  assert.equal(offline.catalogState, "not_requested");
  assert.equal(offline.parameterPage.items[0].seedRange, undefined);
  const live = await call("get_workflow", { workflowId: workflow.id, liveChoices: true,
    parameterView: { kind: "seed", includeSeedRange: true } });
  assert.deepEqual(live.parameterPage.items.map(row => row.seedRange), [expectedRange]);
  assert.equal(JSON.stringify(live).includes(secret), false);
  assert.equal(JSON.stringify(live).includes(seedGraph["8"].inputs.noise_seed), false);
  assert.equal(device.posts.length, 0);
  assert.equal(device.uploads.length, 0);
});
