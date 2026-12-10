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

const source = (id, width) => ({ id, type: "EmptyImage", widgets_values: [width, 64, 1, 0] });
const sink = (id, link) => ({ id, type: "SaveImage", widgets_values: ["test"], inputs: [{ name: "images", link }] });
const twoOutputs = () => ({
  nodes: [source(1, 64), source(2, 192), sink(3, 21), sink(4, 22)],
  links: [[21, 1, 0, 3, 0, "IMAGE"], [22, 2, 0, 4, 0, "IMAGE"]],
});

test("canvas conversion does not borrow a cable from another node or input slot", () => {
  const canvas = twoOutputs();
  assert.deepEqual(convertWorkflowToApi(canvas).apiPrompt["4"].inputs.images, ["2", 0]);
  canvas.nodes[3].inputs[0].link = 21;
  assert.throws(() => convertWorkflowToApi(canvas), /link 21 does not target node 4 input slot 0/);

  // Modern object rows store the same endpoint identity as legacy tuples.
  canvas.nodes[3].inputs[0].link = 22;
  canvas.links[1] = { id: 22, origin_id: "2", origin_slot: "0", target_id: "4", target_slot: "1", type: "IMAGE" };
  assert.throws(() => convertWorkflowToApi(canvas), /link 22 does not target node 4 input slot 0/);
});

test("canvas conversion checks every followed virtual input socket", () => {
  for (const type of ["Reroute (rgthree)", "bypass", "GetNode"]) {
    const canvas = twoOutputs();
    const input = { name: "image", type: "IMAGE", link: 23 };
    if (type === "GetNode") {
      canvas.nodes.push({ id: 5, type, widgets_values: ["image"] },
        { id: 6, type: "SetNode", widgets_values: ["image"], inputs: [input] });
      canvas.links.push([23, 2, 0, 6, 0, "IMAGE"]);
    } else {
      canvas.nodes.push({ id: 5, type, ...(type === "bypass" ? { mode: 4 } : {}), inputs: [input] });
      canvas.links.push([23, 2, 0, 5, 0, "IMAGE"]);
    }
    canvas.links[1][1] = 5;
    assert.deepEqual(convertWorkflowToApi(canvas).apiPrompt["4"].inputs.images, ["2", 0], type);
    input.link = 21;
    assert.throws(() => convertWorkflowToApi(canvas), /link 21 does not target node [56] input slot 0/, type);
  }
});

test("subgraph expansion cannot reconnect an orphan cable or hide a borrowed pointer", () => {
  const subgraph = {
    id: "sub", nodes: [
      { id: 1, type: "ImageInvert", inputs: [{ name: "image", link: 11 }] }, source(2, 64), sink(3, 12),
    ],
    links: [[11, -10, 0, 1, 0, "IMAGE"], [12, 2, 0, 3, 0, "IMAGE"], [13, 1, 0, -20, 0, "IMAGE"]],
  };
  const canvas = {
    nodes: [source(1, 64), { id: 2, type: "sub", inputs: [{ name: "image", link: 21 }] }, sink(3, 22)],
    links: [[21, 1, 0, 2, 0, "IMAGE"], [22, 2, 0, 3, 0, "IMAGE"]],
    definitions: { subgraphs: [subgraph] },
  };
  const api = convertWorkflowToApi(canvas).apiPrompt;
  assert.deepEqual(api[api["3"].inputs.images[0]].inputs.image, ["1", 0]);
  subgraph.nodes[0].inputs[0].link = 12;
  assert.throws(() => convertWorkflowToApi(canvas), /link 12 does not target node 1 input slot 0/);
  subgraph.nodes[0].inputs[0].link = null;
  assert.throws(() => convertWorkflowToApi(canvas), /link 11 has no matching socket at node 1 input slot 0/);
});

test("stdio workflow tools reject a stale canvas cable without saving or submitting it", { timeout: 15000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-canvas-link-"));
  const device = await mock({ objectInfo: {
    EmptyImage: { input: { required: { width: ["INT"], height: ["INT"], batch_size: ["INT"], color: ["INT"] } }, output: ["IMAGE"] },
    SaveImage: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } }, output: [], output_node: true },
  } });
  const client = new Client({ name: "canvas-link-test", version: "1" });
  const root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL("../", import.meta.url));
  t.after(async () => {
    await client.close();
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(root, "dist", "mcp-server.mjs")], stderr: "pipe",
    env: { ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: path.join(home, "legacy"),
      AGY_COMFYUI_DATA_DIR: path.join(home, "native"), AGY_COMFYUI_NATIVE_HOST: "",
      AGY_COMFYUI_NO_POINTER: "1", AGY_COMFYUI_PREFLIGHT: "1" },
  }));
  const call = (name, args) => client.callTool({ name: "comfyui_" + name, arguments: args });
  const read = result => result.structuredContent ?? JSON.parse(result.content[0].text);
  assert.ok(!(await call("connect", { url: device.base, autoDetect: false })).isError);
  const canvas = twoOutputs();
  const valid = await call("validate_workflow", { workflowJson: canvas });
  assert.ok(!valid.isError, valid.content[0]?.text);
  assert.equal(read(valid).valid, true, valid.content[0]?.text);
  canvas.nodes[3].inputs[0].link = 21;
  const validation = read(await call("validate_workflow", { workflowJson: canvas }));
  assert.equal(validation.staticValid, false);
  assert.equal(validation.issues[0].code, "INVALID_WORKFLOW");
  assert.match(validation.issues[0].message, /link 21 does not target node 4 input slot 0/);
  assert.ok((await call("import_workflow", { name: "Stale canvas", workflowJson: canvas, autoValidate: false })).isError);
  assert.ok((await call("run_workflow", { workflowJson: canvas, mode: "async" })).isError);
  assert.equal(read(await call("list_workflows", {})).total, 0);
  assert.equal(device.posts.length, 0);
  assert.equal(device.uploads.length, 0);
});
