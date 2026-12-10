import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getPortLockDirs, probeComfyEndpoint, readPortLocks, selectBestComfyEndpoint } from "../src/comfyui/discovery.ts";
import { validateWorkflow } from "../src/workflows/analyze.ts";
import { convertWorkflowToApi } from "../src/workflows/convert.ts";
import { findApiConnectedComponents } from "../src/workflows/graph.ts";
import { applyWorkflowParams, extractWorkflowParams, extractWorkflowTopology } from "../src/workflows/params.ts";
import { applyOverrides, inspectWorkflow, validateWorkflow as validateScoped } from "../src/scoped/library/graph.ts";
import { mock } from "./scoped/engine/mock.mjs";

const catalog = {
  EmptyImage: { input: { required: { width: ["INT"], height: ["INT"], batch_size: ["INT"], color: ["INT"] } }, output: ["IMAGE"] },
  SaveImage: { input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } }, output: [], output_node: true },
};
const prompt = edge => ({
  "1": { class_type: "EmptyImage", inputs: { width: 64, height: 64, batch_size: 1, color: 0 } },
  "2": { class_type: "SaveImage", inputs: { images: edge, filename_prefix: "test" } },
});

test("static workflow validation, components, and topology agree on API link syntax", () => {
  const proper = prompt(["1", 0]);
  assert.equal(validateWorkflow(proper, { objectInfo: catalog }).valid, true);
  assert.equal(validateScoped(proper, catalog).valid, true);
  assert.equal(findApiConnectedComponents(proper).length, 1);
  assert.deepEqual(extractWorkflowTopology(proper)[1].inputs.images, { type: "link", fromNodeId: "1", fromSlot: 0 });
  for (const malformed of [[], ["1"], ["1", "0"], ["1", -1], ["1", .5], [1, 0], ["1", 0, 0]]) {
    const input = prompt(malformed);
    assert.equal(validateWorkflow(input).issues[0].code, "BROKEN_LINK", JSON.stringify(malformed));
    assert.equal(validateScoped(input, catalog).valid, false);
    assert.equal(findApiConnectedComponents(input).length, 2);
    assert.deepEqual(extractWorkflowTopology(input)[1].inputs.images, { type: "invalid_link" });
  }
  assert.match(validateWorkflow(prompt(["constructor", 0])).issues[0].message, /missing source node/);
  const wrongSlot = prompt(["1", 1]);
  assert.equal(validateWorkflow(wrongSlot).valid, true); // no device contract available
  assert.match(validateWorkflow(wrongSlot, { objectInfo: catalog }).issues[0].message, /unavailable output slot 1/);
});

test("nested canvas boundaries cannot hide a dangling origin or overwrite an output source", () => {
  const source = (id, width) => ({ id, type: "EmptyImage", widgets_values: [width, 64, 1, 0] });
  const sink = (id, link) => ({ id, type: "SaveImage", widgets_values: ["test"], inputs: [{ name: "images", link }] });
  const definition = {
    id: "sub", nodes: [source(1, 64), source(2, 128), { id: 3, type: "ImageInvert", inputs: [{ name: "image", link: 11 }] }],
    links: [[11, 1, 0, 3, 0, "IMAGE"], [12, 3, 0, -20, 0, "IMAGE"]],
  };
  const canvas = {
    nodes: [{ id: 1, type: "sub" }, sink(2, 21)], links: [[21, 1, 0, 2, 0, "IMAGE"]],
    definitions: { subgraphs: [definition] },
  };
  const valid = convertWorkflowToApi(canvas).apiPrompt;
  const invert = valid[valid["2"].inputs.images[0]];
  assert.equal(valid[invert.inputs.image[0]].inputs.width, 64);
  definition.links[0][1] = 404;
  assert.throws(() => convertWorkflowToApi(canvas), /link 11 refers to missing node 404/);
  definition.links[0][1] = 1;
  definition.links.push([13, 2, 0, -20, 0, "IMAGE"]);
  assert.throws(() => convertWorkflowToApi(canvas), /output slot 0 has multiple source links/);
});

test("a native SamplerCustom Boolean remains editable without changing KSamplerAdvanced combo semantics", () => {
  const canvas = { nodes: [
    { id: 1, type: "SamplerCustom", widgets_values: [true, "18446744073709551614", "fixed", 5.5] },
    { id: 2, type: "KSamplerAdvanced", widgets_values: ["enable", 42, "fixed", 10, 8, "euler", "normal", 0, 10, "disable"] },
  ], links: [] };
  const { apiPrompt } = convertWorkflowToApi(canvas);
  assert.deepEqual(apiPrompt["1"].inputs, {
    add_noise: true, noise_seed: "18446744073709551614", cfg: 5.5,
  });
  const { params } = extractWorkflowParams(apiPrompt);
  const first = params.find(p => p.nodeId === "1" && p.inputName === "add_noise");
  const second = params.find(p => p.nodeId === "2" && p.inputName === "add_noise");
  assert.equal(first.valueType, "boolean");
  assert.equal(second.valueType, "string");
  const set = applyWorkflowParams(apiPrompt, params, { [first.key]: false, [second.key]: "disable" });
  assert.equal(set.prompt["1"].inputs.add_noise, false);
  assert.equal(set.prompt["2"].inputs.add_noise, "disable");
  assert.equal(apiPrompt["1"].inputs.add_noise, true);
  assert.equal(inspectWorkflow(apiPrompt).parameters.find(p => p.key === "1.add_noise").type, "boolean");
  assert.equal(applyOverrides(apiPrompt, { "1.add_noise": false })["1"].inputs.add_noise, false);
});

test("Desktop discovery reads current Linux XDG state and verifies a dynamic endpoint", { skip: process.platform !== "linux" }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-desktop-discovery-"));
  const device = await mock();
  t.after(async () => {
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  t.mock.method(os, "homedir", () => home);
  const env = { ...process.env };
  t.after(() => {
    for (const key of ["XDG_STATE_HOME", "XDG_CONFIG_HOME", "COMFY_PORT_LOCK_DIR", "COMFYUI_URL", "COMFY_URL"]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  for (const key of ["XDG_STATE_HOME", "XDG_CONFIG_HOME", "COMFY_PORT_LOCK_DIR", "COMFYUI_URL", "COMFY_URL"]) delete process.env[key];
  const defaultPath = path.join(home, ".local", "state", "comfyui-desktop-2", "port-locks");
  const legacyPath = path.join(home, ".config", "Comfy Desktop", "port-locks");
  assert.deepEqual(getPortLockDirs(), [defaultPath, legacyPath]);
  process.env.XDG_STATE_HOME = path.join(home, "xdg-state");
  const current = path.join(process.env.XDG_STATE_HOME, "comfyui-desktop-2", "port-locks");
  await mkdir(current, { recursive: true });
  assert.deepEqual(getPortLockDirs(), [current]);
  await writeFile(path.join(current, `port-${device.port}.json`), JSON.stringify({
    pid: process.pid, installationName: "Test Desktop", timestamp: Date.now(),
  }));
  for (const [p, invalid] of [[1, {}], [2, { pid: "123" }], [3, { pid: 0 }], [4, []], [5, null]])
    await writeFile(path.join(current, `port-${p}.json`), JSON.stringify(invalid));
  assert.deepEqual(readPortLocks().map(x => x.port), [device.port]);
  const result = await selectBestComfyEndpoint({ timeoutMs: 2000 });
  assert.equal(result.selected?.url, device.base);
  assert.equal(result.selected?.installationName, "Test Desktop");
  assert.equal(result.selected?.source, "port_lock");
  assert.equal(device.posts.length, 0);
});

test("discovery probes an explicit /api mount only once per route", async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const status = await probeComfyEndpoint(`http://127.0.0.1:${server.address().port}/my-mount/api`);
  assert.equal(status.reachable, false);
  assert.deepEqual(requests, ["/my-mount/api/system_stats", "/my-mount/api/queue"]);
});

test("MCP stdio discovers the Linux desktop, checks links, and reads a saved sampler parameter", { timeout: 15000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-api-link-"));
  const device = await mock({ objectInfo: catalog });
  const client = new Client({ name: "api-link-test", version: "1" });
  t.after(async () => {
    await client.close();
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  const root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL("../", import.meta.url));
  const args = process.env.AGY_WORKFLOW_SOURCE_TEST === "1"
    ? ["--import", "tsx", "src/mcp/server.ts"]
    : [path.join(root, "dist", "mcp-server.mjs")];
  const desktop = process.platform === "linux";
  const state = path.join(home, "state-home");
  if (desktop) {
    const locks = path.join(state, "comfyui-desktop-2", "port-locks");
    await mkdir(locks, { recursive: true });
    await writeFile(path.join(locks, `port-${device.port}.json`), JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
  }
  await client.connect(new StdioClientTransport({
    command: process.execPath, args, stderr: "pipe",
    env: { ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: path.join(home, "legacy"),
      AGY_COMFYUI_DATA_DIR: path.join(home, "native"), AGY_COMFYUI_NATIVE_HOST: "",
      AGY_COMFYUI_NO_POINTER: "1", AGY_COMFYUI_PREFLIGHT: "1",
      XDG_STATE_HOME: state, COMFYUI_URL: "", COMFY_URL: "", COMFY_PORT_LOCK_DIR: "" },
  }));
  const call = (name, args) => client.callTool({ name: "comfyui_" + name, arguments: args });
  const read = result => result.structuredContent ?? JSON.parse(result.content[0].text);
  const connection = read(await call("connect", desktop ? { autoDetect: true } : { url: device.base, autoDetect: false }));
  assert.equal(connection.connected, true);
  assert.equal(connection.url, device.base);
  if (desktop) assert.equal(connection.discovered.find(x => x.url === device.base).source, "port_lock");
  const [good, bad] = await Promise.all([
    call("validate_workflow", { workflowJson: prompt(["1", 0]) }),
    call("validate_workflow", { workflowJson: prompt(["1", 1]) }),
  ]);
  assert.equal(read(good).valid, true);
  assert.equal(read(bad).valid, false);
  assert.equal(read(bad).issues[0].code, "BROKEN_LINK");
  assert.match(read(bad).issues[0].message, /unavailable output slot 1/);
  const saved = read(await call("import_workflow", {
    name: "Sampler Parameter", autoValidate: false, workflowJson: {
      nodes: [{ id: 1, type: "SamplerCustom", widgets_values: [true, 1, "fixed", 5.5] }],
      links: [],
    },
  }));
  assert.equal(saved.imported, true);
  const readback = read(await call("get_workflow", { workflowId: saved.workflow.id, parameterView: { search: "add_noise" } }));
  assert.equal(readback.parameterPage.items[0].valueType, "boolean");
  assert.equal(device.posts.length, 0);
  assert.equal(device.uploads.length, 0);
});
