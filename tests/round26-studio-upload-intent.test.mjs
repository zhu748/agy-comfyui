import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { createServer } from "node:http";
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
const options = { timeout: 18000, skip: executable ? false : "No Chromium (set AGY_CHROMIUM)" };
const reply = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body });
const endpoint = "http://127.0.0.1:8188";
const flow = {
  id: "fixture", name: "Upload workflow", updatedAt: "2026-12-10T08:00:00.000Z",
  category: "img2img", sourceFormat: "api", tags: [], loadArea: [], skillFiles: [], nodeCount: 1,
  params: [{ key: "1.image", kind: "image", valueType: "string", labelZh: "Image input", currentValue: "original.png" }],
};
const choose = (f, name = "new.png") => f.locator('input[type=file][accept="image/*"]')
  .setInputFiles({ name, mimeType: "image/png", buffer: Buffer.from("fixture input bytes") });
const field = (f) => f.getByRole("textbox", { name: "Image input" });

async function fixture(t, upload) {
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
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
  page.setDefaultTimeout(6000);
  const calls = [], errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.exposeFunction("initialScene", () => reply({ initialTab: "workflows", focusWorkflowId: flow.id }));
  await page.exposeFunction("abortRelay", () => {});
  await page.exposeFunction("proxyTool", async (_id, { name, arguments: args }) => {
    if (name === "comfyui_ui_state") return reply({
      ws: { connected: true }, settings: { language: "en", comfyUrl: endpoint, notifyMode: "none" },
      jobs: [], assets: [], workflows: [flow], logs: [],
    });
    assert.equal(name, "comfyui_ui_workflow_action");
    assert.equal(args.action, "upload_media");
    assert.equal(args.workflowId, flow.id);
    assert.equal(args.expectedComfyUrl, endpoint);
    calls.push(args);
    return reply({ comfyRef: await upload(args) });
  });
  await page.goto("http://127.0.0.1:" + server.address().port);
  const f = page.frameLocator("iframe");
  await field(f).waitFor();
  return { f, calls, errors };
}

test("Studio retires the upload if the workflow tab is revisited while local bytes are being read", options, async t => {
  const { f, calls, errors } = await fixture(t, ({ filename }) => "accepted-" + filename);
  await f.locator("body").evaluate(() => {
    const native = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      if (this.name === "new.png") {
        document.body.dataset.reading = "yes";
        await new Promise(resolve => document.addEventListener("release-upload", resolve, { once: true }));
        const bytes = await native.call(this);
        setTimeout(() => { document.body.dataset.finishedReading = "yes"; }, 0);
        return bytes;
      }
      return native.call(this);
    };
  });
  await choose(f);
  await f.locator('body[data-reading="yes"]').waitFor();
  await f.getByRole("button", { name: /Settings/ }).click();
  await f.getByRole("button", { name: /Workflows/ }).click();
  await field(f).waitFor();
  await f.locator("body").evaluate(() => document.dispatchEvent(new Event("release-upload")));
  await f.locator('body[data-finished-reading="yes"]').waitFor();
  await f.getByText("正在上传…", { exact: false }).waitFor({ state: "hidden" });
  assert.equal(calls.length, 0, "file from the earlier visit must not leave the iframe");
  assert.equal(await field(f).inputValue(), "original.png");
  await choose(f, "fresh.png");
  await t.waitFor(async () => assert.equal(await field(f).inputValue(), "accepted-fresh.png"));
  assert.deepEqual(calls.map(call => call.filename), ["fresh.png"]);
  assert.deepEqual(errors, []);
});

test("a delayed upload receipt cannot overwrite a newer manually edited media field", options, async t => {
  const requested = Promise.withResolvers(), receipt = Promise.withResolvers();
  t.after(() => receipt.resolve());
  const { f, calls, errors } = await fixture(t, async () => {
    requested.resolve();
    await receipt.promise;
    return "stale-upload.png";
  });
  await choose(f);
  await requested.promise;
  await field(f).fill("manual.png");
  receipt.resolve();
  await f.getByText("正在上传…", { exact: false }).waitFor({ state: "hidden" });
  assert.equal(await field(f).inputValue(), "manual.png");
  assert.equal(calls.length, 1);
  assert.deepEqual(errors, []);
});
