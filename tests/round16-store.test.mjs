import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = process.env.AGY_BUNDLE_DIR ?? fileURLToPath(new URL("../", import.meta.url));
const graph = JSON.parse(await readFile(new URL("../examples/01-local-smoke.api.json", import.meta.url)));
async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "agy-store-r16-"));
  const data = path.join(home, "data"), clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map(c => c.close()));
    await rm(home, { recursive: true, force: true });
  });
  const open = async () => {
    const client = new Client({name:"R16 store", version:"1"}); clients.push(client);
    await client.connect(new StdioClientTransport({command:process.execPath, args:[path.join(root, "dist/mcp-server.mjs")],
      env:{...process.env, HOME:home, USERPROFILE:home, AGY_COMFY_HOME:path.join(home,"private"), AGY_COMFYUI_DATA_DIR:data,
        AGY_COMFYUI_NO_POINTER:"1", AGY_COMFYUI_PREFLIGHT:"1"}, stderr:"pipe"}));
    const raw = (name,args) => client.callTool({name:"comfyui_"+name, arguments:args});
    const call = async (name,args) => {
      const r = await raw(name,args);
      assert.ok(!r.isError, r.content[0]?.text);
      return r.structuredContent ?? JSON.parse(r.content[0].text);
    };
    return {raw,call};
  };
  return {data,open,...await open()};
}
const importArgs = {name:"Project",workflowJson:graph,autoValidate:false};
test("stdio imports retain former references and orphan raw files without assigning them to another graph", async t => {
  const {call,raw,data,open} = await fixture(t);
  const {workflow} = await call("import_workflow",{...importArgs,references:{"old-note.txt":"First workflow only"}});
  assert.equal(workflow.id, "project");
  assert.equal((await call("delete_workflow",{workflowId:workflow.id,confirm:true})).deleted,true);
  const orphan = path.join(data,"workflows","Project-2.JSON");
  await writeFile(orphan, "Original unindexed graph bytes");
  const fail = await raw("import_workflow",{...importArgs,overwrite:true});
  assert.ok(fail.isError, "explicit overwrite cannot adopt an unindexed skill pack");
  const other = await open();
  const pair = await Promise.all([call("import_workflow",importArgs),other.call("import_workflow",importArgs)]);
  assert.deepEqual(pair.map(r => r.workflow.id).sort(),["project-3","project-4"]);
  for (const {workflow} of pair) {
    const note = await raw("ui_workflow_action",{action:"read_skill",workflowId:workflow.id,relPath:"references/old-note.txt"});
    assert.ok(note.isError || !note.content.some(x => x.text?.includes("First workflow only")));
  }
  assert.equal(await readFile(orphan,"utf8"),"Original unindexed graph bytes");
  assert.equal(await readFile(path.join(data,"skills","project","references","old-note.txt"),"utf8"),"First workflow only");
});
test("an initialized MCP process will not restore its stale index on a write after store loss", async t => {
  const {call,raw,data} = await fixture(t);
  await call("import_workflow",importArgs);
  const index = path.join(data,"store.json"), backup = index+".saved";
  await rename(index,backup);
  const refused = await raw("import_workflow",{...importArgs,name:"Unpublished"});
  assert.ok(refused.isError,"no mutation before the authoritative index is restored");
  await assert.rejects(readFile(index),{code:"ENOENT"});
  await assert.rejects(readFile(path.join(data,"workflows","unpublished.json")),{code:"ENOENT"});
  await rename(backup,index);
  assert.equal((await call("import_workflow",{...importArgs,name:"After recovery"})).workflow.id,"after-recovery");
});
