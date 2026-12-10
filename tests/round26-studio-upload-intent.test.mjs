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

async function fixture(t, upload, workflow = flow) {
  let currentEndpoint = endpoint;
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
  await page.exposeFunction("initialScene", () => reply({ initialTab: "workflows", focusWorkflowId: workflow.id }));
  await page.exposeFunction("abortRelay", () => {});
  await page.exposeFunction("proxyTool", async (_id, { name, arguments: args }) => {
    if (name === "comfyui_ui_state") return reply({
      ws: { connected: true }, settings: { language: "en", comfyUrl: currentEndpoint, notifyMode: "none" },
      jobs: [], assets: [], workflows: [workflow], logs: [],
    });
    if (name === "comfyui_get_workflow" && workflow.guarded) return reply(workflow);
    assert.equal(name, "comfyui_ui_workflow_action");
    assert.equal(args.workflowId, workflow.id);
    assert.equal(args.expectedComfyUrl, workflow.guarded ? undefined : currentEndpoint);
    calls.push(args);
    if (args.action !== "upload_media") return reply({validation:{valid:false,issues:[],executionPlan:{workflowUpdatedAt:workflow.updatedAt}}});
    const receipt = await upload(args);
    return reply(typeof receipt === "string" ? {ok:true,comfyRef:receipt,comfyUrl:args.expectedComfyUrl} : receipt);
  });
  await page.goto("http://127.0.0.1:" + server.address().port);
  const f = page.frameLocator("iframe");
  await field(f).waitFor();
  const switchDevice = async url => {
    currentEndpoint = url;
    await page.evaluate(() => document.querySelector('iframe').contentWindow.postMessage({
      jsonrpc:'2.0',method:'ui/notifications/tool-result',params:{content:[{type:'text',text:'{}'}]},
    },'*'));
    await f.locator('.endpoint-tag').filter({hasText:url}).first().waitFor();
  };
  return { f, calls, errors, switchDevice };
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


test("native Studio does not apply an unverified upload receipt", options, async t => {
  const {f,calls,errors} = await fixture(t, ({filename,expectedComfyUrl}) => filename === "wrong-device.png"
    ? {ok:true,comfyRef:"not-verified.png",comfyUrl:"http://127.0.0.1:8189"}
    : filename === "missing-ok.png" ? {comfyRef:"not-verified.png",comfyUrl:expectedComfyUrl}
    : {ok:true,comfyRef:"verified.png",comfyUrl:expectedComfyUrl});
  const rejected = f.getByText("The service did not verify the upload on the selected ComfyUI device. No draft value was applied.", {exact:true});
  const validate=f.getByRole('button',{name:'Validate',exact:true});
  for(const filename of ["wrong-device.png","missing-ok.png"]){
    await choose(f,filename);
    await t.waitFor(()=>assert.ok(calls.some(c=>c.filename===filename)));
    await f.getByText("正在上传…", {exact:false}).waitFor({state:"hidden"});
    assert.equal(await field(f).inputValue(),"original.png");
    await rejected.waitFor();
    assert.ok(await validate.isDisabled());
  }
  await choose(f,"verified.png");
  await t.waitFor(async()=>assert.equal(await field(f).inputValue(),"verified.png"));
  assert.ok(await validate.isEnabled());
  assert.equal(calls.length,3);
  assert.deepEqual(errors,[]);
});

test("an uploaded native media draft cannot be validated, saved or run after a device visit changes", options, async t => {
  const {f,calls,errors,switchDevice} = await fixture(t, ({filename}) => "accepted-" + filename);
  const validate=f.getByRole('button',{name:'Validate',exact:true});
  const save=f.getByRole('button',{name:'Save Params',exact:true});
  const run=f.getByRole('button',{name:'Run Workflow',exact:true});
  await choose(f,"device-a.png");
  await t.waitFor(async()=>assert.equal(await field(f).inputValue(),"accepted-device-a.png"));
  assert.ok(await run.isEnabled());
  const warning=f.getByText("An uploaded input belongs to an earlier ComfyUI device visit. Choose a file again, edit the input, or restore its saved value.", {exact:true});
  const other='http://127.0.0.1:8189';
  for(const url of [other, endpoint, other]){
    await switchDevice(url);
    assert.ok(await validate.isDisabled(),"an explicitly uploaded filename cannot cross device visits");
    await warning.waitFor();
    assert.equal(await field(f).inputValue(),"accepted-device-a.png","do not overwrite unsaved editor edits");
    assert.ok(await save.isDisabled());
    assert.ok(await run.isDisabled());
  }
  assert.deepEqual(calls.map(c=>c.action),["upload_media"]);
  await field(f).fill("local-b.png");
  assert.equal(await warning.count(),0);
  await validate.click();
  await t.waitFor(()=>assert.equal(calls.length,2));
  assert.equal(calls[1].expectedComfyUrl,other);
  assert.equal(calls[1].params["1.image"],"local-b.png");
  await choose(f,"device-b.png");
  await t.waitFor(async()=>assert.equal(await field(f).inputValue(),"accepted-device-b.png"));
  assert.ok(await run.isEnabled());
  assert.equal(calls[2].expectedComfyUrl,other);
  assert.deepEqual(errors,[]);
});

for (const guarded of [false,true]) {
  test(`Studio rejects a file above the media limit before reading it (${guarded?'restored':'native'})`, options, async t => {
    const workflow = guarded ? {...flow,id:'wf_11111111-2222-4333-8444-555555555555',guarded:true} : flow;
    const {f,calls,errors} = await fixture(t, ({filename}) => 'accepted-' + filename, workflow);
    const maxMiB=guarded?8:11;
    const max=maxMiB*1024*1024;
    await f.locator('body').evaluate(() => {
      const original=File.prototype.arrayBuffer;
      File.prototype.arrayBuffer=async function () {
        if(this.name!=='too-large.png')return original.call(this);
        document.body.dataset.readTooLarge='true';
        return Uint8Array.of(1).buffer;
      };
    });
    const input=f.locator('input[type=file][accept="image/*"]');
    await input.setInputFiles({name:'too-large.png',mimeType:'image/png',buffer:Buffer.alloc(max+1)});
    const warning=f.getByText(`Choose a non-empty file of at most ${maxMiB} MiB. The file was not uploaded.`,{exact:true});
    await warning.waitFor({timeout:3000});
    assert.equal(await f.locator('body').getAttribute('data-read-too-large'),null);
    assert.equal(calls.length,0);
    assert.equal(await field(f).inputValue(),'original.png');
    await choose(f,'small.png');
    await t.waitFor(async()=>assert.equal(await field(f).inputValue(),'accepted-small.png'));
    assert.deepEqual(calls.map(call=>call.filename),['small.png']);
    assert.deepEqual(errors,[]);
  });
}
