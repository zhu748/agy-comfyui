import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { image } from "./ui/media-fixtures.mjs";

const root=process.env.AGY_TEST_PLUGIN_ROOT || process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL("../",import.meta.url));
let executable;
for (const candidate of [process.env.AGY_CHROMIUM,chromium.executablePath(),"/usr/bin/chromium"].filter(Boolean)) {
  try {
    await access(candidate);
    if(process.platform==="win32" || spawnSync(candidate,["--version"],{timeout:4000}).status===0) {
      executable=candidate;break;
    }
  } catch {}
}
const opts={timeout:20000,skip:executable?false:"No Chromium (set AGY_CHROMIUM)"};
const unpack=result=>result.structuredContent??JSON.parse(result.content[0].text);
const reply=body=>({content:[{type:"text",text:JSON.stringify(body)}],structuredContent:body});
const endpoint="http://127.0.0.1:8188";
const revision="2026-12-10T08:00:00.000Z";
const photo=(id)=>({id,kind:"image",filename:id+".png"});
const a=photo("original"), b=photo("alternate");
const job=(outputs)=>({id:"fixture-job",status:"completed",workflowName:"Image fixture",
  progress:{percent:100,isDeterminate:true,label:"Complete"},outputs});
const workflow={id:"fixture",name:"Workflow fixture",updatedAt:revision,sourceFormat:"api",category:"txt2img",
  nodeCount:2,tags:[],description:"",loadArea:[],skillFiles:[],params:[{
    key:"positive_prompt",nodeId:"3",inputName:"text",kind:"positive_prompt",labelZh:"Positive Prompt",
    valueType:"string",currentValue:"Saved value",
  }]};

async function fixture(t,{initial={},scene,handle}) {
  const html=await readFile(join(root,"dist/ui/studio.html"),"utf8");
  const bridge=await readFile(new URL("./ui/pipeline-host.mjs",import.meta.url),"utf8");
  const server=createServer((req,res)=>{
    res.setHeader("content-type",req.url==="/bridge"?"text/javascript":"text/html;charset=utf-8");
    res.end(req.url==="/bridge"?bridge:req.url==="/studio"?html:
      '<!doctype html><meta charset="utf-8"><iframe sandbox="allow-scripts" style="width:100%;height:96vh"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const browser=await chromium.launch({headless:true,executablePath:executable});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1050,height:870}});
  page.setDefaultTimeout(6000);
  const calls=[], errors=[], cancellations=[];
  page.on("pageerror",error=>errors.push(error.message));
  await page.exposeFunction("initialScene",()=>reply(initial));
  await page.exposeFunction("abortRelay",id=>{cancellations.push(id);});
  await page.exposeFunction("proxyTool",(id,{name,arguments:args})=>{
    calls.push({id,name,args});
    if (name==="comfyui_ui_state") return reply({ws:{connected:true},settings:{language:"en",comfyUrl:endpoint,notifyMode:"none"},
      jobs:[],assets:[],workflows:[],logs:[],...scene()});
    return handle(name,args);
  });
  await page.goto("http://127.0.0.1:"+server.address().port);
  const f=page.frameLocator("iframe");
  const refresh=()=>page.evaluate(()=>document.querySelector("iframe").contentWindow.postMessage({
    jsonrpc:"2.0",method:"ui/notifications/tool-result",params:{content:[{type:"text",text:"{}"}]},
  },"*"));
  return {page,f,calls,errors,refresh,cancellations};
}

const attach=f=>f.getByRole("button",{name:"将图片附到当前对话…",exact:true});
const confirm=f=>f.getByRole("button",{name:"确认附图发送",exact:true});
const hostedMessages=page=>page.evaluate(()=>window.records.messages);

test("queue attachment pins the named output when refreshed output order changes",opts,async t=>{
  let current=job([a,b]);
  const {page,f,calls,errors,refresh}=await fixture(t,{
    scene:()=>({jobs:[current]}),handle(name,args){
      if(name==="comfyui_create_receipt")return reply({receipt:"a".repeat(48)});
      assert.equal(name,"comfyui_get_media");
      return reply({offset:0,total:Buffer.from(image,"base64").length,mime:"image/png",data:image});
    },
  });
  await attach(f).click();
  assert.deepEqual(await hostedMessages(page),[]);
  current={...job([b,a]),workflowName:"Refreshed order"};
  await refresh();
  await f.getByText("Refreshed order",{exact:true}).waitFor();
  const approval=f.getByRole("group",{name:"确认将图片发送到当前对话"});
  await approval.waitFor();
  const labels=await approval.getByText("original.png",{exact:true}).count();
  assert.equal(calls.filter(c=>c.name==="comfyui_get_media").length,0);
  await confirm(f).click();
  await t.waitFor(async()=>assert.equal((await hostedMessages(page)).length,1));
  const read=calls.find(c=>c.name==="comfyui_get_media");
  assert.deepEqual([read?.args.jobId,read?.args.outputId],["fixture-job","original"]);
  assert.equal(labels,1);
  const [sent]=await hostedMessages(page);
  assert.deepEqual(sent.content[1],{type:"image",mimeType:"image/png",data:image});
  assert.doesNotMatch(sent.content[0].text,/\.png/);
  assert.deepEqual(errors,[]);
});

test("a queue tab round trip retires an earlier approval and cancels a pending receipt before media or chat",opts,async t=>{
  const issued=Promise.withResolvers(), received=Promise.withResolvers();
  t.after(()=>received.resolve());
  const {page,f,calls,errors,cancellations}=await fixture(t,{
    scene:()=>({jobs:[job([a,b])]}),async handle(name){
      assert.equal(name,"comfyui_create_receipt");
      issued.resolve();await received.promise;
      return reply({receipt:"a".repeat(48)});
    },
  });
  const visit=async()=>{
    await f.locator(".tab-btn").filter({hasText:"Assets"}).click();
    await f.locator(".tab-btn").filter({hasText:"Queue"}).click();
    await attach(f).waitFor();
  };
  await attach(f).click();
  await confirm(f).waitFor();
  await visit(); // must ask again even with identical job and output IDs
  assert.equal(await confirm(f).count(),0);
  await attach(f).click();
  await confirm(f).click();
  await issued.promise;
  const sent=calls.find(c=>c.name==="comfyui_create_receipt");
  await visit();
  await t.waitFor(()=>assert.ok(cancellations.includes(sent.id)));
  received.resolve();
  await t.waitFor(()=>assert.equal(calls.filter(c=>c.name==="comfyui_create_receipt").length,1));
  assert.equal(calls.filter(c=>c.name==="comfyui_get_media").length,0);
  assert.deepEqual(await hostedMessages(page),[]);
  assert.deepEqual(errors,[]);
});

test("Studio retires stale delete approval and does not claim deletion on malformed receipt",opts,async t=>{
  let row=workflow, writes=0;
  const updatedAt="2026-12-10T08:00:01.000Z";
  const {f,calls,errors,refresh}=await fixture(t,{
    initial:{initialTab:"workflows",focusWorkflowId:workflow.id},scene:()=>({workflows:row?[row]:[]}),
    handle(name,args){
      assert.equal(name,"comfyui_ui_workflow_action");
      assert.deepEqual(args,{action:"delete",workflowId:workflow.id,confirm:true,expectedWorkflowUpdatedAt:updatedAt});
      if(++writes===1) return reply({ok:true,deletedWorkflowUpdatedAt:updatedAt}); // no ID is not confirmation
      row=null;
      return reply({ok:true,workflowId:workflow.id,deletedWorkflowUpdatedAt:updatedAt});
    },
  });
  const start=f.getByRole("button",{name:"Delete",exact:true});
  const approve=f.getByRole("button",{name:"Confirm Delete?",exact:true});
  await start.click();
  await approve.waitFor();
  row={...workflow,updatedAt,name:"Edited workflow"};
  await refresh();
  await f.getByRole("button",{name:/Edited workflow/}).waitFor();
  assert.equal(await approve.count(),0);
  assert.equal(calls.filter(c=>c.args.action==="delete").length,0);
  await start.click();
  await approve.click();
  await f.getByText("Deletion was not confirmed. Check the workflow library before trying again.",{exact:true}).waitFor();
  assert.equal(writes,1);
  await start.click();
  await approve.click();
  await f.getByText("The confirmed workflow revision was deleted.",{exact:true}).waitFor();
  assert.equal(writes,2);
  assert.deepEqual(errors,[]);
});

test("a manually edited native prompt sends the exact node input, not the old shared alias",opts,async t=>{
  const {f,calls,errors}=await fixture(t,{
    initial:{initialTab:"workflows",focusWorkflowId:workflow.id},scene:()=>({workflows:[workflow]}),
    handle(name,args){
      assert.equal(name,"comfyui_ui_workflow_action");
      assert.equal(args.action,"validate");
      assert.deepEqual(args.params,{"3.text":"Edited exact field"});
      return reply({validation:{valid:true,liveValidated:true,executionPlan:{workflowUpdatedAt:revision,comfyUrl:endpoint}}});
    },
  });
  await f.getByRole("textbox",{name:"Positive Prompt"}).fill("Edited exact field");
  await f.getByRole("button",{name:"Validate",exact:true}).click();
  await f.getByText("Draft passed validation against the connected ComfyUI.",{exact:true}).waitFor();
  assert.equal(calls.filter(c=>c.args.action==="validate").length,1);
  assert.deepEqual(errors,[]);
});

test("MCP Studio deletion enforces exact revision under the shared store lock", {timeout:16000}, async t=>{
  const home=await mkdtemp(join(tmpdir(),"agy-r27-delete-ui-"));
  const clients=[new Client({name:"studio-delete",version:"1"}),new Client({name:"other-writer",version:"1"})];
  t.after(async()=>{
    await Promise.allSettled(clients.map(c=>c.close()));
    await rm(home,{recursive:true,force:true});
  });
  for (const client of clients) await client.connect(new StdioClientTransport({
    command:process.execPath,args:[join(root,"dist/mcp-server.mjs")],stderr:"pipe",
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:join(home,"old"),AGY_COMFYUI_DATA_DIR:join(home,"native"),
      AGY_COMFYUI_NATIVE_HOST:"",AGY_COMFYUI_NO_POINTER:"1",AGY_COMFYUI_PREFLIGHT:"1"},
  }));
  const call=(client,name,args)=>client.callTool({name:"comfyui_"+name,arguments:args},undefined,{timeout:4000});
  const imported=await call(clients[0],"import_workflow",{name:"Exact Revision Alias",autoValidate:false,workflowJson:{
    1:{class_type:"EmptyImage",inputs:{width:128,height:96,batch_size:1,color:0}},
    2:{class_type:"SaveImage",inputs:{images:["1",0],filename_prefix:"test"}},
  }});
  assert.ok(!imported.isError,JSON.stringify(unpack(imported)));
  const {id,updatedAt}=unpack(imported).workflow;
  const remove=(opts={})=>call(clients[0],"ui_workflow_action",{action:"delete",workflowId:id,confirm:true,...opts});
  const read=()=>call(clients[0],"get_workflow",{workflowId:id,liveChoices:false});
  assert.equal((await remove()).isError,true);
  assert.equal((await remove({workflowId:"Exact Revision Alias",expectedWorkflowUpdatedAt:updatedAt})).isError,true);
  assert.equal(unpack(await read()).updatedAt,updatedAt);
  const written=await call(clients[1],"update_workflow",{workflowId:id,params:{width:256}});
  assert.ok(!written.isError,JSON.stringify(unpack(written)));
  const next=unpack(written).workflow.updatedAt;
  assert.notEqual(next,updatedAt);
  const stale=await remove({expectedWorkflowUpdatedAt:updatedAt});
  assert.equal(stale.isError,true);
  const observed=unpack(stale);
  assert.deepEqual([observed.code,observed.deleted,observed.currentWorkflowUpdatedAt],
    ["WORKFLOW_REVISION_MISMATCH",false,next]);
  assert.equal(unpack(await read()).updatedAt,next);
  const confirmed=await remove({expectedWorkflowUpdatedAt:next});
  assert.deepEqual(unpack(confirmed),{ok:true,workflowId:id,deletedWorkflowUpdatedAt:next});
  assert.equal((await read()).isError,true);
  const repeat=await remove({expectedWorkflowUpdatedAt:next});
  assert.equal(repeat.isError,true);
  assert.equal(unpack(repeat).deleted,false);
});

for (const scenario of ["save", "push"]) {
  test(`queued workflow ${scenario} cannot dispatch after its exact editor visit is retired`, opts, async t => {
    const gate = Promise.withResolvers(), pushAck = Promise.withResolvers();
    t.after(() => {gate.resolve();pushAck.resolve();});
    const other = {...workflow,id:"other",name:"Another workflow"};
    const nextAt = "2026-12-10T08:01:00.000Z";
    let row = workflow;
    const {f,calls,errors} = await fixture(t, {
      initial:{initialTab:"workflows",focusWorkflowId:workflow.id},
      scene:()=>({workflows:[row,other]}),
      async handle(name,args) {
        assert.equal(name,"comfyui_ui_workflow_action");
        if(args.action==="validate"){
          await gate.promise;
          return reply({validation:{valid:true,liveValidated:true,executionPlan:{workflowUpdatedAt:revision,comfyUrl:endpoint}}});
        }
        if(args.action==="update_params"){
          assert.deepEqual(args,{action:"update_params",workflowId:workflow.id,
            params:{"3.text":"Draft to keep"},expectedWorkflowUpdatedAt:revision});
          row={...row,updatedAt:nextAt};
          return reply({ok:true,workflow:{id:row.id,updatedAt:nextAt}});
        }
        assert.deepEqual(args,{action:"save_comfy_userdata",workflowId:workflow.id,confirm:true,
          expectedComfyUrl:endpoint,expectedWorkflowUpdatedAt:revision});
        await pushAck.promise;
        return reply({ok:true,comfyUrl:endpoint,workflowUpdatedAt:revision,savedPath:"workflows/fixture.json"});
      },
    });
    const btn = name => f.getByRole("button",{name,exact:true});
    const draft = f.getByRole("textbox",{name:"Positive Prompt"});
    const writes = () => calls.filter(c=>c.args.action===(
      scenario==="save" ? "update_params" : "save_comfy_userdata"));
    const approve = async () => {
      if(scenario==="save")await btn("Save Params").click();
      else{
        await btn("Push to ComfyUI").click();
        await btn("Confirm Push").click();
      }
    };

    if(scenario==="save")await draft.fill("Draft to keep");
    // Occupy all three iframe RPC slots with real clicks; writes must not
    // reach the fake host until we release the pending replies.
    for (let i=0;i<3;i++)await btn("Validate").click();
    await t.waitFor(()=>assert.equal(calls.filter(c=>c.args.action==="validate").length,3));
    await approve();
    assert.equal(writes().length,0);
    if(scenario==="save"){
      await f.locator(".tab-btn").filter({hasText:"Settings"}).click();
    }else{
      await f.getByRole("button",{name:/Another workflow/}).click();
      await f.locator(".wf-editor-title").getByText(other.name,{exact:true}).waitFor();
      await f.getByRole("button",{name:/Workflow fixture/}).click();
      await f.locator(".wf-editor-title").getByText(workflow.name,{exact:true}).waitFor();
    }
    gate.resolve();
    if(scenario==="save"){
      await f.locator(".tab-btn").filter({hasText:"Workflows"}).click();
      await t.waitFor(async()=> assert.equal(await btn("Save Params").isEnabled(),true));
      assert.equal(await draft.inputValue(),"Draft to keep");
    }else{
      await t.waitFor(async()=>assert.equal(await btn("Push to ComfyUI").isEnabled(),true));
    }
    assert.equal(writes().length,0, "a retired queued write must not reach the host");
    await approve();
    await t.waitFor(()=>assert.equal(writes().length,1));
    if(scenario==="push"){
      assert.equal(await btn("Push to ComfyUI").isEnabled(),false,"an in-flight push cannot be reconfirmed");
      pushAck.resolve();
      await f.getByText("Saved to ComfyUI Desktop (workflows/fixture.json)",{exact:true}).waitFor();
    }
    assert.equal(writes().length,1);
    assert.deepEqual(errors,[]);
  });
}
