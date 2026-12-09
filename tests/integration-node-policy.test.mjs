import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mock } from "./scoped/engine/mock.mjs";
import {
  checkNativeNodePolicy,
  setNativeNodeTrust,
} from "../.test-dist/merged/node-policy.js";
const root = path.resolve(
  process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL("../", import.meta.url)),
);
const node = (extras = {}) => ({
  input: { required: { text: ["STRING"] } },
  output: [],
  output_node: true,
  python_module: "nodes",
  ...extras,
});
const graph = (cls = "LocalBadge") => ({
  1: { class_type: cls, inputs: { text: "offline fixture" } },
});
test("device class allowlist is exact + endpoint-bound; live cloud flags/module always win, empty catalog never authorizes", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-node-grants-")),
    old = process.env.AGY_COMFY_HOME;
  process.env.AGY_COMFY_HOME = home;
  t.after(async () => {
    if (old === undefined) delete process.env.AGY_COMFY_HOME;
    else process.env.AGY_COMFY_HOME = old;
    await rm(home, { recursive: true, force: true });
  });
  const url = "http://127.0.0.1:8188",
    custom = node({ python_module: "custom_nodes.local_test" });
  assert.equal(
    (await checkNativeNodePolicy(graph(), { LocalBadge: custom }, url)).valid,
    false,
  );
  await setNativeNodeTrust("LocalBadge", true, url);
  assert.equal(
    (await checkNativeNodePolicy(graph(), { LocalBadge: custom }, url)).valid,
    true,
  );
  assert.equal(
    (
      await checkNativeNodePolicy(
        graph(),
        { LocalBadge: custom },
        "http://127.0.0.1:8000",
      )
    ).valid,
    false,
  );
  for (const flag of [
    { api_node: true },
    { is_api_node: true },
    { python_module: "comfy_api_nodes.nodes_test" },
  ]) {
    const r = await checkNativeNodePolicy(
      graph(),
      { LocalBadge: node(flag) },
      url,
    );
    assert.equal(r.valid, false);
    assert.match(r.errors.join(";"), /云端|API/);
  }
  // Even a whitelisted built-in name shadowed by a local extension is not inherently trusted.
  const shape = node({ python_module: "custom_nodes.override" });
  assert.equal(
    (await checkNativeNodePolicy(graph("SaveImage"), { SaveImage: shape }, url))
      .valid,
    false,
  );
  assert.equal(
    (await checkNativeNodePolicy(graph(), undefined, url)).liveValidated,
    false,
  );
  assert.equal((await checkNativeNodePolicy(graph(), {}, url)).valid, false);
});

test(
  "packaged stdio: raw and saved validation against live device, local consent for custom graph, revoke before retry; rejected calls post zero prompts",
  { timeout: 25000 },
  async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "agy-node-policy-mcp-"));
    const catalog = {
      LocalBadge: node({ python_module: "custom_nodes.local_test" }),
      CloudBadge: node({ is_api_node: true }),
    };
    const sim = await mock({ objectInfo: catalog }),
      env = {
        ...process.env,
        AGY_COMFY_HOME: path.join(dir, "private"),
        AGY_COMFYUI_DATA_DIR: path.join(dir, "native"),
        AGY_COMFYUI_NO_POINTER: "1",
        AGY_COMFYUI_PREFLIGHT: "1",
      };
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(root, "dist/mcp-server.mjs")],
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "integrated-node-policy", version: "1" });
    await client.connect(transport);
    t.after(async () => {
      await client.close().catch(() => {});
      await sim.stop();
      await rm(dir, { recursive: true, force: true });
    });
    const call = (name, a) =>
      client.callTool({ name: "comfyui_" + name, arguments: a });
    const data = (r) =>
      JSON.parse(r.content.find((c) => c.type === "text").text);
    assert.ok(
      !(await call("connect", { url: sim.base, autoDetect: false })).isError,
    );
    const local = (flag, cls) =>
      execFileSync(
        process.execPath,
        [
          path.join(root, "dist/scoped/configure.mjs"),
          flag,
          cls,
          "--device-url",
          sim.base,
        ],
        { env, stdio: "pipe" },
      );
    local("--trust-device-node", "CloudBadge"); // still cannot authorize a server-declared cloud node
    const badGraph = graph("CloudBadge");
    const invalid = await call("validate_workflow", { workflowJson: badGraph });
    assert.equal(JSON.stringify(data(invalid)).includes('"valid":false'), true);
    const saved = await call("import_workflow", {
      name: "cloud-fixture",
      workflowJson: badGraph,
      autoValidate: false,
    });
    assert.ok(!saved.isError);
    const savedId = data(saved).workflow.id;
    for (const args of [
      { workflowId: savedId },
      { workflowJson: badGraph },
      { workflowJson: graph("missingClass") },
      { workflowJson: graph() },
    ]) {
      const r = await call("run_workflow", { ...args, mode: "async" });
      assert.ok(r.isError);
      assert.equal(sim.posts.length, 0);
    }
    // Only the operator CLI, not a field inside an MCP run, can grant this local implementation.
    local("--trust-device-node", "LocalBadge");
    const malformed = await call("run_workflow", {
      workflowJson: { 1: { class_type: "LocalBadge", inputs: {} } },
      mode: "async",
    });
    assert.ok(malformed.isError);
    assert.equal(sim.posts.length, 0);
    const ok = await call("run_workflow", {
      workflowJson: graph(),
      mode: "async",
    });
    assert.ok(!ok.isError, JSON.stringify(ok));
    const j = data(ok).job;
    assert.equal(sim.posts.length, 1);
    sim.finish(sim.posts[0].id, { outputs: {} });
    const done = await call("wait_job", { jobId: j.id, timeoutSec: 5 });
    assert.ok(!done.isError);
    local("--untrust-device-node", "LocalBadge");
    const retry = await call("retry_job", { jobId: j.id });
    assert.ok(retry.isError);
    assert.equal(sim.posts.length, 1);
  },
);

test(
  "one-click authorized fresh image: prove local graph before upload, submit the device-returned filename, never trust arbitrary unlisted media",
  { timeout: 25000 },
  async (t) => {
    const { writeFile } = await import("node:fs/promises");
    const dir = await mkdtemp(path.join(os.tmpdir(), "agy-fresh-image-"));
    const catalog = {
      LoadImage: {
        input: { required: { image: [["existing.png"]] } },
        output: ["IMAGE", "MASK"],
        python_module: "nodes",
      },
      SaveImage: {
        input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } },
        output: [],
        output_node: true,
        python_module: "nodes",
      },
      CloudBadge: node({ api_node: true }),
    };
    const sim = await mock({
      objectInfo: catalog,
      uploadName: "photo (1).png",
    });
    const env = {
      ...process.env,
      AGY_COMFY_HOME: path.join(dir, "private"),
      AGY_COMFYUI_DATA_DIR: path.join(dir, "native"),
      AGY_COMFYUI_NO_POINTER: "1",
      AGY_COMFYUI_PREFLIGHT: "1",
    };
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(root, "dist/mcp-server.mjs")],
      env,
      stderr: "pipe",
    });
    const c = new Client({ name: "fresh-local-input", version: "1" });
    await c.connect(transport);
    t.after(async () => {
      await c.close().catch(() => {});
      await sim.stop();
      await rm(dir, { recursive: true, force: true });
    });
    const tool = (n, a) => c.callTool({ name: "comfyui_" + n, arguments: a }),
      data = (r) => JSON.parse(r.content.find((b) => b.type === "text").text);
    assert.ok(
      !(await tool("connect", { url: sim.base, autoDetect: false })).isError,
    );
    const g = {
      1: { class_type: "LoadImage", inputs: { image: "existing.png" } },
      2: {
        class_type: "SaveImage",
        inputs: { images: ["1", 0], filename_prefix: "local" },
      },
    };
    const localFile = path.join(dir, "native", "tmp", "photo.png");
    await writeFile(
      localFile,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const save = async (name, g) => {
      const r = await tool("import_workflow", {
        name,
        workflowJson: g,
        autoValidate: false,
      });
      assert.ok(!r.isError, r.content[0]?.text);
      return data(r).workflow.id;
    };
    const good = await save("load-local", g),
      cloud = await save("not-local", { ...g, 3: graph("CloudBadge")["1"] });
    const run = (workflowId, filename) =>
      tool("run_workflow", {
        workflowId,
        loadArea: { image_1: filename },
        mode: "async",
      });
    const denied = await run(cloud, localFile);
    assert.ok(denied.isError);
    assert.equal(sim.uploads.length, 0);
    assert.equal(sim.posts.length, 0);
    const bogus = await run(good, "not-actually-present.png");
    assert.ok(bogus.isError);
    assert.equal(sim.uploads.length, 0);
    assert.equal(sim.posts.length, 0);
    const submitted = await run(good, localFile);
    assert.ok(!submitted.isError, submitted.content[0]?.text);
    assert.equal(sim.uploads.length, 1);
    assert.equal(sim.posts.length, 1);
    const submittedGraph = sim.posts[0].body?.prompt ?? sim.posts[0].prompt;
    assert.equal(submittedGraph["1"].inputs.image, "photo (1).png");
  },
);
