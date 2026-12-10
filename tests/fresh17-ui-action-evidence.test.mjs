// Exercise the built sandboxed iframes over MCP Apps messages; never use
// browser internals to change component state or invoke a control directly.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { wave } from "./ui/media-fixtures.mjs";

const root = process.env.AGY_TEST_PLUGIN_ROOT || process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL("../", import.meta.url));
let executablePath;
for (const file of [process.env.AGY_CHROMIUM, chromium.executablePath(), "/usr/bin/chromium"].filter(Boolean)) {
  try {
    await access(file);
    if (process.platform === "win32" || spawnSync(file, ["--version"], {timeout:4000}).status === 0) {
      executablePath = file;
      break;
    }
  } catch {}
}
const opts = {timeout:30000, skip:!executablePath && "No Chromium (set AGY_CHROMIUM)"};
const reply = body => ({structuredContent:body});
const button = (root, name) => root.getByRole("button", {name, exact:true});

async function fixture(t, file, initial, handler) {
  const html = await readFile(join(root, "dist/ui", file), "utf8");
  const bridge = await readFile(new URL("./ui/pipeline-host.mjs", import.meta.url), "utf8");
  const server = createServer((req,res)=>{
    res.setHeader("content-type", req.url === "/bridge" ? "text/javascript" : "text/html; charset=utf-8");
    res.end(req.url === "/bridge" ? bridge : req.url === "/studio" ? html :
      '<!doctype html><iframe sandbox="allow-scripts" style="width:100%;height:96vh"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const browser = await chromium.launch({headless:true,executablePath});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1180,height:900}});
  page.setDefaultTimeout(6500);
  const calls=[], errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.exposeFunction("initialScene",()=>reply(initial));
  await page.exposeFunction("abortRelay",()=>{});
  await page.exposeFunction("proxyTool",(_id,{name,arguments:args})=>{
    calls.push({name,args});
    return handler(name,args);
  });
  await page.goto("http://127.0.0.1:"+server.address().port);
  const emit = (event, params) => page.evaluate(({event,params})=>document.querySelector("iframe").contentWindow.postMessage({
    jsonrpc:"2.0",method:"ui/notifications/"+event,params,
  },"*"),{event,params});
  return {f:page.frameLocator("iframe"), calls, errors, emit, refresh:()=>emit("tool-result",reply({}))};
}

const job = (id, status, revision) => ({
  id, status, revision, workflowName:"Job "+id, outputs:[],
  progress:{percent:status==="completed"?100:1,isDeterminate:true,label:"Progress for "+id},
});
test("an inline rerun stays on the new job when the original launch result arrives late", opts, async t=>{
  const older = job("original","completed",1);
  const newer = job("rerun","unresolved",3);
  const {f,calls,errors,emit} = await fixture(t,"inline-card.html",{job:older}, (name,args)=>{
    if (name==="comfyui_ui_job_action") return reply({job:newer});
    assert.equal(name,"comfyui_watch_job");
    return reply({job:args.jobId===newer.id ? newer : job("new-request","completed",4)});
  });
  await f.getByText("Job original",{exact:true}).waitFor();
  await button(f,"重新运行").click();
  await button(f,"确认重新运行").click();
  await f.getByText("Job rerun",{exact:true}).waitFor();
  await emit("tool-result",reply({job:older}));
  await emit("host-context-changed",{theme:"dark"});
  await t.waitFor(async()=>assert.equal(await f.locator("html").getAttribute("data-theme"),"dark"));
  assert.equal(await f.getByText("Job original",{exact:true}).count(),0);
  await f.getByText("Job rerun",{exact:true}).waitFor();
  await emit("tool-input",{arguments:{jobId:"new-request"}});
  await f.getByText("Job new-request",{exact:true}).waitFor();
  assert.deepEqual(calls.map(({name,args})=>[name,args.jobId]),[
    ["comfyui_ui_job_action","original"],["comfyui_watch_job","rerun"],["comfyui_watch_job","new-request"],
  ]);
  assert.match(calls[0].args.idempotencyKey,/^[\da-f-]{36}$/);
  assert.deepEqual(errors,[]);
});

const output = {
  id:"gallery-index",outputId:"audio-output",jobId:"original",workflowName:"Archive fixture",
  filename:"original.wav",kind:"audio",type:"output",subfolder:"",createdAt:"2026-01-01",mimeType:"audio/wav",
};
const gallery = (assets,revision) => reply({revision,activeComfyUrl:"http://127.0.0.1:8188",ws:{connected:true},
  settings:{language:"zh-CN"},jobs:[],batches:[],workflows:[],logs:[],assets});
const encoded = Buffer.from(wave());
const media = () => reply({mime:"audio/wav",total:encoded.length,offset:0,data:encoded.toString("base64")});
const forget = (calls) => calls.filter(c=>c.name==="comfyui_forget_asset");

test("Studio preserves the lightbox without an affirmative index-only receipt and refreshes after a confirmed one",opts,async t=>{
  let rows=[output],tries=0;
  const {f,calls,errors} = await fixture(t,"studio.html",{initialTab:"assets"},(name,args)=>{
    if(name==="comfyui_ui_state")return gallery(rows);
    if(name==="comfyui_get_media")return media();
    assert.equal(name,"comfyui_forget_asset");
    assert.deepEqual(args,{jobId:output.jobId,outputId:output.outputId,confirm:true});
    if(++tries===1)return reply({ok:true});
    if(tries===2)return reply({forgotten:true,upstreamFileDeleted:true});
    rows=[];
    return reply({forgotten:true,upstreamFileDeleted:false});
  });
  await button(f,output.filename).click();
  const dialog = f.getByRole("dialog");
  for(let tries=0;tries<3;tries++){
    await button(dialog,"仅从资产库移除…").click();
    await button(dialog,"确认仅移除索引").click();
    if(tries<2)await f.getByText(/未核实索引已移除且原文件保留/).waitFor();
    else await f.getByText("已移除索引；本机文件保留。",{exact:true}).waitFor();
  }
  await button(f,output.filename).waitFor({state:"hidden"});
  assert.equal(await dialog.count(),0);
  assert.equal(forget(calls).length,3);
  assert.deepEqual(errors,[]);
});

test("Studio retires a lightbox approval when its archive record changes despite the same display ID",opts,async t=>{
  const altered = {...output,outputId:"replacement-output",filename:"replacement.wav"};
  let rows=[output];
  const {f,calls,errors,refresh} = await fixture(t,"studio.html",{initialTab:"assets"},(name,args)=>{
    if(name==="comfyui_ui_state")return gallery(rows);
    if(name==="comfyui_get_media")return media();
    assert.equal(name,"comfyui_forget_asset");
    assert.equal(args.outputId,altered.outputId);
    rows=[];
    return reply({forgotten:true,deletedFile:false});
  });
  await button(f,output.filename).click();
  await button(f,"仅从资产库移除…").click();
  await button(f,"确认仅移除索引").waitFor();
  rows=[altered];
  await refresh();
  await button(f,altered.filename).waitFor();
  assert.equal(await f.getByRole("dialog").count(),0);
  assert.deepEqual(forget(calls),[]);
  await button(f,altered.filename).click();
  await button(f,"仅从资产库移除…").click();
  await button(f,"确认仅移除索引").click();
  await f.getByText("已移除索引；本机文件保留。",{exact:true}).waitFor();
  assert.equal(forget(calls).length,1);
  assert.deepEqual(errors,[]);
});

test("dismissing Studio lightbox while RPC is full does not remove the old index later",opts,async t=>{
  const release = Promise.withResolvers();
  t.after(release.resolve);
  const preload = [1,2].map(n=>({...output,id:"thumbnail-"+n,filename:n+".png",kind:"image"}));
  let block = true;
  const {f,calls,errors} = await fixture(t,"studio.html",{initialTab:"assets"},async (name,args)=>{
    if(name==="comfyui_ui_state"){
      if(args.watchMs && block)await release.promise;
      return gallery([output,...preload],"gallery-revision");
    }
    if(name==="comfyui_ui_job_media"){
      if(block)await release.promise;
      return reply({});
    }
    if(name==="comfyui_get_media")return media();
    if(name==="comfyui_forget_asset")return reply({forgotten:true,deletedFile:false});
    throw Error("Unexpected tool: "+name);
  });
  await button(f,output.filename).waitFor();
  await t.waitFor(()=>{
    assert.equal(calls.filter(x=>x.name==="comfyui_ui_job_media").length,2);
    assert.ok(calls.some(x=>x.name==="comfyui_ui_state" && x.args.watchMs));
  });
  await button(f,output.filename).click();
  await button(f,"仅从资产库移除…").click();
  await button(f,"确认仅移除索引").click();
  await button(f,"仅从资产库移除…").waitFor();
  assert.deepEqual(forget(calls),[]);
  await f.locator(".modal-card").press("Escape");
  await f.getByRole("dialog").waitFor({state:"hidden"});
  block=false;
  release.resolve();
  await button(f,output.filename).click();
  await t.waitFor(()=>assert.ok(calls.some(x=>x.name==="comfyui_get_media")));
  assert.deepEqual(forget(calls),[]);
  assert.deepEqual(errors,[]);
});

test("completed linked jobs explain why exact rerun is unavailable, without disabling native or failed linked jobs",opts,async t=>{
  const linked={...job("linked","completed",1),guarded:true};
  const failed={...job("linked-failed","failed",2),guarded:true};
  const native=job("native","completed",2);
  const studio=await fixture(t,"studio.html",{}, (name)=>{
    assert.equal(name,"comfyui_ui_state");
    return {...gallery([]),structuredContent:{...gallery([]).structuredContent,jobs:[linked,failed,native]}};
  });
  const row = (id)=>studio.f.locator(".job-card").filter({has:studio.f.getByText("Job "+id,{exact:true})});
  await row(linked.id).getByText(/旧版已完成任务不能原样重跑/).waitFor();
  assert.equal(await button(row(linked.id),"重新运行").count(),0);
  await button(row(native.id),"重新运行").waitFor();
  await button(row(failed.id),"重新运行").waitFor();
  await button(row(failed.id),"重新运行").click();
  await button(row(failed.id),"确认重新运行").waitFor();
  assert.ok(studio.calls.every(c=>c.name==="comfyui_ui_state"));
  assert.deepEqual(studio.errors,[]);

  const inline=await fixture(t,"inline-card.html",{job:linked}, name=>{throw Error("Unexpected tool: "+name);});
  await inline.f.getByText(/旧版已完成任务不能原样重跑/).waitFor();
  assert.equal(await button(inline.f,"重新运行").count(),0);
  await inline.emit("tool-result",reply({job:failed}));
  await button(inline.f,"重新运行").waitFor();
  assert.deepEqual(inline.calls,[]);
  assert.deepEqual(inline.errors,[]);
});
