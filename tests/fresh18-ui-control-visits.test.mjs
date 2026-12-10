// Deterministic MCP Apps host with a real sandboxed Chromium iframe.
// The host holds ordinary RPCs to test dispatch after UI navigation.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = process.env.AGY_TEST_PLUGIN_ROOT || process.env.AGY_BUNDLE_DIR ||
  fileURLToPath(new URL("../", import.meta.url));
let executablePath;
for (const path of [process.env.AGY_CHROMIUM, chromium.executablePath(), "/usr/bin/chromium"].filter(Boolean)) {
  try {
    await access(path);
    if (process.platform === "win32" || spawnSync(path, ["--version"], { timeout: 4000 }).status === 0) {
      executablePath = path;
      break;
    }
  } catch {}
}
const options = { timeout: 25000, skip: !executablePath && "No Chromium (set AGY_CHROMIUM)" };
const en = (f, name) => f.getByRole("button", { name, exact: true });
const reply = structuredContent => ({ structuredContent });
const A = "http://127.0.0.1:8188", B = "http://127.0.0.1:8190";
const state = (endpoint=A, more={}) => reply({
  settings: { language: "en", comfyUrl: endpoint }, activeComfyUrl: endpoint, ws: { connected: true },
  jobs: [], assets: [], workflows: [], logs: [], ...more,
});
const proposed = sha => reply({
  branch: "main", remoteCommitSha: sha, repository: "fixture/plugin", installMode: "bundle",
  currentVersion: "0.1.0", remoteVersion: "0.2.0", updateAvailable: true,
  updateReason: "commit_ahead", checkedAt: "2026-12-10T08:00:00Z",
});
function latch(t) {
  const deferred=Promise.withResolvers();
  t.after(deferred.resolve);
  return deferred;
}

async function scene(t, handler, launch={}) {
  const [html, bridge] = await Promise.all([
    readFile(join(root, "dist/ui/studio.html"), "utf8"),
    readFile(new URL("./ui/pipeline-host.mjs", import.meta.url), "utf8"),
  ]);
  const server = createServer((req,res)=>{
    res.setHeader("content-type", req.url==="/bridge" ? "text/javascript" : "text/html; charset=utf-8");
    res.end(req.url==="/bridge" ? bridge : req.url==="/studio" ? html :
      '<!doctype html><iframe sandbox="allow-scripts" style="height:96vh;width:100%"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const browser = await chromium.launch({headless:true,executablePath});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1150,height:900}});
  page.setDefaultTimeout(6500);
  const calls=[], errors=[], aborts=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.exposeFunction("initialScene",()=>reply(launch));
  await page.exposeFunction("abortRelay", id=>aborts.push(id));
  await page.exposeFunction("proxyTool",(id,{name,arguments:args})=>{
    calls.push({id,name,args});
    return handler(name,args);
  });
  await page.goto("http://127.0.0.1:"+server.address().port);
  const navigate = initialTab => page.evaluate(initialTab=>document.querySelector("iframe").contentWindow.postMessage({
    jsonrpc:"2.0",method:"ui/notifications/tool-result",params:{structuredContent:initialTab?{initialTab}:{}},
  },"*"),initialTab);
  return {f:page.frameLocator("iframe"),calls,errors,aborts,navigate};
}

test("device-wide approvals expire on host navigation and a fresh approval sends only the exact current device", options, async t=>{
  const {f,calls,errors,navigate} = await scene(t,(name,args)=>{
    if(name==="comfyui_ui_state")return state();
    assert.equal(name,"comfyui_ui_job_action");
    assert.deepEqual(args,{action:"clear_pending_queue",confirm:true,expectedComfyUrl:A});
    return reply({ receipt:{requestStatus:"acknowledged",verificationStatus:"confirmed"} });
  });
  const clear=en(f,"Clear Queue"), dialog=f.getByRole("dialog");
  const confirm=en(dialog,"Confirm: clear all pending jobs");
  await clear.click();
  await confirm.waitFor();
  await navigate("settings");
  await dialog.waitFor({state:"hidden"});
  await f.getByText(/No request was sent. Review the device and confirm again/).waitFor();
  assert.equal(calls.filter(x=>x.name==="comfyui_ui_job_action").length,0);
  await clear.click();
  await confirm.click();
  await t.waitFor(()=>assert.equal(calls.filter(x=>x.name==="comfyui_ui_job_action").length,1));
  assert.deepEqual(errors,[]);
});

test("a Settings update quote and its queued apply cannot survive leaving and returning to Settings", options, async t=>{
  const hold=latch(t);
  let checks=0, congested=false, heldWatch=false;
  const {f,calls,errors} = await scene(t,async(name,args)=>{
    if(name==="comfyui_ui_state"){
      if(args.watchMs && congested){heldWatch=true;await hold.promise;}
      return state(A,{revision:"state-revision"});
    }
    if(name==="comfyui_ui_settings_action" && args.action==="auto_detect"){
      await hold.promise;
      return reply({selected:{url:A}});
    }
    assert.equal(name,"comfyui_ui_settings_action");
    if(args.action==="check_update")return proposed(String(++checks).repeat(40));
    assert.deepEqual(args,{action:"apply_update",confirm:true,branch:"main",expectedCommitSha:"3".repeat(40)});
    return reply({updated:true,message:"Fresh update applied"});
  });
  const settings=en(f,"Settings"), queue=f.getByRole("button",{name:/^Queue/});
  const check=en(f,"Check Updates"), apply=en(f,"Update plugin"), confirm=en(f,"Confirm plugin update · main");
  await settings.click();
  await check.click();
  await apply.click();
  await confirm.waitFor();
  await queue.click();
  await settings.click();
  assert.equal(await confirm.count(),0);
  assert.equal(await apply.count(),0);

  await check.click();
  await apply.click();
  await confirm.waitFor();
  congested=true;
  await en(f,"Auto-Detect").click();
  await en(f,"Auto-Detect").click();
  await t.waitFor(()=>{
    assert.equal(calls.filter(x=>x.args.action==="auto_detect").length,2);
    assert.ok(heldWatch);
  });
  await confirm.click();
  // The button clears the quote's confirmation as soon as the call joins the
  // local queue. Navigating away before a slot opens must retire the write.
  await confirm.waitFor({state:"hidden"});
  await queue.click();
  await settings.click();
  assert.equal(calls.filter(x=>x.args.action==="apply_update").length,0);
  congested=false;
  hold.resolve();
  await check.click();
  await apply.click();
  await confirm.click();
  await f.getByRole("main").getByText("Fresh update applied",{exact:true}).waitFor();
  assert.equal(checks,3);
  assert.deepEqual(calls.filter(x=>x.args.action==="apply_update").map(x=>x.args.expectedCommitSha),["3".repeat(40)]);
  assert.deepEqual(errors,[]);
});

test("a media upload queued before a verified device switch never leaves Studio", options, async t=>{
  const refresh=latch(t), held=latch(t);
  const flow={
    id:"upload-flow", name:"Pinned image input", updatedAt:"2026-12-10T08:00:00.000Z", category:"img2img",
    params:[{key:"1.image",labelZh:"Image input",kind:"image",valueType:"string",currentValue:"original.png"}],
    tags:[],loadArea:[],skillFiles:[],sourceFormat:"api",nodeCount:1,
  };
  let rotate=false, returned=false, maintenance=0;
  const {f,calls,errors,navigate} = await scene(t,async(name,args)=>{
    if(name==="comfyui_ui_state"){
      if(rotate){await refresh.promise;returned=true;}
      return state(returned?B:A,{workflows:[flow]});
    }
    if(name==="comfyui_ui_settings_action" && args.action==="auto_detect"){
      maintenance++;
      await held.promise;
      return reply({selected:{url:A}});
    }
    assert.equal(name,"comfyui_ui_workflow_action");
    assert.equal(args.action,"upload_media");
    assert.equal(args.filename,"fresh.png");
    assert.equal(args.expectedComfyUrl,B);
    return reply({ok:true,comfyRef:"accepted-fresh.png",comfyUrl:args.expectedComfyUrl});
  },{initialTab:"workflows",focusWorkflowId:flow.id});
  const input=f.getByRole("textbox",{name:"Image input"});
  const choose=name=>f.locator('input[type=file][accept="image/*"]').setInputFiles({
    name,mimeType:"image/png",buffer:Buffer.from("image fixture"),
  });
  await input.waitFor();
  // Fill two slots with maintenance calls. Fill the third with a controlled
  // state refresh. One older queued maintenance call receives its slot, so
  // Studio can accept device B before a fourth RPC (the old upload) gets one.
  await en(f,"Auto-Detect").click();
  await en(f,"Auto-Detect").click();
  await t.waitFor(()=>assert.equal(maintenance,2));
  rotate=true;
  const prior=calls.filter(x=>x.name==="comfyui_ui_state").length;
  await navigate();
  await t.waitFor(()=>assert.ok(calls.filter(x=>x.name==="comfyui_ui_state").length>prior));
  await en(f,"Auto-Detect").click();
  await choose("retired.png");
  await en(f,"Restore saved input").waitFor();
  refresh.resolve();
  await t.waitFor(()=>assert.equal(maintenance,3));
  // The device action dialog exposes the current verified routing target.
  await en(f,"Clear Queue").click();
  await f.getByRole("dialog").getByText(B,{exact:true}).waitFor();
  await en(f,"Back, do nothing").click();
  held.resolve();
  await f.getByText(/已切换 ComfyUI 设备；未上传文件/).waitFor();
  assert.equal(await input.inputValue(),"original.png");
  assert.equal(calls.filter(x=>x.args.action==="upload_media").length,0);
  await choose("fresh.png");
  await t.waitFor(async()=>assert.equal(await input.inputValue(),"accepted-fresh.png"));
  assert.equal(calls.filter(x=>x.args.action==="upload_media").length,1);
  assert.deepEqual(errors,[]);
});

const historicFlow = "wf_11111111-2222-4333-8444-555555555555";
const workflowStamp = "2026-12-10T08:00:00.000Z";
function deleteScene(t,id,receipts) {
  let rows=[{
    id,name:"Native template",updatedAt:workflowStamp,category:"test",sourceFormat:"api",
    params:[],tags:[],loadArea:[],skillFiles:[],nodeCount:1,
  }];
  return scene(t,(name,args)=>{
    if(name==="comfyui_ui_state")return state(A,{workflows:rows,linkedLegacy:true});
    assert.equal(name,"comfyui_ui_workflow_action");
    assert.deepEqual(args,{action:"delete",confirm:true,workflowId:id,expectedWorkflowUpdatedAt:workflowStamp});
    const receipt=receipts.shift();
    assert.ok(receipt);
    if(receipt.removed)rows=[];
    return reply({ok:true,workflowId:receipt.id,deletedWorkflowUpdatedAt:receipt.revision??workflowStamp});
  },{initialTab:"workflows",focusWorkflowId:id});
}

test("Studio verifies a qualified native delete receipt for the exact bare historical selection",options,async t=>{
  const receipts=[
    {id:"legacy:"+historicFlow},
    {id:"native:wf_11111111-2222-4333-8444-555555555556"},
    {id:"native:"+historicFlow,revision:"2026-12-11T08:00:00.000Z"},
    {id:"native:"+historicFlow,removed:true},
  ];
  const {f,calls,errors}=await deleteScene(t,historicFlow,receipts);
  const remove=en(f,"Delete"), confirm=en(f,"Confirm Delete?");
  const rejected=f.getByText("Deletion was not confirmed. Check the workflow library before trying again.",{exact:true});
  const deleted=f.getByText("The confirmed workflow revision was deleted.",{exact:true});
  for(let attempt=0;attempt<3;attempt++){
    const reads=calls.filter(x=>x.name==="comfyui_ui_state").length;
    await remove.click();
    await confirm.click();
    await rejected.waitFor();
    assert.equal(await deleted.count(),0);
    await t.waitFor(()=>assert.ok(calls.filter(x=>x.name==="comfyui_ui_state").length>reads));
    await en(f,"Dismiss status").click();
  }
  await remove.click();
  await confirm.click();
  await deleted.waitFor();
  assert.equal(receipts.length,0);
  assert.deepEqual(errors,[]);
});

test("Studio accepts a historical native receipt alias in reverse, but not an arbitrary native prefix",options,async t=>{
  const old=await deleteScene(t,"native:"+historicFlow,[{id:historicFlow,removed:true}]);
  await en(old.f,"Delete").click();
  await en(old.f,"Confirm Delete?").click();
  await old.f.getByText("The confirmed workflow revision was deleted.",{exact:true}).waitFor();
  assert.deepEqual(old.errors,[]);
  const modern=await deleteScene(t,"new-template",[{id:"native:new-template"}]);
  await en(modern.f,"Delete").click();
  await en(modern.f,"Confirm Delete?").click();
  await modern.f.getByText("Deletion was not confirmed. Check the workflow library before trying again.",{exact:true}).waitFor();
  assert.deepEqual(modern.errors,[]);
});

test("returning to the active asset search after an aborted read restarts the feed",options,async t=>{
  const held=latch(t);
  let searches=0;
  const asset={
    id:"alpha-output",jobId:"alpha-job",filename:"alpha.mp4",
    kind:"video",workflowName:"Alpha workflow",createdAt:"2026-12-10T08:00:00.000Z",
  };
  const {f,calls,aborts,errors}=await scene(t,async(name,args)=>{
    assert.equal(name,"comfyui_ui_state");
    if(args.assetSearch==="alpha"){
      if(++searches===1){await held.promise;return state(A,{revision:"old"});}
      return state(A,{revision:"alpha-ready",assets:[asset],assetTotal:1});
    }
    assert.equal(args.assetSearch,undefined,"the intermediate debounced search should not be sent");
    return state(A,{revision:"initial"});
  },{initialTab:"assets"});
  const search=f.getByPlaceholder("搜索文件名、模型或工作流...");
  await search.fill("alpha");
  await t.waitFor(()=>assert.equal(searches,1));
  const stale=calls.find(x=>x.args.assetSearch==="alpha");
  // Dispatch input in separate browser tasks so Preact commits the first
  // change; return to the original key before the search debounce elapses.
  await search.evaluate(el=>new Promise(resolve=>{
    const change = value => {
      el.value=value;
      el.dispatchEvent(new Event("input",{bubbles:true}));
    };
    change("beta");
    setTimeout(()=>{change("alpha");resolve();},20);
  }));
  await t.waitFor(()=>assert.ok(aborts.includes(stale.id)));
  await f.getByText("alpha.mp4",{exact:true}).waitFor();
  await t.waitFor(()=>assert.ok(calls.some(x=>x.args.assetSearch==="alpha" && x.args.afterRevision==="alpha-ready" && x.args.watchMs)));
  held.resolve();
  assert.deepEqual(errors,[]);
});

test("Studio retires a queued manual attach on navigation and only dispatches a fresh exact prompt",options,async t=>{
  const hold=latch(t);
  let congested=false, heldWatch=false;
  const {f,calls,errors}=await scene(t,async(name,args)=>{
    if(name==="comfyui_ui_state"){
      if(args.watchMs && congested){heldWatch=true;await hold.promise;}
      return state(A,{revision:"live"});
    }
    if(name==="comfyui_ui_settings_action" && args.action==="auto_detect"){
      await hold.promise;
      return reply({selected:{url:A}});
    }
    assert.equal(name,"comfyui_attach_job");
    assert.deepEqual(args,{promptId:"fresh-manual",expectedComfyUrl:A});
    return {isError:true,...reply({error:"No such fixture prompt"})};
  });
  const target=f.getByLabel("ComfyUI prompt_id"), attach=en(f,"Attach existing job");
  await target.fill("stale-manual");
  congested=true;
  await en(f,"Auto-Detect").click();
  await en(f,"Auto-Detect").click();
  await t.waitFor(()=>{
    assert.equal(calls.filter(x=>x.args.action==="auto_detect").length,2);
    assert.ok(heldWatch);
  });
  await attach.click();
  await t.waitFor(async()=>assert.ok(await attach.isDisabled()));
  await f.getByRole("button",{name:/^Workflows/}).click();
  await f.getByRole("button",{name:/^Queue/}).click();
  congested=false;
  hold.resolve();
  await f.getByText("The original prompt or device selection changed. No attach request was sent.",{exact:true}).waitFor();
  assert.deepEqual(calls.filter(x=>x.name==="comfyui_attach_job"),[]);
  await target.fill("fresh-manual");
  await attach.click();
  await f.getByText(/No such fixture prompt/).waitFor();
  assert.deepEqual(calls.filter(x=>x.name==="comfyui_attach_job").map(x=>x.args),[{promptId:"fresh-manual",expectedComfyUrl:A}]);
  assert.deepEqual(errors,[]);
});

test("a proven queue row cannot be attached from a closed drawer after a local RPC slot opens",options,async t=>{
  const hold=latch(t);
  let congested=false, heldWatch=false, reads=0;
  const receipt="qar1."+"a".repeat(64), freshReceipt="qar1."+"b".repeat(64);
  const {f,calls,errors}=await scene(t,async(name,args)=>{
    if(name==="comfyui_ui_state"){
      if(args.watchMs && congested){heldWatch=true;await hold.promise;}
      return state(A,{revision:"live"});
    }
    if(name==="comfyui_get_queue"){
      const prior=++reads===1;
      return reply({url:A,running:[],pending:[{
        promptId:prior?"closed-row":"fresh-row",queueNumber:1,attachReceipt:prior?receipt:freshReceipt,
      }]});
    }
    if(name==="comfyui_ui_settings_action" && args.action==="auto_detect"){
      await hold.promise;
      return reply({selected:{url:A}});
    }
    assert.equal(name,"comfyui_attach_job");
    assert.deepEqual(args,{promptId:"fresh-row",attachReceipt:freshReceipt});
    return {
      isError:true,...reply({code:"QUEUE_ATTACH_READBACK_CHANGED",attached:true,jobId:"original-job",error:"Switched device"}),
    };
  });
  const drawer = f.getByRole("region",{name:"Device Queue & History"});
  await en(f,"Device Queue & History").click();
  const attach=en(drawer,"Attach");
  await attach.waitFor();
  congested=true;
  await en(f,"Auto-Detect").click();
  await en(f,"Auto-Detect").click();
  await t.waitFor(()=>{
    assert.equal(calls.filter(x=>x.args.action==="auto_detect").length,2);
    assert.ok(heldWatch);
  });
  await attach.click();
  await t.waitFor(async()=>assert.ok(await attach.isDisabled()));
  await en(drawer,"Close device queue").click();
  congested=false;
  hold.resolve();
  await f.getByText("The original prompt or device selection changed. No attach request was sent.",{exact:true}).waitFor();
  assert.deepEqual(calls.filter(x=>x.name==="comfyui_attach_job"),[]);
  await en(f,"Device Queue & History").click();
  await attach.click();
  await f.getByText(/Job original-job is already attached on the original device/).waitFor();
  assert.deepEqual(calls.filter(x=>x.name==="comfyui_attach_job").map(x=>x.args),
    [{promptId:"fresh-row",attachReceipt:freshReceipt}]);
  assert.deepEqual(errors,[]);
});

const skillFlow={
  id:"skill-flow", name:"Skill template", updatedAt:workflowStamp, category:"test",
  params:[],tags:[],loadArea:[],skillFiles:["references/first.md","references/second.md"],
  sourceFormat:"api",nodeCount:1,
};
const skillButton=f=>en(f,"Workflow Skill (SKILL.md)");
const skillSave=f=>en(f,"Save Skill");
const skillFile=f=>f.getByRole("combobox",{name:"按需读取 Skill 文件"});
const skillText=f=>f.locator(".panel-section textarea");

test("a queued Skill save cannot leave Studio after the workflow tab is retired",options,async t=>{
  const held=latch(t);
  let congested=false, heldWatch=false, maintenance=0;
  const {f,calls,errors}=await scene(t,async(name,args)=>{
    if(name==="comfyui_ui_state"){
      if(congested && args.watchMs){heldWatch=true;await held.promise;}
      return state(A,{revision:"skill-save",workflows:[skillFlow]});
    }
    if(name==="comfyui_ui_settings_action" && args.action==="auto_detect"){
      maintenance++;await held.promise;
      return reply({selected:{url:A}});
    }
    assert.equal(name,"comfyui_ui_workflow_action");
    if(args.action==="read_skill")return reply({ok:true,content:"Original text"});
    assert.equal(args.action,"save_skill");
    return reply({ok:true});
  },{initialTab:"workflows",focusWorkflowId:skillFlow.id});
  await skillButton(f).click();
  await t.waitFor(async()=>assert.equal(await skillText(f).inputValue(),"Original text"));
  await skillText(f).fill("Outdated draft");
  congested=true;
  await en(f,"Auto-Detect").click();
  await en(f,"Auto-Detect").click();
  await t.waitFor(()=>assert.equal(maintenance,2));
  await t.waitFor(()=>assert.ok(heldWatch));
  await skillSave(f).click();
  await en(f,"Settings").click();
  await f.getByRole("button",{name:/^Workflows/}).click();
  congested=false;held.resolve();
  // A fresh read through the same queue proves the stale queued save had an
  // opportunity to dispatch first. On baseline the editor is still open.
  if(await skillText(f).count())await skillButton(f).click();
  await skillButton(f).click();
  await t.waitFor(async()=>assert.equal(await skillText(f).inputValue(),"Original text"));
  assert.deepEqual(calls.filter(c=>c.args.action==="save_skill").map(c=>c.args.content),[]);
  await skillText(f).fill("Fresh draft");
  await skillSave(f).click();
  await t.waitFor(()=>assert.deepEqual(calls.filter(c=>c.args.action==="save_skill").map(c=>c.args.content),["Fresh draft"]));
  assert.deepEqual(errors,[]);
});

test("late Skill reads and save receipts do not overwrite another selected file or visit",options,async t=>{
  const staleRead=latch(t), oldSave=latch(t);
  const {f,calls,errors}=await scene(t,async(name,args)=>{
    if(name==="comfyui_ui_state")return state(A,{workflows:[skillFlow]});
    assert.equal(name,"comfyui_ui_workflow_action");
    if(args.action==="save_skill"){await oldSave.promise;return reply({ok:true});}
    assert.equal(args.action,"read_skill");
    if(args.relPath==="references/first.md"){await staleRead.promise;return {isError:true,content:[{type:"text",text:"Retired file read failed"}]};}
    return reply({ok:true,content:args.relPath});
  },{initialTab:"workflows",focusWorkflowId:skillFlow.id});
  await skillButton(f).click();
  await skillFile(f).selectOption("references/first.md");
  await t.waitFor(()=>assert.ok(calls.some(c=>c.args.relPath==="references/first.md")));
  await skillFile(f).selectOption("references/second.md");
  await t.waitFor(async()=>assert.equal(await skillText(f).inputValue(),"references/second.md"));
  staleRead.resolve();
  await skillText(f).fill("Valid edit");
  await skillSave(f).click();
  await t.waitFor(()=>assert.ok(calls.some(c=>c.args.action==="save_skill")));
  await en(f,"Settings").click();
  await f.getByRole("button",{name:/^Workflows/}).click();
  if(await skillText(f).count())await skillButton(f).click();
  await skillButton(f).click();
  oldSave.resolve();
  await t.waitFor(async()=>assert.equal(await skillText(f).inputValue(),"SKILL.md"));
  await skillFile(f).selectOption("references/second.md");
  await t.waitFor(async()=>assert.equal(await skillText(f).inputValue(),"references/second.md"));
  assert.deepEqual(calls.filter(c=>c.args.action==="save_skill").map(c=>c.args),[
    {action:"save_skill",workflowId:skillFlow.id,relPath:"references/second.md",content:"Valid edit"},
  ]);
  assert.equal(await f.getByText(/Retired file read failed|工作流资料已更新|Workflow Skill updated:/).count(),0);
  assert.deepEqual(errors,[]);
});

test("Studio reports exact partial dispatch evidence instead of claiming a successful batch",options,async t=>{
  const {f,calls,errors}=await scene(t,(name,args)=>{
    if(name==="comfyui_ui_state")return state(A,{workflows:[skillFlow]});
    assert.equal(name,"comfyui_ui_workflow_action");
    if(args.action==="validate")return reply({validation:{valid:true,executionPlan:{
      workflowUpdatedAt:skillFlow.updatedAt,comfyUrl:A,
    }}});
    assert.equal(args.action,"run");
    assert.equal(args.batchCount,3);
    assert.equal(args.managedBatch,true);
    // A version-skewed host does not honor the managed flag and replies with
    // the application's immediate-batch stop schema (not a batch object).
    return reply({
      ok:true,code:"BATCH_DISPATCH_INTERRUPTED",batchCount:3,failedBatchIndex:1,remainingUnattempted:1,
      stopReason:"prompt_rejected",submitted:true,pendingConfirmation:false,
      job:{id:"accepted-job",submissionStatus:"accepted"},
      jobs:[{id:"accepted-job",submissionStatus:"accepted"},{id:"rejected-job",submissionStatus:"rejected"}],
      jobIds:["accepted-job","rejected-job","reserved-job"],
    });
  },{initialTab:"workflows",focusWorkflowId:skillFlow.id});
  await f.getByRole("combobox",{name:"Batch count"}).selectOption("3");
  await en(f,"Run Workflow").click();
  const warning=f.locator(".status-banner");
  await warning.waitFor();
  const [sent]=calls.filter(c=>c.args.action==="run");
  const text=await warning.textContent();
  assert.match(text,/Dispatch stopped at entry 2 of 3.*ComfyUI rejected the entry.*1 later entry was not attempted/);
  assert.match(text,new RegExp(sent.args.idempotencyKey));
  assert.equal(await f.getByText(/已提交任务：accepted-job/).count(),0);
  assert.deepEqual(errors,[]);
});

test("Studio keeps the draft and does not confirm a malformed Skill write acknowledgement",options,async t=>{
  const held=latch(t);
  const {f,calls,errors}=await scene(t,async(name,args)=>{
    if(name==="comfyui_ui_state")return state(A,{workflows:[skillFlow]});
    assert.equal(name,"comfyui_ui_workflow_action");
    if(args.action==="read_skill")return reply({ok:true,content:"original"});
    assert.equal(args.action,"save_skill");
    assert.equal(args.content,"unsaved");
    await held.promise;
    return reply({unexpected:true});
  },{initialTab:"workflows",focusWorkflowId:skillFlow.id});
  await skillButton(f).click();
  await skillText(f).fill("unsaved");
  await skillSave(f).evaluate(button=>{button.click();button.click();});
  await t.waitFor(()=>assert.equal(calls.filter(c=>c.args.action==="save_skill").length,1));
  held.resolve();
  await f.getByText("The service did not confirm the Skill file result.",{exact:true}).waitFor();
  assert.equal(await skillText(f).inputValue(),"unsaved");
  assert.equal(await skillSave(f).isEnabled(),true);
  assert.deepEqual(errors,[]);
});

test("Studio does not turn a linked batch's exact pre-dispatch key refusal into an uncertain submission",options,async t=>{
  const legacyFlow={...skillFlow,id:"legacy:wf_11111111-2222-4333-8444-555555555555",guarded:true};
  const {f,calls,errors}=await scene(t,(name,args)=>{
    if(name==="comfyui_ui_state")return state(A,{linkedLegacy:true,workflows:[legacyFlow]});
    if(name==="comfyui_get_workflow")return reply(legacyFlow);
    assert.equal(name,"comfyui_ui_workflow_action");
    if(args.action==="validate")return reply({validation:{valid:true}});
    assert.equal(args.action,"run");
    assert.equal(args.batchCount,3);
    assert.equal(args.managedBatch,undefined);
    return {isError:true,...reply({
      code:"SUBMISSION_KEY_OTHER_SCOPE", submitted:false, conflictingIndex:1,
      error:"The submission key belongs to another scope. Nothing was submitted.",
    })};
  },{initialTab:"workflows",focusWorkflowId:legacyFlow.id});
  await f.getByRole("combobox",{name:"Batch count"}).selectOption("3");
  await en(f,"Run Workflow").click();
  await f.getByText("The submission key belongs to another scope. Nothing was submitted.",{exact:true}).waitFor();
  assert.equal(await en(f,"Run Workflow").isEnabled(),true);
  assert.equal(await f.getByText(/未确认旧版批次的停止位置/).count(),0);
  assert.equal(calls.filter(c=>c.args.action==="run").length,1);
  assert.deepEqual(errors,[]);
});

test("Studio retires queued row and batch rechecks after navigation and a new view can recheck",options,async t=>{
  const staleJob={id:"uncertain-row",workflowName:"Uncertain native row",status:"unresolved",origin:"native",
    progress:{label:"History not verified",percent:null},outputs:[],createdAt:workflowStamp};
  const staleBatch={id:"some-batch",name:"Uncertain batch",paused:true,canceled:false,waitingForDevice:false,
    createdAt:workflowStamp,entries:[{jobId:"batch-original-job",status:"unresolved"}]};
  let heldWatch=false,congested=false,held=latch(t),maintenance=0;
  const {f,calls,errors}=await scene(t,async(name,args)=>{
    if(name==="comfyui_ui_state"){
      if(congested && args.watchMs){heldWatch=true;await held.promise;}
      return state(A,{revision:"active",jobs:[staleJob],batches:[staleBatch]});
    }
    if(name==="comfyui_ui_settings_action" && args.action==="auto_detect"){maintenance++;await held.promise;return reply({selected:{url:A}});}
    assert.equal(name,"comfyui_get_job");
    assert.equal(args.reconcile,true);
    return reply({job:{...staleJob,id:args.jobId},readback:{status:"inconclusive",reason:"prompt_not_observed",endpoint:A}});
  });
  const row=en(f,"Check original result"), batch=en(f,"Recheck original job");
  await row.waitFor();
  await batch.waitFor();
  congested=true;
  await en(f,"Auto-Detect").click();
  await en(f,"Auto-Detect").click();
  await t.waitFor(()=>assert.ok(heldWatch && maintenance===2));
  await row.click();
  await batch.click();
  // Leaving the tab cancels the in-flight long poll and starts releasing the
  // queue before these old handlers may issue their network requests.
  await en(f,"Settings").click();
  await f.getByRole("button",{name:/^Queue/}).click();
  congested=false;
  held.resolve();
  // Obtain a telemetry round trip after the queued work drained.
  await en(f,"Auto-Detect").click();
  await t.waitFor(()=>assert.equal(maintenance,3));
  const probes=()=>calls.filter(call=>call.args.reconcile).map(call=>call.args.jobId);
  assert.deepEqual(probes(),[]);
  await row.click();
  await t.waitFor(()=>assert.deepEqual(probes(),[staleJob.id]));
  await batch.click();
  await t.waitFor(()=>assert.deepEqual(probes(),[staleJob.id,"batch-original-job"]));
  assert.deepEqual(errors,[]);
});

test("an in-flight job recheck is withdrawn on leaving Queue and cannot report into a later visit",options,async t=>{
  const held=latch(t);
  const original={id:"in-flight-job",workflowName:"An unresolved job",status:"unresolved",origin:"native",
    progress:{label:"Awaiting device evidence",percent:null},outputs:[],createdAt:workflowStamp};
  let reads=0;
  const {f,calls,errors,aborts}=await scene(t,async(name,args)=>{
    if(name==="comfyui_ui_state")return state(A,{revision:"live",jobs:[original]});
    assert.equal(name,"comfyui_get_job");
    assert.deepEqual(args,{jobId:original.id,reconcile:true});
    if(++reads===1){
      await held.promise;
      return reply({job:{...original,status:"completed"},readback:{status:"observed",source:"device_history",observedStatus:"completed",endpoint:A}});
    }
    return reply({job:original,readback:{status:"unavailable",reason:"device_read_failed",endpoint:A}});
  });
  const probe=en(f,"Check original result");
  await probe.click();
  await t.waitFor(()=>assert.equal(reads,1));
  const old=calls.find(call=>call.args.reconcile);
  await en(f,"Settings").click();
  await t.waitFor(()=>assert.ok(aborts.includes(old.id)));
  await f.getByRole("button",{name:/^Queue/}).click();
  await probe.click();
  const fresh=f.getByText("Could not read the original ComfyUI device. The result was not verified and nothing was resubmitted.",{exact:true});
  await fresh.waitFor();
  held.resolve();
  assert.equal(reads,2);
  assert.deepEqual(errors,[]);
});
