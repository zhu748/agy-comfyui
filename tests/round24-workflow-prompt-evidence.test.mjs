import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { probeComfyEndpoint } from "../src/comfyui/discovery.ts";
import { configuredPrompt } from "../src/mcp/tools.ts";
import { applyOverrides, inspectWorkflow } from "../src/scoped/library/graph.ts";
import { promptRoles } from "../src/workflows/conditioning.ts";
import { applyWorkflowParams, extractWorkflowParams } from "../src/workflows/params.ts";

const node = (class_type, inputs) => ({ class_type, inputs });
const fixture = {
  1: node("CLIPTextEncode", { text: "unused positive" }),
  2: node("CLIPTextEncode", { text: "unused negative" }),
  3: node("PrimitiveStringMultiline", { value: "actual positive" }),
  4: node("CLIPTextEncode", { text: ["3", 0] }),
  5: node("CLIPTextEncode", { text: "actual negative" }),
  6: node("ConditioningSetProperties", { cond_NEW: ["4", 0], strength: 1, set_cond_area: "default" }),
  7: node("PairConditioningSetPropertiesAndCombine", {
    positive: ["5", 0], positive_NEW: ["5", 0],
    negative: ["6", 0], negative_NEW: ["6", 0], strength: 1, set_cond_area: "default",
  }),
  8: node("PairConditioningSetPropertiesAndCombine", {
    positive: ["1", 0], positive_NEW: ["1", 0],
    negative: ["2", 0], negative_NEW: ["2", 0], strength: 1, set_cond_area: "default",
  }),
  9: node("KSampler", { positive: ["7", 1], negative: ["7", 0] }),
};
fixture[2]._meta = { title: "Negative" };

const shared = {
  1: node("CLIPTextEncode", { text: "unused" }),
  2: node("PrimitiveString", { value: "shared scalar" }),
  3: node("CLIPTextEncode", { text: ["2", 0] }),
  4: node("KSampler", { positive: ["3", 0], negative: ["3", 0] }),
};

test("shared primitive aliases never redirect to an unused literal or select among ambiguous active inputs", () => {
  const { params } = extractWorkflowParams(shared);
  const orphan = params.find(p => p.nodeId === "1");
  assert.notEqual(orphan.key, "positive_prompt");
  for (const alias of ["positive_prompt", "negative_prompt", "prompt"]) {
    const { prompt } = configuredPrompt(shared, params, { [alias]: "next" });
    assert.equal(prompt[1].inputs.text, "unused");
    assert.equal(prompt[2].inputs.value, "next");
    assert.deepEqual(prompt[3].inputs.text, ["2", 0]);
  }
  assert.equal(configuredPrompt(shared, params, { positive_prompt: "same", negative_prompt: "same" }).prompt[2].inputs.value, "same");
  assert.throws(() => configuredPrompt(shared, params, { positive_prompt: "one", negative_prompt: "two" }), /不能单独覆盖不同值/);
  assert.throws(() => configuredPrompt(shared, params, { prompt: "one", "2.value": "two" }), /冲突/);
  const archived = [{ ...orphan, key: "positive_prompt" }];
  for (const alias of ["prompt", "positive_prompt", "negative_prompt"])
    assert.throws(() => configuredPrompt(shared, archived, { [alias]: "no edit" }), /重新导入/);
  assert.equal(configuredPrompt(shared, archived, { "2.value": "exact" }).prompt[2].inputs.value, "exact");

  const ambiguous = { ...shared,
    5: node("PrimitiveStringMultiline", { value: "another" }),
    6: node("CLIPTextEncode", { text: ["5", 0] }),
    7: node("KSampler", { positive: ["6", 0], negative: ["6", 0] }),
  };
  assert.throws(() => configuredPrompt(ambiguous, extractWorkflowParams(ambiguous).params, { prompt: "ambiguous" }), /不唯一/);
});

test("known conditioning slots trace crossed branches to the editable primitive, not disconnected encoders", () => {
  assert.deepEqual([...promptRoles(fixture)].map(([id, roles]) => [id, [...roles]]).sort(),
    [["3", ["positive"]], ["4", ["positive"]], ["5", ["negative"]]]);
  const { params } = extractWorkflowParams(fixture);
  assert.equal(params.find(p => p.key === "positive_prompt").nodeId, "3");
  assert.equal(params.find(p => p.key === "negative_prompt").nodeId, "5");
  const { prompt } = applyWorkflowParams(fixture, params, { prompt: "next", negative_prompt: "exclude" });
  assert.equal(prompt[3].inputs.value, "next");
  assert.equal(prompt[5].inputs.text, "exclude");
  assert.deepEqual(prompt[4].inputs.text, ["3", 0]);
  assert.equal(prompt[1].inputs.text, "unused positive");
  assert.equal(prompt[2].inputs.text, "unused negative");
  const p = inspectWorkflow(fixture).parameters;
  assert.deepEqual(p.filter(x => ["positive", "negative"].includes(x.kind)).map(x => [x.key, x.kind]),
    [["3.value", "positive"], ["5.text", "negative"]]);
  assert.equal(applyOverrides(fixture, { "3.value": "other" })[3].inputs.value, "other");
});

test("a primitive at the wrong slot or behind a zeroed branch has no conditioning role; Wan slot two keeps negative text", () => {
  const graph = structuredClone(fixture);
  graph[4].inputs.text = ["3", 1];
  assert.equal(promptRoles(graph).has("3"), false);
  graph[4].inputs.text = ["3", 0];
  graph[6] = node("ConditioningZeroOut", { conditioning: ["4", 0] });
  assert.equal(promptRoles(graph).has("3"), false);
  graph[7] = node("WanPhantomSubjectToVideo", { positive: ["1", 0], negative: ["5", 0] });
  graph[9] = node("KSampler", { negative: ["7", 2] });
  assert.deepEqual([...promptRoles(graph)].map(([id, roles]) => [id, [...roles]]), [["5", ["negative"]]]);
});

test("MCP import and AI parameter projection advertise the actual editable prompt sockets", { timeout: 15000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-r24-workflow-"));
  const client = new Client({ name: "round24-workflow-proof", version: "1" });
  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  const root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL("../", import.meta.url));
  const args = process.env.AGY_WORKFLOW_SOURCE_TEST === "1"
    ? ["--import", "tsx", "src/mcp/server.ts"]
    : [path.join(root, "dist", "mcp-server.mjs")];
  await client.connect(new StdioClientTransport({
    command: process.execPath, args, stderr: "pipe",
    env: { ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: path.join(home, "legacy"),
      AGY_COMFYUI_DATA_DIR: path.join(home, "native"), AGY_COMFYUI_NATIVE_HOST: "",
      AGY_COMFYUI_NO_POINTER: "1", AGY_COMFYUI_PREFLIGHT: "1" },
  }));
  const call = async (name, args) => {
    const result = await client.callTool({ name: "comfyui_" + name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
  const { workflow } = await call("import_workflow", { name: "Slot-aware graph", workflowJson: fixture, autoValidate: false });
  const { parameterPage } = await call("get_workflow", {
    workflowId: workflow.id, parameterView: { search: "prompt" }, liveChoices: false,
  });
  assert.equal(parameterPage.items.find(p => p.key === "positive_prompt").nodeId, "3");
  assert.equal(parameterPage.items.find(p => p.key === "positive_prompt").inputName, "value");
  assert.equal(parameterPage.items.find(p => p.key === "negative_prompt").nodeId, "5");
  assert.doesNotMatch(JSON.stringify(parameterPage), /actual (positive|negative)/);

  const { workflow: sharedSaved } = await call("import_workflow", {
    name: "Shared actual scalar", workflowJson: shared, autoValidate: false,
  });
  const options = { workflowId: sharedSaved.id, checkRemoteServer: false, includePlan: true };
  const applied = await call("validate_workflow", { ...options, params: { prompt: "same", negative_prompt: "same" } });
  assert.equal(applied.staticValid, true);
  assert.deepEqual(applied.executionPlan.parameterEffects.changedNodeIds, ["2"]);
  const conflict = await call("validate_workflow", { ...options, params: { positive_prompt: "one", negative_prompt: "two" } });
  assert.equal(conflict.staticValid, false);
  assert.match(JSON.stringify(conflict.issues), /不能单独覆盖不同值/);
});

test("an immediate healthy stats response issues no potentially expensive device queue queries", async t => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const route = new URL(url).pathname;
    requests.push(route);
    if (route === "/system_stats")
      return Response.json({ system: {}, devices: [] });
    return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason)));
  });
  const result = await probeComfyEndpoint("http://127.0.0.1:8188", 1000);
  assert.equal(result.reachable, true);
  assert.deepEqual(requests, ["/system_stats", "/api/system_stats"]);
});

test("a stalled proxy root cannot hide a healthy /api mount or keep its losing read open", async t => {
  let rootClosed;
  const closed = new Promise(resolve => { rootClosed = resolve; });
  let markRootSeen;
  const rootSeen = new Promise(resolve => { markRootSeen = resolve; });
  const server = createServer(async (req, res) => {
    if (req.url === "/system_stats") {
      res.on("close", rootClosed);
      markRootSeen();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write("{"); // stalled response body
    } else if (req.url === "/api/queue") {
      await rootSeen; // deterministic even on a scheduler with unusual ordering
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const url = "http://127.0.0.1:" + server.address().port;
  assert.equal((await probeComfyEndpoint(url, 1200)).reachable, true);
  const aborted = await Promise.race([closed.then(() => true), new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), 1500); timer.unref();
  })]);
  assert.equal(aborted, true);
});
