import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { applyOverrides, validateWorkflow } from "../src/scoped/library/graph.ts";
import { convertWorkflowToApi } from "../src/workflows/convert.ts";
import { resolveWorkflowInputSpec } from "../src/workflows/input-schema.ts";
import { mock } from "./scoped/engine/mock.mjs";

const makeCanvas = () => ({
  version: 1, nodes: [
    { id: 1, type: "EmptyImage", widgets_values: { width: 64, height: 64, batch_size: 1, color: 0 }, outputs: [{ name: "IMAGE" }] },
    { id: 2, type: "SaveImage", widgets_values: { filename_prefix: "round19" }, inputs: [{ name: "images", link: 3 }] },
  ],
  links: [{ id: 3, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0, type: "IMAGE" }],
});

const canvasCatalog = {
  EmptyImage: { input: { required: { width: ["INT"], height: ["INT"], batch_size: ["INT"], color: ["INT"] } }, output: ["IMAGE"] },
  SaveImage: { input: { required: { filename_prefix: ["STRING"], images: ["IMAGE"] } }, output: [], output_node: true },
};
const combo = (options) => ["COMFY_DYNAMICCOMBO_V3", { options }];
const dynamicCatalog = {
  SaveVideo: {
    input: { required: { format: combo([
      { key: "none" },
      { key: "auto", inputs: { required: { codec: ["STRING"] } } },
      { key: "auto", inputs: { required: { quality: ["INT"] } } },
    ]) } },
    output: [], output_node: true,
  },
};
const video = (inputs) => ({ "1": { class_type: "SaveVideo", inputs } });

test("flat canvas verifies both directions of root links and present origin slots before conversion", () => {
  const intact = makeCanvas();
  const snapshot = structuredClone(intact);
  assert.deepEqual(convertWorkflowToApi(intact).apiPrompt["2"].inputs.images, ["1", 0]);
  assert.deepEqual(intact, snapshot);

  for (const [mutate, expected] of [
    [c => { c.nodes[1].inputs[0].link = null; }, /no matching socket/],
    [c => { c.links[0].origin_slot = 9; }, /missing output slot 9/],
    [c => { c.links.push({ id: 7, origin_id: 1, origin_slot: 0, target_id: 9, target_slot: 0 }); }, /missing target node 9/],
    [c => { c.links.push({ id: 7 }); }, /Malformed canvas link at index 1/],
  ]) {
    const candidate = makeCanvas();
    mutate(candidate);
    assert.throws(() => convertWorkflowToApi(candidate), expected);
  }
});

test("referenced subgraphs retain malformed rows for validation and reject duplicate identities", () => {
  const canvas = makeCanvas();
  canvas.nodes[0].type = "sub";
  delete canvas.nodes[0].widgets_values;
  const inner = makeCanvas();
  inner.links = [[4, 1, 0, -20, 0, "IMAGE"]];
  inner.nodes.pop();
  const def = { id: "sub", outputs: [{ name: "IMAGE" }], nodes: inner.nodes, links: inner.links };
  canvas.definitions = { subgraphs: [def] };
  const expanded = convertWorkflowToApi(canvas).apiPrompt;
  assert.equal(expanded[expanded["2"].inputs.images[0]].class_type, "EmptyImage");
  def.links.push({ id: 99 });
  assert.throws(() => convertWorkflowToApi(canvas), /Malformed canvas link at index 1/);
  def.links.pop();
  canvas.definitions.subgraphs.push(structuredClone(def));
  assert.throws(() => convertWorkflowToApi(canvas), /duplicate canvas subgraph definition ID/);
});

test("ambiguous dynamic children are not advertised and their selectors are not admitted to execution", () => {
  const ambiguous = video({ format: "auto", "format.codec": "h264" });
  assert.deepEqual(resolveWorkflowInputSpec(dynamicCatalog.SaveVideo, "format.codec", () => "auto"), { dynamicPath: true });
  assert.equal(validateWorkflow(ambiguous, dynamicCatalog).valid, false);
  assert.match(validateWorkflow(ambiguous, dynamicCatalog).errors.join(" "), /未唯一声明/);
  assert.throws(() => applyOverrides(video({ format: "none" }), { "1.format": "auto" }, dynamicCatalog), /未唯一声明/);
  assert.throws(() => convertWorkflowToApi(video({ format: { value: "auto", values: { codec: "h264" } } }), dynamicCatalog), /ambiguous dynamic combo choice/);
  assert.throws(() => convertWorkflowToApi({ nodes: [{ id: 1, type: "SaveVideo", widgets_values: ["auto", "h264"] }], links: [] }, dynamicCatalog), /ambiguous dynamic combo choice/);
  assert.equal(validateWorkflow(video({ format: "none" }), dynamicCatalog).valid, true);
  assert.deepEqual(convertWorkflowToApi({ nodes: [{ id: 1, type: "SaveVideo", widgets_values: ["none"] }], links: [] }, dynamicCatalog).apiPrompt["1"].inputs, { format: "none" });
});

test("compiled MCP workflow tools report orphan and ambiguous branches without saves, uploads or prompts", { timeout: 15000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-round19-canvas-"));
  const device = await mock({ objectInfo: { ...canvasCatalog, ...dynamicCatalog } });
  const client = new Client({ name: "round19-canvas-branch-proof", version: "1" });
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
  assert.equal(read(await call("validate_workflow", { workflowJson: makeCanvas() })).valid, true);
  const candidate = makeCanvas();
  candidate.nodes[1].inputs[0].link = null;
  const invalid = await call("validate_workflow", { workflowJson: candidate, checkRemoteServer: false });
  assert.equal(read(invalid).staticValid, false);
  assert.match(read(invalid).issues[0].message, /no matching socket/);
  assert.equal((await call("import_workflow", { name: "R19 orphan cable", workflowJson: candidate, autoValidate: false })).isError, true);
  assert.equal((await call("run_workflow", { workflowJson: candidate, mode: "async" })).isError, true);
  const graph = video({ format: "auto", "format.codec": "h264" });
  const badBranch = read(await call("validate_workflow", { workflowJson: graph }));
  assert.equal(badBranch.valid, false);
  assert.match(JSON.stringify(badBranch.issues), /未唯一声明/);
  assert.equal((await call("run_workflow", { workflowJson: graph, mode: "async" })).isError, true);
  assert.equal(read(await call("list_workflows", {})).total, 0);
  assert.equal(device.posts.length, 0);
  assert.equal(device.uploads.length, 0);
});
