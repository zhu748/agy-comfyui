import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = process.env.AGY_TEST_PLUGIN_ROOT || process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL("../", import.meta.url));
let executable;
for (const candidate of [process.env.AGY_CHROMIUM, chromium.executablePath(), "/usr/bin/chromium"].filter(Boolean)) {
  try {
    await access(candidate);
    if (process.platform === "win32" || spawnSync(candidate, ["--version"], { timeout: 4000 }).status === 0) {
      executable = candidate; break;
    }
  } catch {}
}
const opts = { timeout: 28000, skip: executable ? false : "No Chromium (set AGY_CHROMIUM)" };
const reply = (body, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, ...(isError ? { isError } : {}) });
const api = "http://127.0.0.1:8188";
const flow = { id: "fixture", name: "Original workflow", updatedAt: "2026-12-10T08:00:00.000Z",
  category: "image", sourceFormat: "api", tags: [], loadArea: [], skillFiles: [], nodeCount: 1, params: [] };
const imported = { ...flow, id: "imported", name: "Imported fixture" };
const queued = { id: "original-job", workflowName: flow.name, status: "queued", outputs: [], progress: { label: "Queued" } };
const valid = reply({ validation: { valid: true, liveValidated: true, executionPlan: { workflowUpdatedAt: flow.updatedAt, comfyUrl: api } } });
const gate = (t) => { const held = Promise.withResolvers(); t.after(() => held.resolve()); return held; };

async function fixture(t, handler) {
  const html = await readFile(join(root, "dist/ui/studio.html"), "utf8");
  const bridge = await readFile(new URL("./ui/pipeline-host.mjs", import.meta.url), "utf8");
  const server = createServer((req, res) => {
    res.setHeader("content-type", req.url === "/bridge" ? "text/javascript" : "text/html;charset=utf-8");
    res.end(req.url === "/bridge" ? bridge : req.url === "/studio" ? html :
      '<!doctype html><meta charset="utf-8"><iframe sandbox="allow-scripts" style="width:100%;height:96vh"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const browser = await chromium.launch({ headless: true, executablePath: executable });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1050, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors = [], calls = [];
  const state = { ws: { connected: true }, settings: { language: "zh-CN", comfyUrl: api, notifyMode: "none" },
    jobs: [], assets: [], workflows: [flow], logs: [] };
  page.on("pageerror", e => errors.push(e.message));
  await page.exposeFunction("initialScene", () => reply({ initialTab: "workflows", focusWorkflowId: flow.id }));
  await page.exposeFunction("abortRelay", () => {});
  await page.exposeFunction("proxyTool", (_id, { name, arguments: args }) => {
    calls.push({ name, args });
    if (name === "comfyui_ui_state") return reply(state);
    return handler(name, args, state);
  });
  await page.goto("http://127.0.0.1:" + server.address().port);
  const f = page.frameLocator("iframe");
  await f.getByRole("button", { name: "一键运行", exact: true }).first().waitFor();
  return { f, errors, calls };
}

const paste = (f) => f.getByPlaceholder("粘贴 ComfyUI UI 导出 JSON 或 API Prompt JSON...");
test("Studio single-flights pasted imports; no malformed acknowledgement is treated as a saved template", opts, async (t) => {
  const released = gate(t), issued = gate(t);
  let imports = 0;
  const { f, calls, errors } = await fixture(t, async (name, args, state) => {
    assert.equal(name, "comfyui_ui_workflow_action");
    assert.equal(args.action, "import_json");
    assert.equal(args.overwrite, false);
    if (++imports === 1) {
      issued.resolve(); await released.promise;
      return reply({ ok: true, workflow: {} });
    }
    state.workflows = [flow, imported];
    return reply({ ok: true, workflow: imported });
  });
  await f.getByRole("button", { name: "导入 JSON" }).click();
  const text = '{"1":{"class_type":"PreviewImage","inputs":{}}}';
  await paste(f).fill(text);
  const button = f.getByRole("button", { name: "导入并提取参数" });
  await button.evaluate(el => { el.click(); el.click(); });
  await issued.promise;
  released.resolve();
  await f.getByText(/请先检查工作流库，再决定是否重新导入/).waitFor();
  assert.equal(await paste(f).inputValue(), text);
  assert.equal(calls.filter(call => call.args.action === "import_json").length, 1);
  await button.click();
  await f.getByRole("button", { name: /Imported fixture/ }).waitFor();
  assert.equal(await f.getByRole("button", { name: /Imported fixture/ }).getAttribute("aria-pressed"), "true");
  assert.equal(imports, 2);
  assert.deepEqual(errors, []);
});

test("Studio does not send ZIP bytes after leaving the workflow view during the local file read", opts, async (t) => {
  const { f, calls, errors } = await fixture(t, async (_name, args, state) => {
    state.workflows = [flow, imported];
    return reply({ ok: true, workflow: imported, unexpectedWrite: args.action });
  });
  const file = f.locator('input[type="file"][accept=".json,.zip"]');
  await f.locator("body").evaluate(() => {
    const native = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      document.body.dataset.zipReading = "true";
      await new Promise(resolve => { document.addEventListener("test-release-zip", resolve, { once: true }); });
      return native.call(this);
    };
  });
  await file.setInputFiles({ name: "preset.zip", mimeType: "application/zip", buffer: Buffer.from("fixture ZIP bytes") });
  await f.locator('body[data-zip-reading="true"]').waitFor();
  await f.getByRole("button", { name: /生成资产/ }).click();
  await f.getByRole("button", { name: /工作流管理/ }).click();
  await f.locator("body").evaluate(() => document.dispatchEvent(new Event("test-release-zip")));
  await t.waitFor(async () => assert.equal(await file.isEnabled(), true));
  // Exercise the positive ZIP dispatch too; changed view rejected the first one.
  assert.equal(calls.filter(call => call.args.action === "import_zip").length, 0);
  await file.setInputFiles({ name: "preset.zip", mimeType: "application/zip", buffer: Buffer.from("fixture ZIP bytes") });
  await f.locator("body").evaluate(() => document.dispatchEvent(new Event("test-release-zip")));
  await f.getByRole("button", { name: /Imported fixture/ }).waitFor();
  const [write] = calls.filter(call => call.args.action === "import_zip");
  assert.equal(calls.filter(call => call.args.action === "import_zip").length, 1);
  assert.deepEqual(write.args, { action: "import_zip", zipBase64: Buffer.from("fixture ZIP bytes").toString("base64"), overwrite: false });
  assert.deepEqual(errors, []);
});

for (const recovering of [false, true]) {
  test(`Studio records the original ${recovering ? "recovered submission" : "workflow run"} without stealing another tab on late acknowledgement`, opts, async (t) => {
    const released = gate(t), issued = gate(t);
    let originalKey;
    const { f, calls, errors } = await fixture(t, async (name, args, state) => {
      if (args.action === "validate") return valid;
      if (args.action === "run") {
        originalKey = args.idempotencyKey;
        if (recovering) return reply({ error: "No submission acknowledgement" }, true);
      } else {
        assert.equal(name, "comfyui_find_submission");
        assert.equal(args.idempotencyKey, originalKey);
      }
      issued.resolve(); await released.promise;
      state.jobs = [queued];
      return reply({ found: true, job: queued });
    });
    await f.getByRole("button", { name: "一键运行", exact: true }).first().click();
    if (recovering) await f.getByRole("button", { name: "按原提交键找回" }).click();
    await issued.promise;
    await f.getByRole("button", { name: /生成资产/ }).click();
    const snapshots = calls.filter(call => call.name === "comfyui_ui_state").length;
    released.resolve();
    await t.waitFor(() => assert.ok(calls.filter(call => call.name === "comfyui_ui_state").length > snapshots));
    await t.waitFor(async () => assert.match(await f.locator("button.active").first().innerText(), /生成资产/));
    assert.equal(await f.getByRole("dialog", { name: "任务详情" }).count(), 0);
    assert.equal(calls.filter(call => call.args.action === "run").length, 1);
    if (recovering) assert.equal(calls.filter(call => call.name === "comfyui_find_submission").length, 1);
    await f.getByRole("button", { name: /任务队列/ }).click();
    await f.getByText(flow.name, { exact: true }).first().waitFor();
    assert.deepEqual(errors, []);
  });
}

test("installed native hook sends a scoped original-job reconcile cue, not a plain local read", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "agy-round25-hooks-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await writeFile(join(dataDir, "store.json"), JSON.stringify({ jobs: {
    owned: { id: "original-unknown", status: "unresolved", conversationId: "same-chat", workflowName: "PRIVATE PROMPT" },
    other: { id: "different-chat-job", status: "unresolved", conversationId: "other-chat" },
  } }));
  const invoke = () => {
    const current = spawnSync(process.execPath, [join(root,"dist/hook.mjs")], {
      input: JSON.stringify({ hookEventName: "PreInvocation", conversationId: "same-chat" }),
      encoding: "utf8", env: { ...process.env, AGY_COMFYUI_DATA_DIR: dataDir },
    });
    assert.equal(current.status, 0, current.stderr);
    return JSON.parse(current.stdout);
  };
  // An existing receipt for the older, less precise cue cannot hide the
  // corrected guidance indefinitely when the same unresolved job survives an update.
  const sha = text => createHash("sha256").update(text).digest("hex");
  await mkdir(join(dataDir,"hook-receipts"));
  await writeFile(join(dataDir,"hook-receipts",sha("same-chat")+".json"),
    JSON.stringify({ hash: sha(JSON.stringify([[],[["original-unknown","unresolved"]]])) }));
  const first = invoke().injectSteps[0].systemMessage.systemMessage;
  assert.match(first, /original-unknown.*comfyui_get_job.*jobId.*reconcile: true.*不要重新提交/);
  assert.doesNotMatch(first, /PRIVATE PROMPT|different-chat-job/);
  assert.deepEqual(invoke(), {});
});

for (const action of ["import_zip", "import_json", "sync_all_comfy_userdata"]) {
  test(`Studio retires queued ${action} before host dispatch when its approval is no longer displayed`, opts, async t => {
    const release = gate(t);
    const {f, calls, errors} = await fixture(t, async (_name, args, state) => {
      if (args.action === "auto_detect") { await release.promise; return reply({selected:{url:api}}); }
      assert.equal(args.action, action);
      if (action === "sync_all_comfy_userdata") {
        assert.equal(args.expectedComfyUrl, api);
        return reply({comfyUrl:api, found:1, importedCount:1});
      }
      assert.equal(args.overwrite, false);
      state.workflows = [flow, imported];
      return reply({ok:true,workflow:imported});
    });
    const click = name => f.getByRole("button", {name,exact:true}).click();
    const writes = () => calls.filter(call => call.args.action === action);
    const file = f.locator('input[type=file][accept=".json,.zip"]');
    const button = f.getByRole("button", {name:"从 ComfyUI 同步",exact:true});
    const choose = () => file.setInputFiles({ name:"preset.zip", mimeType:"application/zip", buffer:Buffer.from("fixture ZIP bytes") });
    const pasteImport = async () => {
      await click("导入 JSON");
      await paste(f).fill('{"1":{"class_type":"PreviewImage","inputs":{}}}');
      await click("导入并提取参数");
    };
    for (let i=0;i<3;i++) await click("自动检测连接");
    await t.waitFor(()=>assert.equal(calls.filter(call=>call.args.action==="auto_detect").length,3));
    if (action === "sync_all_comfy_userdata") {
      await button.click();
      assert.equal(await button.isDisabled(),true);
    } else if (action === "import_zip") {
      await choose();
      await t.waitFor(async()=>assert.equal(await file.isDisabled(),true));
    } else {
      await pasteImport();
      const dialog=f.getByRole("dialog");
      await t.waitFor(async()=>assert.equal(await dialog.getAttribute("aria-busy"),"true"));
      await click("取消");
      await dialog.waitFor({state:"hidden"});
    }
    assert.deepEqual(writes(),[],"all host slots are still busy");
    if (action !== "import_json") {
      await f.getByRole("button",{name:/生成资产/}).click();
      await f.getByRole("button",{name:/工作流管理/}).click();
    }
    release.resolve();
    await t.waitFor(async()=>assert.equal(await (action==="sync_all_comfy_userdata" ? button : file).isEnabled(),true));
    assert.deepEqual(writes(),[],"a retired approval must not write after the queue drains");
    if (action === "import_zip") await choose();
    else if (action === "import_json") await pasteImport();
    else await button.click();
    await t.waitFor(()=>assert.equal(writes().length,1));
    assert.deepEqual(errors,[]);
  });
}
