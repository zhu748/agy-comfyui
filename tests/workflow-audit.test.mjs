import assert from "node:assert/strict";
import test from "node:test";
import { convertWorkflowToApi } from "../src/workflows/convert.ts";
import { extractWorkflowParams, applyWorkflowParams } from "../src/workflows/params.ts";
import { inspectWorkflow } from "../src/scoped/library/graph.ts";

test("imports v1 canvas object links even without subgraphs and omits rgthree reroutes", () => {
  const canvas = {
    version: 1,
    nodes: [
      { id: 1, type: "EmptyImage", widgets_values: { width: 64, height: 64 } },
      { id: 2, type: "Reroute (rgthree)", inputs: [{ name: "in", link: 12 }] },
      { id: 3, type: "SaveImage", widgets_values: ["test"], inputs: [{ name: "images", link: 13 }] },
    ],
    links: [
      { id: 12, origin_id: 1, origin_slot: "0", target_id: 2, target_slot: "0", type: "IMAGE" },
      { id: 13, origin_id: 2, origin_slot: 0, target_id: 3, target_slot: 0, type: "IMAGE" },
    ],
  };
  assert.equal(convertWorkflowToApi(canvas).format, "ui");
  const graph = convertWorkflowToApi(canvas).apiPrompt;
  assert.deepEqual(Object.keys(graph), ["1", "3"]);
  assert.deepEqual(graph["3"].inputs, { filename_prefix: "test", images: ["1", 0] });
  assert.equal(canvas.nodes[2].inputs[0].link, 13);
});

test("uses an exact API graph from combined exports or nested wrappers", () => {
  const workflow = { nodes: [{ id: 1, type: "PreviewImage" }], links: [] };
  const output = { "40:9": { class_type: "PreviewImage", inputs: { images: ["11", 0] } } };
  assert.deepEqual(convertWorkflowToApi({ workflow, output }), { format: "api", apiPrompt: output });
  assert.deepEqual(convertWorkflowToApi({ output: { prompt: output } }), { format: "api", apiPrompt: output });
  assert.equal(convertWorkflowToApi({ workflow }).format, "ui");
});

const v3 = ["COMFY_DYNAMICCOMBO_V3", { options: [
  { key: "fit", inputs: { required: { width: ["INT"], crop: ["BOOLEAN"] } } },
  { key: "fixed", inputs: { required: { pixels: ["INT"] } } },
] }];

const objectInfo = {
  ResizeExample: {
    input: { required: { filter: ["STRING"], resize: v3, image: ["IMAGE"] } },
    input_order: { required: ["image", "resize", "filter"] },
  },
};

test("reads only the selected V3 combo widget branch without shifting trailing widgets", () => {
  const graph = {
    nodes: [
      { id: 1, type: "EmptyImage" },
      {
        id: 2, type: "ResizeExample", widgets_values: ["fit", 512, true, "lanczos"],
        inputs: [{ name: "image", link: 4 }],
      },
    ],
    links: [[4, 1, 0, 2, 0, "IMAGE"]],
  };
  assert.deepEqual(convertWorkflowToApi(graph, objectInfo).apiPrompt["2"].inputs, {
    resize: "fit", "resize.width": 512, "resize.crop": true, filter: "lanczos", image: ["1", 0],
  });
  graph.nodes[1].widgets_values = ["fixed", 4096, "bicubic"];
  assert.deepEqual(convertWorkflowToApi(graph, objectInfo).apiPrompt["2"].inputs, {
    resize: "fixed", "resize.pixels": 4096, filter: "bicubic", image: ["1", 0],
  });
  graph.nodes[1].widgets_values = ["unknown", 4096, "bicubic"];
  assert.throws(() => convertWorkflowToApi(graph, objectInfo), /2 \(ResizeExample\)\.resize.*Export the API workflow/);
});

test("flattens V3 envelope keys using the live schema and preserves explicit values", () => {
  const graph = { "1": { class_type: "ResizeExample", inputs: {
    resize: { value: "fit", values: { width: 512, crop: true } },
    "resize.width": 1024,
    filter: "lanczos",
  } } };
  assert.deepEqual(convertWorkflowToApi(graph, objectInfo).apiPrompt["1"].inputs, {
    resize: "fit", "resize.width": 1024, "resize.crop": true, filter: "lanczos",
  });
});

test("uses conditioning links rather than titles for prompt roles, and does not follow zeroed branches", () => {
  const graph = {
    "1": { class_type: "CLIPTextEncode", _meta: { title: "Negative (old name)" }, inputs: { text: "sunlit" } },
    "2": { class_type: "CLIPTextEncodeSDXLRefiner", inputs: { text: "blur" } },
    "3": { class_type: "ConditioningSetArea", inputs: { conditioning: ["2", 0] } },
    "4": { class_type: "ConditioningZeroOut", inputs: { conditioning: ["1", 0] } },
    "5": { class_type: "ConditioningCombine", inputs: { conditioning_1: ["3", 0], conditioning_2: ["4", 0] } },
    "6": { class_type: "KSampler", inputs: { positive: ["1", 0], negative: ["5", 0] } },
  };
  const { params } = extractWorkflowParams(graph);
  assert.equal(params.find(p => p.key === "positive_prompt")?.nodeId, "1");
  assert.equal(params.find(p => p.key === "negative_prompt")?.nodeId, "2");
  assert.equal(applyWorkflowParams(graph, params, { negative_prompt: "grain" }).prompt["2"].inputs.text, "grain");
  assert.equal(graph["2"].inputs.text, "blur");
  const guarded = inspectWorkflow(graph).parameters;
  assert.equal(guarded.find(p => p.key === "1.text")?.kind, "positive");
  assert.equal(guarded.find(p => p.key === "2.text")?.kind, "negative");
});

test("preserves a direct passthrough from a nested subgraph port to a downstream node", () => {
  const graph = {
    nodes: [
      { id: 1, type: "EmptyImage" },
      { id: 2, type: "wrap", inputs: [{ name: "image", link: 11 }] },
      { id: 3, type: "PreviewImage", inputs: [{ name: "images", link: 12 }] },
    ],
    links: [[11, 1, 0, 2, 0, "IMAGE"], [12, 2, 0, 3, 0, "IMAGE"]],
    definitions: { subgraphs: [
      { id: "wrap", nodes: [{ id: 1, type: "inner", inputs: [{ name: "image", link: 21 }] }],
        links: [[21, -10, 0, 1, 0, "IMAGE"], [22, 1, 0, -20, 0, "IMAGE"]] },
      { id: "inner", nodes: [], links: [
        { id: 31, origin_id: -10, origin_slot: "0", target_id: -20, target_slot: "0", type: "IMAGE" },
      ] },
    ] },
  };
  const converted = convertWorkflowToApi(graph).apiPrompt;
  assert.deepEqual(Object.keys(converted), ["1", "3"]);
  assert.deepEqual(converted["3"].inputs.images, ["1", 0]);
});

test("bypassing a node with a disconnected first socket does not replace it with a different linked socket", () => {
  const graph = {
    nodes: [
      { id: 1, type: "CLIPTextEncode", widgets_values: ["only second input"] },
      { id: 2, type: "ControlNetApplyAdvanced", mode: 4, inputs: [
        { name: "positive", type: "CONDITIONING", link: null },
        { name: "negative", type: "CONDITIONING", link: 11 },
      ], outputs: [
        { name: "positive", type: "CONDITIONING", links: [12] },
        { name: "negative", type: "CONDITIONING", links: [13] },
      ] },
      { id: 3, type: "KSampler", inputs: [
        { name: "positive", type: "CONDITIONING", link: 12 },
        { name: "negative", type: "CONDITIONING", link: 13 },
      ] },
    ],
    links: [[11, 1, 0, 2, 1, "CONDITIONING"], [12, 2, 0, 3, 0, "CONDITIONING"], [13, 2, 1, 3, 1, "CONDITIONING"]],
  };
  const { inputs } = convertWorkflowToApi(graph).apiPrompt["3"];
  assert.equal(Object.hasOwn(inputs, "positive"), false);
  assert.deepEqual(inputs.negative, ["1", 0]);
});
