import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { convertWorkflowToApi } from "../src/workflows/convert.ts";
import { mock } from "./scoped/engine/mock.mjs";
import { scopedWidthCanvas, siblingOnlyCanvas, widthsByOutput } from "./fresh17-workflow-set-scope.fixture.mjs";

const expected = { root: 64, first: 24, second: 48 };
test("reused nested subgraphs keep local setters and the root graph sees only its own", () => {
  const canvas = scopedWidthCanvas();
  const before = structuredClone(canvas);
  const { format, apiPrompt } = convertWorkflowToApi(canvas);
  assert.equal(format, "ui");
  assert.equal(Object.keys(apiPrompt).length, 6);
  assert.deepEqual(widthsByOutput(apiPrompt), expected);
  assert.deepEqual(canvas, before);
});

test("a sibling/child setter cannot supply a virtual input even when it is the only matching name", () => {
  const canvas = siblingOnlyCanvas();
  assert.throws(() => convertWorkflowToApi(canvas), /has 0 active setters .*nearest visible scope/);
  // Move the unbound root Get into a distinct sibling definition.
  const outer = canvas.definitions.subgraphs[0];
  const sibling = { ...outer.definitions.subgraphs[0], id: "reader-sibling" };
  canvas.definitions.subgraphs.push(sibling);
  canvas.nodes = canvas.nodes.filter(n => ![3, 4].includes(n.id));
  canvas.links = canvas.links.filter(l => l.id !== 2);
  canvas.links[0].origin_id = 10;
  canvas.nodes.push({ id: 10, type: "reader-sibling", outputs: [{ name: "image", links: [3] }] });
  assert.throws(() => convertWorkflowToApi(canvas), /has 0 active setters .*nearest visible scope/);
});

test("a nearer disconnected/disabled setter never silently rebinds to the parent", () => {
  for (const mode of [2, 4]) {
    const canvas = scopedWidthCanvas();
    canvas.definitions.subgraphs[0].nodes[0].mode = mode;
    assert.throws(() => convertWorkflowToApi(canvas), /nearest setter "canvas width" is inactive/);
  }
  const canvas = scopedWidthCanvas();
  const outer = canvas.definitions.subgraphs[0];
  outer.nodes.push({ id: 10, type: "SetNode", widgets_values: ["canvas width"] });
  assert.throws(() => convertWorkflowToApi(canvas), /has 2 active setters .*nearest visible scope/);
  outer.nodes[0].widgets_values = ["unused"];
  assert.throws(() => convertWorkflowToApi(canvas), /setter "canvas width" has no linked value/);
});

test("KJNodes and Easy Use variable namespaces are independent, while exact API output remains authoritative", () => {
  const canvas = scopedWidthCanvas();
  canvas.nodes[1].type = "easy setNode";
  assert.throws(() => convertWorkflowToApi(canvas), /has 0 active setters .*nearest visible scope/);
  canvas.nodes[2].type = "easy getNode";
  assert.deepEqual(widthsByOutput(convertWorkflowToApi(canvas).apiPrompt), expected);
  const api = { 1: { class_type: "EmptyImage", inputs: { width: 32 } } };
  assert.deepEqual(convertWorkflowToApi({ workflow: siblingOnlyCanvas(), output: api }).apiPrompt, api);
});

test("native MCP import and exact graph read preserve static subgraph width values; ambiguous canvas never reaches ComfyUI", { timeout: 15000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-fresh17-set-scope-"));
  const root = fileURLToPath(new URL("../", import.meta.url));
  const client = new Client({ name: "fresh17-workflow-set-scope", version: "1" });
  const def = (required, output, output_node = false) => ({ input: { required }, output, output_node, python_module: "nodes" });
  const device = await mock({ objectInfo: {
    EmptyImage: def({ width: ["INT"], height: ["INT"], batch_size: ["INT"], color: ["INT"] }, ["IMAGE"]),
    SaveImage: def({ images: ["IMAGE"], filename_prefix: ["STRING"] }, [], true),
  } });
  t.after(async () => { await client.close(); await device.stop(); await rm(home, { recursive: true, force: true }); });
  const args = process.env.AGY_WORKFLOW_SOURCE_TEST === "1" ? ["--import", "tsx", "src/mcp/server.ts"]
    : [path.join(process.env.AGY_BUNDLE_DIR || root, "dist/mcp-server.mjs")];
  await client.connect(new StdioClientTransport({ command: process.execPath, cwd: root, args, stderr: "pipe", env: {
    ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: path.join(home, "legacy"),
    AGY_COMFYUI_DATA_DIR: path.join(home, "native"), AGY_COMFYUI_NATIVE_HOST: "",
    AGY_COMFYUI_NO_POINTER: "1", AGY_COMFYUI_PREFLIGHT: "1",
  } }));
  const call = async (name, args) => {
    const reply = await client.callTool({ name: "comfyui_" + name, arguments: args });
    return reply.structuredContent ?? JSON.parse(reply.content[0].text);
  };
  assert.equal((await call("connect", { url: device.base, autoDetect: false })).connected, true);
  const imported = await call("import_workflow", { name: "Scoped widths", workflowJson: scopedWidthCanvas(), autoValidate: true });
  assert.equal(imported.imported, true, JSON.stringify(imported));
  assert.equal(imported.validation.valid, true, JSON.stringify(imported));
  const { id, updatedAt } = imported.workflow;
  const exact = await call("get_workflow", { workflowId: id, expectedWorkflowUpdatedAt: updatedAt, includePromptGraph: true });
  assert.deepEqual(widthsByOutput(exact.apiPrompt), expected);
  const invalid = await call("validate_workflow", { workflowJson: siblingOnlyCanvas(), expectedComfyUrl: device.base, checkRemoteServer: true });
  assert.equal(invalid.staticValid, false);
  assert.ok(invalid.issues.some(row => row.code === "INVALID_WORKFLOW" && /nearest visible scope/.test(row.message)));
  const attempted = await client.callTool({ name: "comfyui_run_workflow", arguments: {
    workflowJson: siblingOnlyCanvas(), mode: "async", expectedComfyUrl: device.base,
  } });
  assert.equal(attempted.isError, true);
  assert.match(attempted.content[0].text, /nearest visible scope/);
  assert.deepEqual(device.posts, []);
  assert.deepEqual(device.uploads, []);
});
