import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { enrichWorkflowParamsLive, extractWorkflowParams } from "../src/workflows/params.ts";
import { workflowEditorChoices, workflowEditorParameterPage, workflowParameterPage } from "../src/workflows/parameter-page.ts";
import { mock } from "./scoped/engine/mock.mjs";

const combo = options => ["COMBO", { options }];
const dynamic = (...branches) => ["COMFY_DYNAMICCOMBO_V3", { options: branches.map(([key, required]) => ({ key, inputs: { required } })) }];
const enumValues = Array.from({ length: 730 }, (_, i) => "choice-" + i);
const catalog = {
  SaveVideo: {
    input: { required: {
      format: dynamic(
        ["mp4", { codec: dynamic(
          ["h264", { encoding: combo(enumValues) }],
          ["av1", { encoding: dynamic(
            ["auto", {}], ["re-encode", { crf: ["FLOAT", { min: 0, max: 63, step: 1 }] }],
          ) }],
        ) }],
        ["webm", { codec: dynamic(["av1", {}], ["auto", {}]) }],
      ),
    } },
    output_node: true, output: ["VIDEO"], output_is_list: [false],
  },
};
const video = changes => ({ "2": { class_type: "SaveVideo", inputs: {
  video: ["1", 0], filename_prefix: "round18", format: "mp4", "format.codec": "av1",
  "format.codec.encoding": "re-encode", "format.codec.encoding.crf": 24, ...changes,
} } });
const find = (params, inputName) => params.find(p => p.inputName === inputName);
const row = (params, info, graph, inputName, query) => workflowParameterPage(params, {
  exactKeys: [find(params, inputName).key], includeChoices: true, ...query,
}, info, graph).items[0];

test("pages resolve dotted choices on the exact current nested branch without exposing graph values", () => {
  const loaded = video({ "format.codec": "h264", "format.codec.encoding": "PRIVATE-EXACT-VALUE" });
  const params = extractWorkflowParams(loaded).params;
  const encoding = find(params, "format.codec.encoding");
  encoding.choices = ["cached-wrong"];
  const first = row(params, catalog, loaded, encoding.inputName, { choiceOffset: 701, choiceLimit: 2 });
  assert.equal(first.choiceSource, "live");
  assert.equal(first.choiceCount, 730);
  assert.deepEqual(first.choicePage, { offset: 701, limit: 2, items: enumValues.slice(701, 703), nextOffset: 703, omittedCount: 0 });
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE-EXACT-VALUE|cached-wrong/);
  const actual = video();
  const current = row(params, catalog, actual, encoding.inputName);
  assert.deepEqual(current.choicePage.items, ["auto", "re-encode"]);
  const editor = workflowEditorChoices(params, encoding.key, {}, catalog, actual);
  assert.equal(editor.source, "live");
  assert.deepEqual(editor.items, ["auto", "re-encode"]);
  assert.deepEqual(row(params, catalog, undefined, encoding.inputName, { choiceOffset: 701, choiceLimit: 2 }), first);
  assert.deepEqual(row(params, undefined, actual, encoding.inputName).choicePage.items, ["cached-wrong"]);

  encoding.min = -10;
  const inactive = row(params, catalog, video({ format: "webm" }), encoding.inputName);
  assert.equal(inactive.choiceSource, "unavailable");
  assert.equal(inactive.choicePage, undefined);
  assert.equal(inactive.min, undefined);
  const inactiveEditor = workflowEditorParameterPage(params, { exactKeys: [encoding.key] }, catalog, video({ format: "webm" })).items[0];
  assert.equal(inactiveEditor.editable, false);
  const linkedSelector = row(params, catalog, video({ "format.codec": ["99", 0] }), encoding.inputName);
  assert.equal(linkedSelector.choiceSource, "unavailable");
  const ambiguous = structuredClone(catalog);
  ambiguous.SaveVideo.input.required.format[1].options.push(ambiguous.SaveVideo.input.required.format[1].options[0]);
  assert.equal(row(params, ambiguous, actual, encoding.inputName).choiceSource, "unavailable");
  assert.equal(find(enrichWorkflowParamsLive(params, ambiguous, actual), encoding.inputName).choices, undefined);
  assert.deepEqual(find(enrichWorkflowParamsLive(params, catalog, actual), encoding.inputName).choices, ["auto", "re-encode"]);
});

test("nested numeric bounds come only from the selected device schema", () => {
  const graph = video();
  const params = extractWorkflowParams(graph).params;
  const crf = find(params, "format.codec.encoding.crf");
  crf.max = 40;
  assert.equal(row(params, catalog, graph, crf.inputName).max, 63);
  assert.equal(row(params, catalog, graph, crf.inputName).step, 1);
  assert.equal(row(params, catalog, video({ "format.codec.encoding": "auto" }), crf.inputName).max, undefined);
  const inherited = structuredClone(catalog);
  const fields = inherited.SaveVideo.input.required;
  delete fields.format;
  Object.setPrototypeOf(fields, catalog.SaveVideo.input.required);
  assert.equal(row(params, inherited, graph, crf.inputName).choiceSource, "unavailable");
});

const root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL("..", import.meta.url));

async function openMcp(t, url) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-round18-branches-"));
  const client = new Client({ name: "agy-round18-branches", version: "1" });
  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.join(root, "dist", "mcp-server.mjs")], stderr: "pipe",
    env: { ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: path.join(home, "legacy"),
      AGY_COMFYUI_DATA_DIR: path.join(home, "native"), AGY_COMFYUI_NATIVE_HOST: "",
      AGY_COMFYUI_NO_POINTER: "1", AGY_COMFYUI_PREFLIGHT: "1" },
  }));
  const call = async (name, args) => {
    const response = await client.callTool({ name: "comfyui_" + name, arguments: args });
    assert.ok(!response.isError, response.content[0]?.text);
    return response.structuredContent ?? JSON.parse(response.content[0].text);
  };
  assert.equal((await call("connect", { url, autoDetect: false })).connected, true);
  return call;
}

async function checkMcp(t, url) {
  const call = await openMcp(t, url);
  const { workflow } = await call("import_workflow", { name: "Round18 branch readback",
    workflowJson: { "1": { class_type: "CreateVideo", inputs: { images: ["3", 0], fps: 24 } },
      "3": { class_type: "EmptyImage", inputs: { width: 64, height: 64, batch_size: 2, color: 0 } }, ...video() },
    autoValidate: false,
  });
  const model = await call("get_workflow", { workflowId: workflow.id, liveChoices: true,
    parameterView: { includeChoices: true, search: "format.codec.encoding" } });
  const modelRow = model.parameterPage.items.find(r => r.inputName === "format.codec.encoding");
  const quality = model.parameterPage.items.find(r => r.inputName === "format.codec.encoding.crf");
  assert.equal(model.catalogState, "available");
  assert.equal(modelRow.choiceSource, "live");
  assert.deepEqual(modelRow.choicePage.items, ["auto", "re-encode"]);
  assert.equal(quality.max, 63);
  assert.equal(modelRow.currentValue, undefined);
  const editor = await call("ui_workflow_action", { action: "read_editor", workflowId: workflow.id,
    expectedWorkflowUpdatedAt: workflow.updatedAt, editorView: { kind: "choices", key: modelRow.key, live: true, offset: 1, limit: 1 } });
  assert.equal(editor.choicePage.source, "live");
  assert.deepEqual(editor.choicePage.items, ["re-encode"]);
}

test("compiled MCP get_workflow and Studio branch picker read the active SaveVideo choices", { timeout: 15000 }, async t => {
  const fixture = await mock({ objectInfo: catalog });
  t.after(() => fixture.stop());
  await checkMcp(t, fixture.base);
  assert.ok(fixture.requests.includes("GET /object_info/SaveVideo"));
  assert.equal(fixture.posts.length, 0);
});

const real = process.env.AGY_ROUND18_REAL_URL;
test("compiled MCP round trip against official ComfyUI SaveVideo /object_info", { skip: !real, timeout: 15000 }, async t => {
  await checkMcp(t, real);
});
