import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { StudioContexts } from "../.test-dist/merged/context.js";
const old = "cf".repeat(16),
  second = "87".repeat(16),
  view = "ab".repeat(16);
const meta = (cid, key) => ({
  _meta: {
    ...(cid ? { "antigravity.google/root_conversation_id": cid } : {}),
    ...(key ? { "agy-comfyui/view-capability": key } : {}),
  },
});
async function fixture(t) {
  const p = await mkdtemp(path.join(os.tmpdir(), "agy-one-context-"));
  t.after(() => rm(p, { recursive: true, force: true }));
  for (const token of [old, second]) {
    const d = path.join(p, "studios", token);
    await mkdir(d, { recursive: true });
    await writeFile(path.join(d, "state.json"), "{}");
  }
  return p;
}
test("host chat job scope survives restart; capability attaches only to this connection/conversation after presenting the key", async (t) => {
  const p = await fixture(t),
    a = new StudioContexts(p, { nativeHost: true }),
    b = new StudioContexts(p, { nativeHost: true });
  const ac = meta("native-a", view),
    other = meta("native-b", view);
  const x = await a.resolve(ac);
  assert.equal(x.contextId, (await b.resolve(ac)).contextId);
  assert.notEqual(x.contextId, (await a.resolve(other)).contextId);
  assert.equal((await a.link(ac, old)).sessionKey, old);
  assert.equal((await a.resolve(meta("native-a"))).sessionKey, old);
  assert.equal((await a.resolve(other)).sessionKey, undefined);
  assert.equal((await b.resolve(ac)).sessionKey, undefined);
  assert.equal((await b.resolve(ac, second)).sessionKey, second);
  assert.equal((await b.resolve(ac)).sessionKey, undefined);
  assert.deepEqual(await readdir(path.join(p, "operator")), ["context-owner-v1.key"]);
  assert.equal((await readFile(path.join(p, "operator/context-owner-v1.key"))).length, 32);
  await a.unlink(ac);
  assert.equal((await a.resolve(ac)).sessionKey, undefined);
});
test("ordinary peer claims cannot obtain persisted or other peers’ links; CLI defaults work only in their own connection", async (t) => {
  const p = await fixture(t),
    a = new StudioContexts(p, { nativeHost: false }),
    b = new StudioContexts(p, { nativeHost: false }),
    host = new StudioContexts(p, { nativeHost: true }),
    m = meta("native-a");
  await host.link(m, old);
  assert.notEqual((await a.resolve(m)).contextId, (await host.resolve(m)).contextId);
  assert.equal((await a.resolve(m)).sessionKey, undefined);
  await a.link({}, second);
  assert.equal((await a.resolve({})).sessionKey, second);
  assert.equal((await b.resolve({})).sessionKey, undefined);
  assert.equal((await a.resolve(m)).sessionKey, undefined);
  await assert.rejects(a.link({}, "00".repeat(16)));
  await assert.rejects(a.link({}, "../"));
  assert.equal((await a.resolve({})).sessionKey, second);
});
test("global views isolate links; a native client with no host or frame identity fails closed without implicit private access", async (t) => {
  const p = await fixture(t),
    a = new StudioContexts(p, { nativeHost: true });
  assert.equal((await a.resolve({})).ownerAvailable, false);
  await assert.rejects(a.link({}, old));
  await assert.rejects(a.link(meta(null, "bad"), old));
  assert.equal((await a.resolve({}, old)).sessionKey, old);
  assert.equal((await a.resolve({})).sessionKey, undefined);
  const m = meta(null, view),
    different = meta(null, "ff".repeat(16));
  await assert.rejects(a.link(m, old));
  m._meta["agy-comfyui/frame-instance"] = "ca".repeat(16);
  different._meta["agy-comfyui/frame-instance"] = "de".repeat(16);
  await a.link(m, old);
  assert.equal((await a.resolve(m)).sessionKey, old);
  assert.equal((await a.resolve(different)).sessionKey, undefined);
  const otherFrame = meta(null, view);
  otherFrame._meta["agy-comfyui/frame-instance"] = "ea".repeat(16);
  assert.equal((await a.resolve(otherFrame)).contextId, (await a.resolve(m)).contextId);
  assert.equal((await a.resolve(otherFrame)).sessionKey, undefined);
  await a.unlink(otherFrame);
  assert.equal((await a.resolve(m)).sessionKey, old);
  const fresh = new StudioContexts(p, { nativeHost: true });
  assert.equal(
    (await fresh.resolve(m)).contextId,
    (await a.resolve(m)).contextId,
    "exact high-entropy frame capability can resume its native jobs",
  );
  assert.equal(
    (await fresh.resolve(m)).sessionKey,
    undefined,
    "a persistent job scope is not an implicit durable old-workspace link",
  );
});

test("native local bind is one-use; failed/wrong hook cannot win, revoked route takes effect", async (t) => {
  const p = await fixture(t),
    prior = process.env.AGY_COMFY_HOME;
  process.env.AGY_COMFY_HOME = p;
  const { createNativeBindTicket, checkNativeTicket, permittedShared, configureShared } = await import(
    "../.test-dist/scoped/service/classic-route.js"
  );
  const { spawnSync } = await import("node:child_process");
  try {
    const { ticket } = await createNativeBindTicket(),
      hook = path.resolve("dist/scoped/hook.mjs");
    const payload = {
      hookEventName: "PostToolUse",
      conversationId: "native-approved",
      workspacePaths: [],
      toolCall: { name: "mcp_agy-comfyui_comfyui_comfyui_bind_chat", args: { ticket } },
    };
    const send = (v) => {
      const r = spawnSync(process.execPath, [hook], {
        env: { ...process.env, AGY_COMFY_HOME: p },
        input: JSON.stringify(v),
        encoding: "utf8",
      });
      assert.equal(r.status, 0);
      assert.deepEqual(JSON.parse(r.stdout), {});
    };
    assert.equal((await checkNativeTicket(ticket)).pendingHostHook, true);
    send({ ...payload, error: "tool failed" });
    send({ ...payload, toolCall: { ...payload.toolCall, name: "other-tool" } });
    assert.equal(
      await permittedShared("sidecar_send_message", "native-approved", new Date().toISOString()),
      false,
    );
    send(payload);
    send({ ...payload, conversationId: "different" });
    assert.equal(
      await permittedShared("sidecar_send_message", "native-approved", new Date().toISOString()),
      true,
    );
    assert.equal(
      await permittedShared("sidecar_send_message", "different", new Date().toISOString()),
      false,
    );
    await assert.rejects(checkNativeTicket(ticket));
    await configureShared("off");
    assert.equal(
      await permittedShared("sidecar_send_message", "native-approved", new Date().toISOString()),
      false,
    );
  } finally {
    if (prior === undefined) delete process.env.AGY_COMFY_HOME;
    else process.env.AGY_COMFY_HOME = prior;
  }
});

test("one published MCP checks a local native bind ticket; only actual-shaped PostToolUse consumes it", async (t) => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { spawnSync } = await import("node:child_process");
  const f = await fixture(t),
    bundle = process.env.AGY_BUNDLE_DIR || path.resolve(".");
  const env = {
    ...process.env,
    AGY_COMFY_HOME: path.join(f, "private"),
    AGY_COMFYUI_NATIVE_HOST: "1",
    AGY_COMFYUI_DATA_DIR: path.join(f, "public"),
    AGY_COMFYUI_PREFLIGHT: "1",
    AGY_COMFYUI_NO_POINTER: "1",
  };
  const config = spawnSync(
    process.execPath,
    [path.join(bundle, "dist/scoped/configure.mjs"), "--bind-current"],
    { env, encoding: "utf8" },
  );
  assert.equal(config.status, 0, config.stderr);
  const { ticket } = JSON.parse(config.stdout),
    c = new Client({ name: "native-bind-fixture", version: "1" }, { capabilities: {} });
  await c.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(bundle, "dist/mcp-server.mjs")],
      env,
      stderr: "pipe",
    }),
  );
  try {
    const params = {
      name: "comfyui_bind_chat",
      arguments: { ticket },
      _meta: { "antigravity.google/root_conversation_id": "mcp-hint-not-authority" },
    };
    const r = await c.callTool(params);
    assert.notEqual(r.isError, true, r.content?.[0]?.text);
    assert.equal(r.structuredContent?.pendingHostHook, true);
    const file = path.join(f, "private", "operator/shared-notification-route.json");
    assert.equal(JSON.parse(await readFile(file, "utf8")).mode, "off");
    const payload = {
      hookEventName: "PostToolUse",
      conversationId: "actual-hook-conversation",
      workspacePaths: [],
      toolCall: { name: "mcp_agy-comfyui_comfyui_comfyui_bind_chat", args: { ticket } },
    };
    const got = spawnSync(process.execPath, [path.join(bundle, "dist/scoped/hook.mjs")], {
      env,
      input: JSON.stringify(payload),
      encoding: "utf8",
    });
    assert.equal(got.status, 0);
    assert.deepEqual(JSON.parse(got.stdout), {});
    const route = JSON.parse(await readFile(file, "utf8"));
    assert.equal(route.id, "actual-hook-conversation");
    assert.equal(route.mode, "conversation");
    const dup = await c.callTool(params);
    assert.equal(dup.isError, true);
  } finally {
    await c.close();
  }
});

test("operator may explicitly generate a reusable strong pane code without creating profiles or model jobs", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const temp = await fixture(t),
    dir = path.join(temp, "never-created");
  const codes = [];
  for (let i = 0; i < 2; i++) {
    const r = spawnSync(
      process.execPath,
      [path.resolve(process.env.AGY_BUNDLE_DIR || ".", "dist/scoped/configure.mjs"), "--new-view-code"],
      { env: { ...process.env, AGY_COMFY_HOME: dir }, encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    const { viewCode } = JSON.parse(r.stdout);
    assert.match(viewCode, /^[a-f0-9]{32}$/);
    codes.push(viewCode);
  }
  assert.notEqual(codes[0], codes[1]);
  await assert.rejects(readdir(dir), (e) => e.code === "ENOENT");
});

test("local operator CLI scopes native node consent to exact loopback device and supports revocation", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const f = await fixture(t),
    dir = path.join(f, "private");
  const file = path.join(dir, "operator/native-local-nodes-v1.json"),
    url = "http://127.0.0.1:8000";
  const run = (...args) =>
    spawnSync(
      process.execPath,
      [path.resolve(process.env.AGY_BUNDLE_DIR || ".", "dist/scoped/configure.mjs"), ...args],
      { env: { ...process.env, AGY_COMFY_HOME: dir }, encoding: "utf8" },
    );
  assert.equal(run("--trust-device-node", "MyReviewedNode", "--device-url", url).status, 0);
  const data = await readFile(file, "utf8");
  assert.deepEqual(JSON.parse(data).endpoints[url], ["MyReviewedNode"]);
  assert.equal(JSON.parse(data).endpoints["http://127.0.0.1:8188"], undefined);
  assert.notEqual(
    run("--trust-device-node", "UnapprovedElsewhere", "--device-url", "http://192.0.2.1:8000").status,
    0,
  );
  assert.equal(await readFile(file, "utf8"), data);
  assert.equal(run("--untrust-device-node", "MyReviewedNode", "--device-url", url).status, 0);
  assert.ok(!(JSON.parse(await readFile(file, "utf8")).endpoints[url] || []).includes("MyReviewedNode"));
});

test('inline-watch proofs bind the exact job and owner, survive restart, and expire',async t=>{
 const base=await fixture(t), now=1796848725000, a=new StudioContexts(base), b=new StudioContexts(base);
 const token=await a.issueInlineWatch('job-a','owner-a',now);
 assert.equal(await b.verifyInlineWatch(token,'job-a','owner-a',now+100),true);
 assert.equal(await b.verifyInlineWatch(token,'job-b','owner-a',now+100),false);
 assert.equal(await b.verifyInlineWatch(token,'job-a','owner-b',now+100),false);
 assert.equal(await b.verifyInlineWatch(token,'job-a','owner-a',now+5*60*60*1000),false);
 assert.equal(await b.verifyInlineWatch('not-a-token','job-a','owner-a',now+100),false);
});
