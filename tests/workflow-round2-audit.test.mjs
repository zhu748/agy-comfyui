import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { strToU8, unzipSync, zipSync } from "fflate";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { mock } from "./scoped/engine/mock.mjs";
import { validateWorkflow } from "../src/workflows/analyze.ts";
import { convertWorkflowToApi } from "../src/workflows/convert.ts";
import { applyWorkflowParams, extractWorkflowParams } from "../src/workflows/params.ts";
import { exportWorkflowPresetZip, importWorkflowJson, importWorkflowPresetZip } from "../src/workflows/transfer.ts";
import { getWorkflowSkillDir, readSkillPackFile, writeSkillPackFile } from "../src/workflows/skillpack.ts";
import { validateWorkflow as validateScoped } from "../src/scoped/library/graph.ts";
import { checkNativeNodePolicy } from "../src/merged/node-policy.ts";
import { PluginStore } from "../src/store/store.ts";

function localStore(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-workflow-audit-"));
  const vars = { AGY_COMFYUI_NO_POINTER: "1", AGY_COMFY_HOME: path.join(root, "private") };
  const old = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  Object.assign(process.env, vars);
  t.after(() => {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return new PluginStore(path.join(root, "store"));
}

const imageCanvas = name => ({ nodes: [
  { id: 1, type: "LoadImage", widgets_values: [name, "image"] },
  { id: 2, type: "SaveImage", widgets_values: ["test"], inputs: [{ name: "images", link: 3 }] },
], links: [[3, 1, 0, 2, 0, "IMAGE"]] });

test("subgraph uses the promoted scalar of each instance and the exact host socket name", () => {
  const def = { id: "sub", inputs: [
    { name: "ignored", type: "STRING" }, { name: "prompt", type: "STRING" },
  ], outputs: [{ name: "conditioning" }], nodes: [
    { id: 1, type: "CLIPTextEncode", widgets_values: ["inner default"],
      inputs: [{ name: "text", link: 21 }] },
  ], links: [[21, -10, 1, 1, 0, "STRING"], [22, 1, 0, -20, 0, "CONDITIONING"]] };
  const view = (id, text) => ({
    id, type: "sub", widgets_values: [text],
    inputs: [{ name: "prompt", widget: { name: "hostPrompt" }, link: null }],
    outputs: [{ name: "conditioning" }],
  });
  const first = view(3, "first"),
    second = { ...view(4, "second"), widgets_values: { hostPrompt: "second" } };
  const graph = { nodes: [
    first, second,
    { id: 5, type: "KSampler", inputs: [{ name: "positive", link: 31 }, { name: "negative", link: 32 }] },
  ], links: [[31, 3, 0, 5, 0, "CONDITIONING"], [32, 4, 0, 5, 1, "CONDITIONING"]],
    definitions: { subgraphs: [def] } };
  const api = convertWorkflowToApi(graph).apiPrompt;
  const [positive] = api["5"].inputs.positive, [negative] = api["5"].inputs.negative;
  assert.equal(api[positive].inputs.text, "first");
  assert.equal(api[negative].inputs.text, "second");
  assert.deepEqual(first.widgets_values, ["first"]);
  const unsupported = structuredClone(graph);
  unsupported.nodes[0].properties = { proxyWidgets: [["1", "text"]] };
  assert.throws(() => convertWorkflowToApi(unsupported), /legacy proxy widgets.*Export Workflow \(API\)/);
});

test("canvas conversion rejects ambiguous virtual links instead of using whichever setter was scanned last", () => {
  const graph = { nodes: [
    { id: 1, type: "PrimitiveNode", widgets_values: ["one"] },
    { id: 2, type: "PrimitiveNode", widgets_values: ["two"] },
    { id: 3, type: "SetNode", widgets_values: ["same"], inputs: [{ name: "value", link: 31 }] },
    { id: 4, type: "SetNode", widgets_values: ["same"], inputs: [{ name: "value", link: 32 }] },
    { id: 5, type: "GetNode", widgets_values: ["same"] },
    { id: 6, type: "CLIPTextEncode", widgets_values: ["fallback"], inputs: [{ name: "text", link: 33 }] },
  ], links: [[31, 1, 0, 3, 0, "STRING"], [32, 2, 0, 4, 0, "STRING"], [33, 5, 0, 6, 0, "STRING"]] };
  assert.throws(() => convertWorkflowToApi(graph), /"same" has 2 active setters.*Export Workflow \(API\)/);
  graph.nodes[3].mode = 2;
  assert.equal(convertWorkflowToApi(graph).apiPrompt["6"].inputs.text, "one");
});

test("live class-specific model choices outrank the generic folder listing", () => {
  const graph = { "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "folder/model.safetensors" } },
    "2": { class_type: "ExtOutput", inputs: { model: ["1", 0] } } };
  const ctx = { objectInfo: {
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [["folder\\model.safetensors"]] } } },
      ExtOutput: { output_node: true },
    },
    modelsByFolder: { checkpoints: ["other.safetensors"] } };
  const result = validateWorkflow(graph, ctx);
  assert.equal(result.valid, true);
  assert.equal(result.apiPrompt["1"].inputs.ckpt_name, "folder\\model.safetensors");
  assert.equal(graph["1"].inputs.ckpt_name, "folder/model.safetensors");
  assert.equal(result.issues.some(i => i.code === "NO_OUTPUT_NODE"), false);
  ctx.objectInfo.CheckpointLoaderSimple.input.required.ckpt_name[0] = [];
  assert.deepEqual(validateWorkflow(graph, ctx).missingModels.map(x => x.value), ["folder/model.safetensors"]);
});

test("scoped and native preflight recognize the same cloud/custom implementation metadata", async t => {
  localStore(t);
  const graph = { "1": { class_type: "SaveImage", inputs: {} } };
  const def = { input: { required: {} }, output: [], output_node: true };
  for (const metadata of [
    { python_module: " C:\\Comfy\\Comfy_API_Nodes\\vendor " },
    { is_api_node: " TRUE " },
    { api_node: 1 },
  ]) {
    const catalog = { SaveImage: { ...def, ...metadata } };
    const result = validateScoped(graph, catalog, { trustedClasses: ["SaveImage"] });
    assert.equal(result.valid, false);
    assert.match(result.errors.join(" "), /API/);
    assert.equal((await checkNativeNodePolicy(graph, catalog, "http://127.0.0.1:8188")).valid, false);
  }
  const catalog = { SaveImage: { ...def, python_module: "/opt/COMFY/custom_nodes/local-override" } };
  assert.equal(validateScoped(graph, catalog).valid, false);
  assert.equal(validateScoped(graph, catalog, { trustedClasses: ["SaveImage"] }).valid, true);
  assert.equal((await checkNativeNodePolicy(graph, catalog, "http://127.0.0.1:8188")).untrustedNodes?.[0]?.classType, "SaveImage");
});

test("parameter aliases prefer wired prompts and direct overrides update the semantic receipt", () => {
  const graph = {
    "1": { class_type: "CLIPTextEncode", inputs: { text: "unwired" } },
    "2": { class_type: "CLIPTextEncode", inputs: { text: "actual prompt" } },
    "3": { class_type: "KSampler", inputs: { positive: ["2", 0], steps: 15 } },
    "4": { class_type: "RandomNoise", inputs: { noise_seed: 25 } },
  };
  const { params } = extractWorkflowParams(graph);
  assert.equal(params.find(p => p.key === "positive_prompt")?.nodeId, "2");
  assert.equal(params.find(p => p.key === "seed")?.nodeId, "4");
  assert.equal(applyWorkflowParams(graph, params, { prompt: "new prompt" }).prompt["2"].inputs.text, "new prompt");
  const { resolvedParams } = applyWorkflowParams(graph, params, { "4.noise_seed": 42 });
  assert.equal(resolvedParams.seed, 42);
  assert.equal(resolvedParams["4.noise_seed"], 42);
  assert.throws(() => applyWorkflowParams(graph, params, { steps: true }), /有限数值/);
  assert.throws(() => applyWorkflowParams(graph, params, { text: "which one?" }), /多个输入/);
});

test("preset re-import executes the exact edited API snapshot, preserves the canvas and regenerates parameters", t => {
  const store = localStore(t);
  const wf = importWorkflowJson(store, imageCanvas("original.png"), { name: "Source" });
  const changed = structuredClone(wf);
  changed.apiPrompt["1"].inputs.image = "edited.png";
  changed.params.find(p => p.key === "image_1").currentValue = "edited.png";
  store.upsertWorkflow(changed, { overwrite: true });
  writeSkillPackFile(store.paths.skillsDir, wf.id, "references/经验.txt", "original reference");
  const { buffer } = exportWorkflowPresetZip(store, wf.id);
  assert.ok(unzipSync(buffer)["api_prompt.json"]);
  const imported = importWorkflowPresetZip(store, buffer, { nameOverride: "Copy" });
  assert.equal(imported.sourceFormat, "ui");
  assert.deepEqual(imported.rawWorkflow, imageCanvas("original.png"));
  assert.equal(imported.apiPrompt["1"].inputs.image, "edited.png");
  const params = JSON.parse(readSkillPackFile(store.paths.skillsDir, imported.id, "references/parameters.json"));
  assert.equal(params.workflowId, imported.id);
  assert.equal(params.params.find(p => p.key === "image_1").currentValue, "edited.png");
  assert.equal(readSkillPackFile(store.paths.skillsDir, imported.id, "references/经验.txt"), "original reference");
});

test("unsafe or invalid preset metadata/text is rejected before creating a workflow", t => {
  const store = localStore(t);
  const source = strToU8(JSON.stringify(imageCanvas("image.png")));
  for (const [entries, reason] of [
    [{ "meta.json": strToU8('{"tags": "wrong"}') }, /metadata field: tags/],
    [{ "meta.json": strToU8('{"schemaVersion":999}') }, /unsupported schema version/],
    [{ "WORKFLOW.JSON": source }, /Duplicate preset archive path|canonical names/],
    [{ "skill/references/info.txt": new Uint8Array([0xC3, 0x28]) }, /UTF-8/],
  ]) {
    const payload = Buffer.from(zipSync({ "workflow.json": source, ...entries }));
    assert.throws(() => importWorkflowPresetZip(store, payload), reason);
    assert.equal(store.listWorkflows().length, 0);
  }
});

test("skill packs isolate long duplicate IDs and preserve reviewed references on index refresh", t => {
  const store = localStore(t);
  const name = "a".repeat(64);
  const first = importWorkflowJson(store, imageCanvas("first.png"), { name });
  const second = importWorkflowJson(store, imageCanvas("second.png"), { name });
  assert.equal(second.id, first.id + "-2");
  assert.notEqual(getWorkflowSkillDir(store.paths.skillsDir, first.id), getWorkflowSkillDir(store.paths.skillsDir, second.id));
  assert.equal(JSON.parse(readSkillPackFile(store.paths.skillsDir, first.id, "references/parameters.json")).workflowId, first.id);
  assert.equal(JSON.parse(readSkillPackFile(store.paths.skillsDir, second.id, "references/parameters.json")).workflowId, second.id);
  const secondPack = exportWorkflowPresetZip(store, second.id).buffer;
  assert.equal(importWorkflowPresetZip(store, secondPack, { overwrite: true }).id, second.id);
  assert.equal(store.getWorkflow(first.id).apiPrompt["1"].inputs.image, "first.png");
  writeSkillPackFile(store.paths.skillsDir, first.id, "SKILL.md", "owner notes");
  importWorkflowJson(store, imageCanvas("replacement.png"), { name, overwrite: true });
  assert.equal(readSkillPackFile(store.paths.skillsDir, first.id), "owner notes");
  assert.equal(JSON.parse(readSkillPackFile(store.paths.skillsDir, first.id, "references/parameters.json")).loadArea[0].filename, "replacement.png");
});

test("skill reader does not follow another pack's link or include aliased files", t => {
  const store = localStore(t);
  const first = importWorkflowJson(store, imageCanvas("first.png"), { name: "First" });
  const second = importWorkflowJson(store, imageCanvas("second.png"), { name: "Second" });
  const firstRef = path.join(getWorkflowSkillDir(store.paths.skillsDir, first.id), "references", "parameters.json");
  const next = getWorkflowSkillDir(store.paths.skillsDir, second.id);
  fs.linkSync(firstRef, path.join(next, "references", "linked.txt"));
  assert.throws(() => readSkillPackFile(store.paths.skillsDir, second.id, "references/linked.txt"), /independent, ordinary file/);
  // Creating symbolic links needs Developer Mode/admin on some Windows hosts.
  if (process.platform !== "win32") {
    fs.symlinkSync(path.dirname(firstRef), path.join(next, "other"), "dir");
    assert.throws(() => readSkillPackFile(store.paths.skillsDir, second.id, "other/parameters.json"), /SecurityError/);
  }
});

test("a missing linked input is not silently replaced with its saved widget value", () => {
  const graph = { nodes: [
    { id: 1, type: "CLIPTextEncode", widgets_values: ["stale"], inputs: [{ name: "text", link: 20 }] },
  ], links: [] };
  assert.throws(() => convertWorkflowToApi(graph), /link 20 is missing.*Export Workflow \(API\)/);
  graph.nodes.unshift({ id: 2, type: "PrimitiveNode", widgets_values: { value: "real" } });
  graph.links.push([20, 2, 0, 1, 0, "STRING"]);
  assert.equal(convertWorkflowToApi(graph).apiPrompt["1"].inputs.text, "real");
});

test("stdio run submits the same exact installed model spelling accepted by preflight", { timeout: 20_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-workflow-round2-stdio-"));
  const device = await mock({ objectInfo: {
    CheckpointLoaderSimple: {
      input: { required: { ckpt_name: [["models\\local.safetensors"]] } },
      output: ["MODEL", "CLIP", "VAE"], output_node: false,
    },
    EmptyImage: {
      input: { required: { width: ["INT"], height: ["INT"], batch_size: ["INT"], color: ["INT"] } },
      output: ["IMAGE"], output_node: false,
    },
    SaveImage: {
      input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } },
      output: [], output_node: true,
    },
  } });
  const client = new Client({ name: "workflow-round2-audit", version: "1" });
  const root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL("../", import.meta.url));
  t.after(async () => {
    await client.close().catch(() => {});
    await device.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(root, "dist", "mcp-server.mjs")], stderr: "pipe",
    env: { ...process.env, AGY_COMFYUI_DATA_DIR: path.join(dir, "store"),
      AGY_COMFY_HOME: path.join(dir, "private"), AGY_COMFYUI_NO_POINTER: "1", AGY_COMFYUI_PREFLIGHT: "1" },
  }));

  const call = (name, args) => client.callTool({ name: "comfyui_" + name, arguments: args });
  assert.ok(!(await call("connect", { url: device.base, autoDetect: false })).isError);
  const workflowJson = {
    "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "models/local.safetensors" } },
    "2": { class_type: "EmptyImage", inputs: { width: 64, height: 64, batch_size: 1, color: 0 } },
    "3": { class_type: "SaveImage", inputs: { images: ["2", 0], filename_prefix: "scale" } },
  };
  const submitted = await call("run_workflow", { workflowJson, idempotencyKey: "workflow-format-audit", mode: "async" });
  assert.ok(!submitted.isError, submitted.content[0]?.text);
  assert.equal(device.posts.length, 1);
  assert.equal(device.posts[0].prompt["1"].inputs.ckpt_name, "models\\local.safetensors");
  assert.equal(workflowJson["1"].inputs.ckpt_name, "models/local.safetensors");
});

test("preset destination conflicts reject an overwrite before either the graph or the authored files change", t => {
  const store = localStore(t);
  const original = importWorkflowJson(store, imageCanvas("first.png"), { name: "Existing" });
  const dir = getWorkflowSkillDir(store.paths.skillsDir, original.id);
  const pathToGraph = path.join(store.paths.workflowsDir, original.id + ".json");
  const beforeOnDisk = fs.readFileSync(pathToGraph, "utf8");
  writeSkillPackFile(store.paths.skillsDir, original.id, "references/first.txt", "existing authored reference");
  fs.mkdirSync(path.join(dir, "references", "blocked.txt"));
  const zip = Buffer.from(zipSync({
    "meta.json": strToU8(JSON.stringify({ id: original.id, name: original.name })),
    "workflow.json": strToU8(JSON.stringify(imageCanvas("replacement.png"))),
    "skill/references/first.txt": strToU8("replacement reference"),
    "skill/references/blocked.txt": strToU8("new reference, but already a directory"),
  }));
  assert.throws(() => importWorkflowPresetZip(store, zip, { overwrite: true }), /destination conflicts.*blocked\.txt/);
  assert.equal(store.getWorkflow(original.id).apiPrompt["1"].inputs.image, "first.png");
  assert.equal(fs.readFileSync(pathToGraph, "utf8"), beforeOnDisk);
  assert.equal(readSkillPackFile(store.paths.skillsDir, original.id, "references/first.txt"), "existing authored reference");
});

test("a late OS write failure names the committed workflow and does not recommend retrying the import", t => {
  const store = localStore(t);
  const zip = Buffer.from(zipSync({
    "workflow.json": strToU8(JSON.stringify(imageCanvas("fresh.png"))),
    "skill/references/first.txt": strToU8("already written"),
    "skill/references/late.txt": strToU8("would fail after commit"),
  }));
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (path.basename(to) === "late.txt") throw Error("simulated late filesystem error");
    return rename(from, to);
  });
  assert.throws(() => importWorkflowPresetZip(store, zip, { nameOverride: "Recoverable" }),
    /工作流已保存（ID: recoverable）.*技能包可能只写入了一部分.*不要直接重试导入/);
  assert.equal(store.getWorkflow("recoverable").apiPrompt["1"].inputs.image, "fresh.png");
  assert.equal(readSkillPackFile(store.paths.skillsDir, "recoverable", "references/first.txt"), "already written");
  assert.throws(() => readSkillPackFile(store.paths.skillsDir, "recoverable", "references/late.txt"), /not found/);
});

test("index write failure does not publish a new workflow in memory or create its skill pack", t => {
  const store = localStore(t);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === store.paths.storeFile) throw Error("simulated store replacement failure");
    return rename(from, to);
  });
  assert.throws(() => importWorkflowJson(store, imageCanvas("draft.png"), { name: "Not published" }),
    /工作流索引未能保存（ID: not-published）；原始工作流文件可能已写入/);
  assert.equal(store.getWorkflow("not-published"), undefined);
  assert.equal(fs.existsSync(getWorkflowSkillDir(store.paths.skillsDir, "not-published")), false);
});
