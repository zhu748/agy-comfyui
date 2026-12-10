import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { findApiWorkflowCycle } from "../src/workflows/graph.ts";
import { validateWorkflow } from "../src/workflows/analyze.ts";
import { listOutputNodes } from "../src/workflows/outputs.ts";
import { validateWorkflow as validateScoped } from "../src/scoped/library/graph.ts";
import { mock } from "./scoped/engine/mock.mjs";

const node = (class_type, inputs = {}) => ({ class_type, inputs });
const def = (required, output, output_node = false) => ({
  input: { required }, output, output_node, python_module: "nodes",
});
const catalog = {
  ImageInvert: def({ image: ["IMAGE"] }, ["IMAGE"]),
  SaveImage: def({ images: ["IMAGE"], filename_prefix: ["STRING"] }, [], true),
};
const cyclic = {
  "1": node("SaveImage", { images: ["2", 0], filename_prefix: "fixture" }),
  "2": node("ImageInvert", { image: ["3", 0] }),
  "3": node("ImageInvert", { image: ["2", 0] }),
};

test("cycle detection reports a real closing socket, not a downstream output", () => {
  assert.deepEqual(findApiWorkflowCycle(cyclic), { nodeId: "3", inputName: "image" });
  for (const context of [{}, { objectInfo: catalog }]) {
    const check = validateWorkflow(cyclic, context);
    assert.equal(check.valid, false);
    assert.deepEqual(check.issues.map(({ code, severity, nodeId, inputName }) => ({ code, severity, nodeId, inputName })),
      [{ code: "GRAPH_CYCLE", severity: "error", nodeId: "3", inputName: "image" }]);
  }
  assert.deepEqual(validateScoped(cyclic, catalog).errors, ["工作流含循环引用。"]);
});

test("cycle scan is stack safe and distinguishes fan-in, dangling edges, and self-cycles", () => {
  const graph = Object.fromEntries(Array.from({ length: 12_000 }, (_, i) => [
    String(i),
    node("ImageInvert", i < 11_999 ? { image: [String(i + 1), 0] } : { image: ["missing", 0] }),
  ]));
  graph.output = node("Example", { first: ["0", 0], second: ["11799", 0] });
  assert.equal(findApiWorkflowCycle(graph), undefined);
  graph["11999"].inputs.image = ["11999", 0];
  assert.deepEqual(findApiWorkflowCycle(graph), { nodeId: "11999", inputName: "image" });
});

test("offline output hints recognize core WEBM and latent writers without authorizing output selection", () => {
  for (const classType of ["SaveWEBM", "SaveLatent"]) {
    const graph = { "1": node(classType) };
    const offline = validateWorkflow(graph);
    assert.equal(offline.issues.some(({ code }) => code === "NO_OUTPUT_NODE"), false);
    assert.deepEqual(offline.detectedMediaOutputs, classType === "SaveWEBM" ? ["SaveWEBM#1"] : []);
    assert.deepEqual(listOutputNodes(graph, {}), []);
    const objectInfo = { [classType]: def({}, []) };
    const live = validateWorkflow(graph, { objectInfo });
    assert.equal(live.issues.some(({ code }) => code === "NO_OUTPUT_NODE"), true);
    assert.deepEqual(live.detectedMediaOutputs, []);
    assert.deepEqual(listOutputNodes(graph, objectInfo), []);
  }
});

test("native MCP import explains why a retained draft cannot execute and never writes to ComfyUI", { timeout: 15000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-fresh16-workflow-"));
  const device = await mock({ objectInfo: catalog });
  const client = new Client({ name: "fresh16-workflow-import", version: "1" });
  t.after(async () => { await client.close(); await device.stop(); await rm(home, { recursive: true, force: true }); });
  const root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL("../", import.meta.url));
  const args = process.env.AGY_WORKFLOW_SOURCE_TEST === "1" ? ["--import", "tsx", "src/mcp/server.ts"] : [path.join(root, "dist/mcp-server.mjs")];
  await client.connect(new StdioClientTransport({ command: process.execPath, args, stderr: "pipe", env: {
    ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: path.join(home, "legacy"),
    AGY_COMFYUI_DATA_DIR: path.join(home, "native"), AGY_COMFYUI_NATIVE_HOST: "",
    AGY_COMFYUI_NO_POINTER: "1", AGY_COMFYUI_PREFLIGHT: "1",
  } }));
  const call = async (name, args) => {
    const r = await client.callTool({ name: "comfyui_" + name, arguments: args });
    return r.structuredContent ?? JSON.parse(r.content[0].text);
  };
  assert.equal((await call("connect", { url: device.base, autoDetect: false })).connected, true);
  const result = await call("import_workflow", { name: "Cycle repair draft", workflowJson: cyclic, autoValidate: true });
  assert.equal(result.imported, true);
  assert.equal(result.validation.valid, false);
  assert.ok(result.validation.issues.some(i => i.code === "GRAPH_CYCLE" && i.nodeId === "3" && i.inputName === "image"));
  const offline = await call("validate_workflow", { workflowId: result.workflow.id, checkRemoteServer: false, includePlan: true });
  assert.equal(offline.staticValid, false);
  assert.ok(offline.issues.some(i => /循环/.test(i.message)));
  assert.deepEqual(device.posts, []);
  assert.deepEqual(device.uploads, []);
});
