import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { applyOverrides, inspectWorkflow, validateWorkflow } from "../src/scoped/library/graph.ts";
import { convertWorkflowToApi } from "../src/workflows/convert.ts";
import { mock } from "./scoped/engine/mock.mjs";

const unknownWidget = (widgets_values, names = []) => ({
  nodes: [{ id: 1, type: "FixtureWidget", widgets_values,
    inputs: names.map(name => ({ name, widget: { name }, link: null })) }],
  links: [],
});
const node = (class_type, inputs) => ({ class_type, inputs });
const canvas = (type, widgets_values) => ({ nodes: [{ id: 1, type, widgets_values }], links: [] });

test("canvas conversion rejects unknown positional values instead of saving an altered graph", () => {
  assert.throws(() => convertWorkflowToApi(unknownWidget([10, 20], ["width"])), /identify all serialized widget positions.*Workflow \(API\)/);
  assert.throws(() => convertWorkflowToApi(unknownWidget([10, 20], ["width", "width"])), /identify all serialized widget positions/);
  const named = unknownWidget([10, 20], ["width", "height"]);
  assert.deepEqual(convertWorkflowToApi(named).apiPrompt["1"].inputs, { width: 10, height: 20 });
  assert.deepEqual(convertWorkflowToApi(unknownWidget({ width: 10, height: 20 })).apiPrompt["1"].inputs, { width: 10, height: 20 });
  const incomplete = { FixtureWidget: { input: { required: { width: ["INT"] } } } };
  assert.throws(() => convertWorkflowToApi(named, incomplete), /does not account for every serialized widget/);
  const exactApi = { "1": node("FixtureWidget", { width: 10, height: 20 }) };
  assert.deepEqual(convertWorkflowToApi({ workflow: named, output: exactApi }, incomplete),
    { format: "api", apiPrompt: exactApi });
});

test("built-in layouts keep executable options and consume only recognized legacy controls", () => {
  const convert = (type, values, catalog) => convertWorkflowToApi(canvas(type, values), catalog).apiPrompt["1"].inputs;
  assert.throws(() => convert("EmptyImage", [64, 64, 1, 0, "extra"]), /known layout does not account/);
  assert.throws(() => convert("ImageInvert", ["extra"]), /known layout does not account/);
  assert.throws(() => convert("LoadImage", ["example.png", { extension: "unknown" }]), /known layout does not account/);
  assert.deepEqual(convert("LoadImage", ["example.png", "image"]), { image: "example.png" });
  assert.deepEqual(convert("LoadImage", ["example.png"]), { image: "example.png" });
  const LoadImageMask = { input: { required: {
    image: [["example.png"], { image_upload: true }], channel: [["alpha", "red", "green", "blue"]],
  } } };
  assert.deepEqual(convert("LoadImageMask", ["example.png", "red", "image"]), { image: "example.png", channel: "red" });
  for (const values of [["example.png", "red", "image"], ["example.png", "image", "red"], ["example.png", "red"]])
    assert.deepEqual(convert("LoadImageMask", values, { LoadImageMask }), { image: "example.png", channel: "red" });

  for (const legacy of [[42, "fixed", 28, 6, "euler", "normal", 1], [42, false, 28, 6, "euler", "normal", 1],
    [42, 28, 6, "euler", "normal", 1]]) {
    assert.deepEqual(convert("KSampler", legacy),
      { seed: 42, steps: 28, cfg: 6, sampler_name: "euler", scheduler: "normal", denoise: 1 });
    const KSampler = { input: { required: { seed: ["INT"], steps: ["INT"], cfg: ["FLOAT"],
      sampler_name: [["euler"]], scheduler: [["normal"]], denoise: ["FLOAT"] } } };
    assert.equal(convert("KSampler", legacy, { KSampler }).steps, 28);
  }
  const PrimitiveInt = { input: { required: { value: ["INT", { control_after_generate: "fixed" }] } } };
  assert.deepEqual(convert("PrimitiveInt", [720, "fixed"]), { value: 720 });
  assert.deepEqual(convert("PrimitiveInt", [720, "fixed"], { PrimitiveInt }), { value: 720 });
  assert.deepEqual(convert("ModelSamplingAuraFlow", [1.73, "img_to_img_velocity"]),
    { shift: 1.73, sampling: "img_to_img_velocity" });
  assert.deepEqual(convert("CreateVideo", [24, 10, "HDR PQ", "420", "auto"]),
    { fps: 24, bit_depth: 10, color_space: "HDR PQ", chroma_subsampling: "420", codec: "auto" });
  assert.deepEqual(convert("CreateVideo", [24]), { fps: 24 });
});

test("guarded workflow inspection publishes only executable V3 branch keys", () => {
  const format = ["COMFY_DYNAMICCOMBO_V3", { options: [
    { key: "duplicate" },
    { key: "valid" },
    { key: "malformed", inputs: false },
    { key: "duplicate", inputs: { required: { encoding: ["STRING"] } } },
    { key: "also_valid", inputs: {} },
  ] }];
  const catalog = { SaveVideo: { input: { required: { format } }, output: [], output_node: true } };
  const graph = { "1": node("SaveVideo", { format: "valid" }) };
  assert.deepEqual(inspectWorkflow(graph, catalog).parameters.find(p => p.key === "1.format").options, ["valid", "also_valid"]);
  for (const bad of ["duplicate", "malformed"]) {
    assert.throws(() => applyOverrides(graph, { "1.format": bad }, catalog), /未唯一声明/);
    assert.match(validateWorkflow({ "1": node("SaveVideo", { format: bad }) }, catalog).errors.join(" "), /未唯一声明/);
  }
  assert.throws(() => applyOverrides(graph, { "1.format": "absent" }, catalog), /没有/);
  assert.equal(validateWorkflow(applyOverrides(graph, { "1.format": "also_valid" }, catalog), catalog).valid, true);
});

test("compiled MCP refuses a lossy canvas but saves the exact named-widget counterpart", { timeout: 15000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-round22-workflow-"));
  const device = await mock();
  const client = new Client({ name: "round22-workflow-input-proof", version: "1" });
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
  const call = (name, args) => client.callTool({ name: "comfyui_" + name, arguments: args });
  const read = result => result.structuredContent ?? JSON.parse(result.content[0].text);
  assert.equal(read(await call("connect", { url: device.base, autoDetect: false })).connected, true);
  const lossy = await call("import_workflow", {
    name: "Round22 lossy widgets", workflowJson: unknownWidget([10, 20], ["width"]), autoValidate: false,
  });
  assert.equal(lossy.isError, true);
  assert.match(JSON.stringify(lossy), /identify all serialized widget positions/);
  assert.equal(read(await call("list_workflows", {})).total, 0);
  const badCanvas = unknownWidget([10, 20], ["width"]);
  const plan = read(await call("validate_workflow", { workflowJson: badCanvas, checkRemoteServer: false, includePlan: true }));
  assert.equal(plan.valid, false);
  assert.equal(plan.staticValid, false);
  assert.match(JSON.stringify(plan.issues), /identify all serialized widget positions/);
  assert.equal((await call("run_workflow", { workflowJson: badCanvas, mode: "async" })).isError, true);
  const changedCore = await call("import_workflow", {
    name: "Round22 extended core layout", workflowJson: canvas("EmptyImage", [64, 64, 1, 0, "extra"]), autoValidate: false,
  });
  assert.equal(changedCore.isError, true);
  assert.match(JSON.stringify(changedCore), /layout does not account for every serialized widget|schema does not account for every serialized widget/);
  assert.equal(read(await call("list_workflows", {})).total, 0);

  const exactCanvas = unknownWidget([10, 20], ["width", "height"]);
  const success = read(await call("import_workflow", { name: "Round22 exact widgets", workflowJson: exactCanvas, autoValidate: false }));
  assert.equal(success.imported, true);
  const loaded = read(await call("get_workflow", { workflowId: success.workflow.id, includePromptGraph: true, liveChoices: false }));
  assert.deepEqual(loaded.apiPrompt["1"].inputs, { width: 10, height: 20 });
  assert.equal(device.posts.length, 0);
  assert.equal(device.uploads.length, 0);
});
