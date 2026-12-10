import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { convertWorkflowToApi } from "../src/workflows/convert.ts";
import { enrichWorkflowParamsLive, extractWorkflowParams } from "../src/workflows/params.ts";
import { workflowEditorChoices, workflowParameterPage } from "../src/workflows/parameter-page.ts";
import { mock } from "./scoped/engine/mock.mjs";

const makeCanvas = () => ({
  version: 1, nodes: [
    { id: 1, type: "EmptyImage", widgets_values: { width: 64, height: 64, batch_size: 1, color: 0 }, outputs: [{ name: "IMAGE", links: [3] }] },
    { id: 2, type: "SaveImage", widgets_values: { filename_prefix: "round20" }, inputs: [{ name: "images", link: 3 }] },
  ],
  links: [{ id: 3, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0, type: "IMAGE" }],
});

const combo = options => ["COMFY_DYNAMICCOMBO_V3", { options }];
const catalog = {
  EmptyImage: { input: { required: { width: ["INT"], height: ["INT"], batch_size: ["INT"], color: ["INT"] } }, output: ["IMAGE"] },
  SaveImage: { input: { required: { filename_prefix: ["STRING"], images: ["IMAGE"] } }, output: [], output_node: true },
  SaveVideo: {
    input: { required: { format: combo([
      { key: "mp4" },
      { key: "ambiguous" },
      { key: "broken", inputs: [] },
      { key: "webm", inputs: {} },
      { key: "ambiguous", inputs: {} },
    ]) } },
    output: [], output_node: true,
  },
};

const video = { "1": { class_type: "SaveVideo", inputs: { format: "webm" } } };

test("canvas link table and present source socket pointers must identify the same cables", () => {
  const canvas = makeCanvas();
  const expected = ["1", 0];
  assert.deepEqual(convertWorkflowToApi(canvas).apiPrompt["2"].inputs.images, expected);
  delete canvas.nodes[0].outputs[0].links;
  assert.deepEqual(convertWorkflowToApi(canvas).apiPrompt["2"].inputs.images, expected);
  for (const [pointers, message] of [
    [null, /absent from node 1 output slot 0/],
    [[], /absent from node 1 output slot 0/],
    [[8], /matching origin/],
    [[3, 3], /matching origin/],
    [[true], /matching origin/],
  ]) {
    canvas.nodes[0].outputs[0].links = pointers;
    assert.throws(() => convertWorkflowToApi(canvas), message);
  }
  const swapped = makeCanvas();
  swapped.nodes[0].outputs.push({ name: "duplicate IMAGE", links: [] });
  swapped.links[0].origin_slot = 1;
  assert.throws(() => convertWorkflowToApi(swapped), /matching origin/);
  // A complete API bundle is not reconstructed using stale optional canvas data.
  const api = convertWorkflowToApi(makeCanvas()).apiPrompt;
  assert.deepEqual(convertWorkflowToApi({ output: api, workflow: swapped }).apiPrompt, api);
});

test("referenced subgraphs verify source pointers in their own link namespace", () => {
  const root = makeCanvas();
  root.nodes[0].type = "nested";
  delete root.nodes[0].widgets_values;
  const inner = makeCanvas().nodes[0];
  inner.outputs[0].links = [10];
  const def = { id: "nested", outputs: [{ name: "IMAGE" }], nodes: [inner], links: [[10, 1, 0, -20, 0, "IMAGE"]] };
  root.definitions = { subgraphs: [def] };
  const graph = convertWorkflowToApi(root).apiPrompt;
  assert.equal(graph[graph["2"].inputs.images[0]].class_type, "EmptyImage");
  inner.outputs[0].links = [3];
  assert.throws(() => convertWorkflowToApi(root), /matching origin/);
});

test("live dynamic choice readers omit all ambiguous and malformed entries while keeping slot offsets", () => {
  const params = extractWorkflowParams(video).params;
  const format = params.find(p => p.inputName === "format");
  const { choiceCount, choicePage } = workflowParameterPage(params, {
    exactKeys: [format.key], includeChoices: true, choiceLimit: 3,
  }, catalog, video).items[0];
  assert.equal(choiceCount, 5);
  assert.deepEqual(choicePage, { offset: 0, limit: 3, items: ["mp4"], omittedCount: 2, nextOffset: 3 });
  assert.deepEqual(workflowEditorChoices(params, format.key, { offset: 3, limit: 2 }, catalog, video), {
    key: format.key, total: 5, offset: 3, limit: 2, items: ["webm"], omittedCount: 1, source: "live",
  });
  assert.deepEqual(enrichWorkflowParamsLive(params, catalog, video).find(p => p.key === format.key).choices, ["mp4", "webm"]);

  const excessive = structuredClone(catalog);
  excessive.SaveVideo.input.required.format[1].options = Array.from({ length: 2049 }, (_, i) => ({ key: String(i) }));
  const [oversized] = workflowParameterPage(params, { exactKeys: [format.key], includeChoices: true }, excessive, video).items;
  assert.equal(oversized.choiceSource, "unavailable");
  assert.equal(oversized.choicePage, undefined);
});

test("compiled MCP reads only usable choices; conflicting canvas cannot import or send a prompt", { timeout: 15000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-round20-workflow-"));
  const device = await mock({ objectInfo: catalog });
  const client = new Client({ name: "round20-workflow-evidence", version: "1" });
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
  const canvas = makeCanvas();
  assert.equal(read(await call("validate_workflow", { workflowJson: canvas })).valid, true);
  canvas.nodes[0].outputs[0].links = [];
  const invalid = read(await call("validate_workflow", { workflowJson: canvas, checkRemoteServer: false }));
  assert.equal(invalid.staticValid, false);
  assert.match(invalid.issues[0].message, /absent from node 1 output slot 0/);
  assert.equal((await call("import_workflow", { name: "R20 stale source", workflowJson: canvas, autoValidate: false })).isError, true);
  assert.equal((await call("run_workflow", { workflowJson: canvas, mode: "async" })).isError, true);
  assert.equal(read(await call("list_workflows", {})).total, 0);
  const { workflow } = read(await call("import_workflow", { name: "R20 selector", workflowJson: video, autoValidate: false }));
  assert.ok(workflow.id);
  const model = read(await call("get_workflow", { workflowId: workflow.id, liveChoices: true,
    parameterView: { includeChoices: true, search: "format", choiceLimit: 3 } }));
  const [format] = model.parameterPage.items;
  assert.equal(format.inputName, "format");
  assert.equal(format.choiceSource, "live");
  assert.deepEqual(format.choicePage.items, ["mp4"]);
  assert.equal(format.choicePage.omittedCount, 2);
  const editor = read(await call("ui_workflow_action", { action: "read_editor", workflowId: workflow.id,
    expectedWorkflowUpdatedAt: workflow.updatedAt,
    editorView: { kind: "choices", key: format.key, live: true, offset: 3, limit: 2 } }));
  assert.deepEqual(editor.choicePage.items, ["webm"]);
  assert.equal(editor.choicePage.omittedCount, 1);
  assert.equal(device.posts.length, 0);
  assert.equal(device.uploads.length, 0);
});
