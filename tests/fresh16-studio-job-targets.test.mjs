import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = process.env.AGY_TEST_PLUGIN_ROOT || process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL("../", import.meta.url));
let executable;
for (const path of [process.env.AGY_CHROMIUM, chromium.executablePath(), "/usr/bin/chromium"].filter(Boolean)) {
  try {
    await access(path);
    if (process.platform === "win32" || spawnSync(path, ["--version"], {timeout:4000}).status === 0) {
      executable = path;
      break;
    }
  } catch {}
}
const opts = {timeout: 26000, skip: !executable && "No Chromium (set AGY_CHROMIUM)"};
const endpoint = "http://127.0.0.1:8188";
const original = {
  id:"original-job", promptId:"original-prompt", workflowName:"Original request", status:"completed",
  createdAt:"2026-01-01T00:00:00Z", comfyUrl:endpoint, revision:1,
  progress:{percent:100,isDeterminate:true,label:"Original result"}, outputs:[],
};
const blockers = ["a","b","c"].map((name,i)=>({
  id:"batch_"+name.repeat(32),name:"Blocking batch "+name,paused:false,canceled:false,waitingForDevice:false,
  entries:[{jobId:"job_"+String(i).repeat(32),status:"staged"}],
}));
const reply = structuredContent => ({ structuredContent });
const button = (within, name) => within.getByRole("button", { name, exact:true });

async function fixture(t, state, handle) {
  const html = await readFile(join(root, "dist/ui/studio.html"), "utf8");
  const bridge = await readFile(new URL("./ui/pipeline-host.mjs", import.meta.url), "utf8");
  const server = createServer((req,res)=>{
    res.setHeader("content-type", req.url === "/bridge" ? "text/javascript" : "text/html; charset=utf-8");
    res.end(req.url === "/bridge" ? bridge : req.url === "/studio" ? html :
      '<!doctype html><iframe sandbox="allow-scripts" style="width:100%;height:96vh"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const browser = await chromium.launch({ headless:true, executablePath:executable });
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1180,height:900}});
  page.setDefaultTimeout(6500);
  const calls = [], errors = [];
  page.on("pageerror",e=>errors.push(e.message));
  await page.exposeFunction("initialScene",()=>reply({initialTab:"queue"}));
  await page.exposeFunction("abortRelay",()=>{});
  await page.exposeFunction("proxyTool",(_id,{name,arguments:args})=>{
    if (name === "comfyui_ui_state") return reply({ws:{connected:true},settings:{language:"zh-CN",comfyUrl:endpoint},
      activeComfyUrl:endpoint,assets:[],logs:[],workflows:[],...state()});
    calls.push({name,args});
    return handle(name,args);
  });
  await page.goto("http://127.0.0.1:"+server.address().port);
  const refresh = ()=>page.evaluate(()=>document.querySelector("iframe").contentWindow.postMessage({
    jsonrpc:"2.0",method:"ui/notifications/tool-result",params:{content:[{type:"text",text:"{}"}]},
  },"*"));
  return {f:page.frameLocator("iframe"),calls,errors,refresh};
}

test("a rerun waiting for an RPC slot is not submitted after its Queue visit ends", opts, async t=>{
  const release = Promise.withResolvers();
  t.after(()=>release.resolve());
  const {f,calls,errors} = await fixture(t,()=>({jobs:[original],batches:blockers}),async (name,args)=>{
    if (name === "comfyui_batch_control") {
      assert.equal(args.action,"pause");
      await release.promise;
      return reply({batch:{id:args.batchId,paused:true}});
    }
    return reply({job:{id:"new-rerun",status:"queued"}});
  });
  await button(f,"重新运行").click();
  for (const b of blockers) {
    const card=f.locator(".batch-card").filter({hasText:b.name});
    await button(card,"暂停提交").click();
  }
  await t.waitFor(()=>assert.equal(calls.length,3));
  await button(f,"确认重新运行").click();
  await f.getByText(/重新运行的提交键/).waitFor();
  assert.equal(calls.length,3);
  const tabs=f.locator(".tab-btn");
  await tabs.nth(2).click();
  await tabs.nth(0).click();
  await button(f,"重新运行").waitFor();
  release.resolve();
  // A newly confirmed rerun is a real tool-call barrier behind the previous one.
  await button(f,"重新运行").click();
  await button(f,"确认重新运行").click();
  await t.waitFor(()=>assert.equal(calls.length,4));
  assert.deepEqual(calls.filter(v=>v.name==="comfyui_ui_job_action").map(v=>v.args.action),["retry"]);
  assert.equal(calls[3].args.jobId,original.id);
  assert.ok(calls[3].args.idempotencyKey);
  assert.equal(await button(f,"找回原重新运行任务").count(),0);
  assert.deepEqual(errors,[]);
});

test("external cancellation approval cannot be reused after a new device or prompt is displayed", opts, async t=>{
  let device=endpoint, row={...original,status:"queued",origin:"external"};
  const {f,calls,errors,refresh}=await fixture(t,()=>({activeComfyUrl:device,jobs:[row]}),(_name,args)=>reply({
    job:{...row,status:"canceled"},receipt:{requestStatus:"acknowledged",verificationStatus:"confirmed",jobId:args.jobId},
  }));
  const tabs=f.locator(".tab-btn"), approve=button(f,"确认取消外部任务");
  const cancel = ()=>f.locator(".job-card").getByRole("button",{name:/^取消/});
  await cancel().click();
  await approve.waitFor();
  await tabs.nth(2).click();
  await tabs.nth(0).click();
  await cancel().waitFor();
  assert.equal(await approve.count(),0);
  await cancel().click();
  await approve.waitFor();
  device="http://127.0.0.1:8000";
  await refresh();
  await f.locator(".endpoint-tag").filter({hasText:device}).first().waitFor();
  assert.equal(await approve.count(),0);
  await cancel().click();
  await approve.waitFor();
  row={...row,promptId:"changed-prompt",workflowName:"Changed device prompt"};
  await refresh();
  await f.getByText(row.workflowName,{exact:true}).waitFor();
  assert.equal(await approve.count(),0);
  assert.deepEqual(calls,[]);
  await cancel().click();
  await approve.click();
  await t.waitFor(()=>assert.equal(calls.length,1));
  assert.deepEqual(calls[0],{name:"comfyui_ui_job_action",args:{action:"cancel",jobId:row.id,confirm:true}});
  assert.deepEqual(errors,[]);
});

test("Job details reconciles only an explicitly selected unresolved job and never retries it", opts, async t=>{
  const job={...original,status:"unresolved"};
  let checks=0;
  const {f,calls,errors}=await fixture(t,()=>({jobs:[job]}),(name,args)=>{
    if (name === "comfyui_get_outputs") return reply({jobId:job.id,assets:[]});
    assert.equal(name,"comfyui_get_job");
    assert.equal(args.jobId,job.id);
    if (!args.reconcile) return reply({job});
    checks++;
    return reply({job:checks===1?{...job,id:"wrong-job"}:checks===2?job:{...job,status:"completed",revision:2},
      readback:checks===2?{status:"inconclusive",reason:"prompt_not_observed"}:
        {status:"observed",source:"device_history",observedStatus:"completed"}});
  });
  await button(f,"任务详情").click();
  const dialog=f.getByRole("dialog",{name:"任务详情"});
  const check=button(dialog,"核对原任务结果");
  await check.waitFor();
  assert.equal(checks,0,"opening details reads local state only");
  await check.click();
  await dialog.getByText(/回读任务编号或终止状态不符/).waitFor();
  await check.click();
  await dialog.getByText(/仍未取得可核实的历史记录；未重新提交任务/).waitFor();
  await check.click();
  await dialog.getByText(/已核对原任务；未重新提交/).waitFor();
  assert.equal(await check.count(),0);
  assert.equal(checks,3);
  assert.deepEqual(calls.map(v=>v.name),["comfyui_get_job","comfyui_get_job","comfyui_get_job","comfyui_get_job","comfyui_get_outputs"]);
  assert.deepEqual(errors,[]);
});

test("changing a settings draft or visit invalidates the visible Agent-notification approval", opts, async t=>{
  const {f,calls,errors}=await fixture(t,()=>({jobs:[]}),(name,args)=>{
    assert.equal(name,"comfyui_ui_settings_action");
    assert.equal(args.action,"save");
    return reply({ok:true});
  });
  const tabs=f.locator(".tab-btn"), confirm=button(f,"确认保存完成通知策略"), save=button(f,"保存设置");
  await tabs.nth(3).click();
  await f.locator("select").filter({has:f.locator("option[value=sidecar_send_message]")}).selectOption("sidecar_send_message");
  await save.click();
  await confirm.waitFor();
  await f.getByRole("spinbutton").fill("123");
  assert.equal(await confirm.count(),0);
  await save.click();
  await confirm.waitFor();
  await tabs.nth(0).click();
  await tabs.nth(3).click();
  await save.waitFor();
  assert.equal(await confirm.count(),0);
  assert.deepEqual(calls,[]);
  await save.click();
  await confirm.click();
  await t.waitFor(()=>assert.equal(calls.length,1));
  assert.deepEqual(calls[0].args,{action:"save",settings:{notifyMode:"sidecar_send_message",defaultTimeoutSec:123}});
  assert.deepEqual(errors,[]);
});

test("a same-ID archive row with different file evidence requires a new delete approval", opts, async t=>{
  let asset={id:"archive-row",jobId:original.id,workflowName:original.workflowName,filename:"old.png",kind:"image",
    type:"output",subfolder:"",createdAt:original.createdAt};
  const {f,calls,errors,refresh}=await fixture(t,()=>({jobs:[],assets:[asset]}),(name,args)=>{
    if (name === "comfyui_ui_job_media") return reply({tooLargeForInline:true});
    assert.equal(name,"comfyui_ui_job_action");
    assert.equal(args.action,"delete_asset");
    return reply({ok:true});
  });
  const deletes=()=>calls.filter(c=>c.name==="comfyui_ui_job_action");
  const confirm=button(f,"确认删除?");
  await f.locator(".tab-btn").nth(2).click();
  await button(f,"删除").click();
  await confirm.waitFor();
  asset={...asset,filename:"replacement.png"};
  await refresh();
  await f.locator(".asset-title").filter({hasText:"replacement.png"}).waitFor();
  assert.equal(await confirm.count(),0);
  assert.deepEqual(deletes(),[]);
  await button(f,"删除").click();
  await confirm.click();
  await t.waitFor(()=>assert.equal(deletes().length,1));
  assert.deepEqual(deletes()[0].args,{action:"delete_asset",assetId:asset.id,confirm:true});
  assert.deepEqual(errors,[]);
});
