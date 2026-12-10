import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {fileURLToPath, pathToFileURL} from "node:url";
import {isMainModule} from "../scripts/windows/entrypoint.mjs";
import test from "node:test";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";

const root=fileURLToPath(new URL("../",import.meta.url));
test("a checkout launched via a directory alias starts its MCP, hook and diagnostic commands", {timeout:15000},async t=>{
  const home=await fs.mkdtemp(path.join(os.tmpdir(),"agy-r26-entry-")), alias=path.join(home,"project alias");
  t.after(()=>fs.rm(home,{recursive:true,force:true,maxRetries:3,retryDelay:80}));
  await fs.symlink(root,alias,process.platform==="win32"?"junction":"dir");
  // Exercise the older Node branch even when the runner supplies import.meta.main.
  const main=process.argv[1];
  try {
    process.argv[1]=path.join(alias,"dist/hook.mjs");
    assert.equal(isMainModule({url:pathToFileURL(path.join(root,"dist/hook.mjs")).href}),true);
    assert.equal(isMainModule({url:pathToFileURL(path.join(root,"dist/sidecar.mjs")).href}),false);
  } finally { process.argv[1]=main; }
  const env={...process.env,HOME:home,USERPROFILE:home,AGY_COMFYUI_DATA_DIR:path.join(home,"data"),
    AGY_COMFY_HOME:path.join(home,"private"),AGY_COMFYUI_PREFLIGHT:"1",AGY_COMFYUI_NO_POINTER:"1"};
  const client=new Client({name:"round26-aliased-entry",version:"1"});
  t.after(()=>client.close());
  await client.connect(new StdioClientTransport({command:process.execPath,args:[path.join(alias,"dist/mcp-server.mjs")],cwd:home,env,stderr:"pipe"}));
  assert.ok((await client.listTools()).tools.some(t=>t.name==="comfyui_validate_workflow"));
  assert.deepEqual(JSON.parse(execFileSync(process.execPath,[path.join(alias,"dist/hook.mjs")],
    {env,cwd:home,input:'{"hookEventName":"PreToolUse"}',encoding:"utf8"})),{decision:"allow"});
  assert.match(execFileSync(process.execPath,[path.join(alias,"scripts/windows/host-proof.mjs"),"--help"], {env,cwd:home,encoding:"utf8"}),/host-proof\.mjs prepare/);
  // Validate an intentionally empty target. A silent code 0 means the script never ran.
  await fs.mkdir(path.join(home,"empty"));
  const r=spawnSync(process.execPath,[path.join(alias,"scripts/validate-plugin.mjs"),path.join(home,"empty")],
    {env:{...env,AGY_CLI:path.join(home,"no-such-cli"),AGY_REQUIRE_CLI:"0"},cwd:home,encoding:"utf8"});
  assert.equal(r.status,1); assert.match(r.stderr,/ERROR:/);
});
