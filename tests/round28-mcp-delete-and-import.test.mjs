import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { strToU8, zipSync } from 'fflate';
import { createComfyMcpRuntime } from '../src/mcp/server.ts';
import { PluginStore } from '../src/store/store.ts';

const graph=JSON.parse(await readFile(new URL('../examples/01-local-smoke.api.json',import.meta.url),'utf8'));
const payload=JSON.stringify(graph);
const endpoint='http://127.0.0.1:8179', alternate='http://127.0.0.1:8189';
const unpack=result=>result.structuredContent??JSON.parse(result.content[0].text);

async function setup(t) {
  const home=await mkdtemp(join(tmpdir(),'agy-r28-mcp-safety-'));
  const runtime=createComfyMcpRuntime({dataDir:home});
  runtime.client.setEndpoint(endpoint,false);
  runtime.client.getObjectInfo=async()=>{throw Error('offline fixture');};
  const client=new Client({name:'round28-mcp',version:'1'});
  const [cw,sw]=InMemoryTransport.createLinkedPair();
  t.after(async()=>{
    await client.close();
    await runtime.shutdown();
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:70});
  });
  await runtime.server.connect(sw);
  await client.connect(cw);
  const call=(name,args,signal)=>client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:4000,signal});
  const read=async(name,args)=>{
    const result=await call(name,args);
    assert.equal(result.isError??false,false,result.content[0]?.text);
    return unpack(result);
  };
  const imported=()=>read('import_workflow',{name:'Review Target',workflowJson:graph,autoValidate:false});
  return {home,runtime,client,call,read,imported};
}

test('advertised model deletion is destructive and pins the exact reviewed native revision under the shared lock',async t=>{
  const {home,runtime,client,call,read,imported}=await setup(t);
  const {tools}=await client.listTools();
  const schema=tools.find(tool=>tool.name==='comfyui_delete_workflow');
  assert.equal(schema.annotations.destructiveHint,true);
  assert.ok(schema.inputSchema.properties.expectedWorkflowUpdatedAt);
  const first=(await imported()).workflow;
  const file=join(runtime.store.paths.workflowsDir,first.id+'.json');
  const checked={workflowId:first.id,expectedWorkflowUpdatedAt:first.updatedAt,confirm:true};
  const name=await call('delete_workflow',{...checked,workflowId:first.name});
  assert.equal(name.isError,true);
  assert.equal(unpack(name).deleted,false);
  await access(file,constants.F_OK);

  // Simulate a separate writer changing the row after the tool entered, at
  // the mutation boundary. Only the transaction's reread can prevent deletion.
  const writer=new PluginStore(home);
  const originalDelete=runtime.store.deleteWorkflow.bind(runtime.store);
  let written;
  runtime.store.deleteWorkflow=(id,options)=>{
    runtime.store.deleteWorkflow=originalDelete;
    const newer=writer.getWorkflow(id,true);
    newer.description='independently updated';
    written=writer.upsertWorkflow(newer,{overwrite:true,expectedUpdatedAt:first.updatedAt});
    return originalDelete(id,options);
  };
  const stale=await call('delete_workflow',checked);
  assert.equal(stale.isError,true);
  assert.equal(unpack(stale).code,'WORKFLOW_REVISION_MISMATCH');
  assert.equal(unpack(stale).deleted,false);
  assert.equal(unpack(stale).currentWorkflowUpdatedAt,written.updatedAt);
  assert.notEqual(written.updatedAt,first.updatedAt);
  await access(file,constants.F_OK);

  assert.deepEqual(await read('delete_workflow',{...checked,expectedWorkflowUpdatedAt:written.updatedAt}),{
    ok:true,deleted:true,workflowId:first.id,deletedWorkflowUpdatedAt:written.updatedAt,
  });
  await assert.rejects(access(file,constants.F_OK),{code:'ENOENT'});
  const absent=await call('delete_workflow',checked);
  assert.equal(unpack(absent).code,'WORKFLOW_REVISION_MISMATCH');
  assert.equal(unpack(absent).deleted,false);
});

test('a concurrent edit after an unpinned compatibility lookup cannot silently change the delete target',async t=>{
  const {home,runtime,call,imported}=await setup(t);
  const wf=(await imported()).workflow;
  const writer=new PluginStore(home);
  const remove=runtime.store.deleteWorkflow.bind(runtime.store);
  runtime.store.deleteWorkflow=(id,options)=>{
    const changed=writer.getWorkflow(id,true);
    changed.description='edited before deletion';
    writer.upsertWorkflow(changed,{overwrite:true,expectedUpdatedAt:wf.updatedAt});
    return remove(id,options);
  };
  const result=await call('delete_workflow',{workflowId:wf.id,confirm:true});
  assert.equal(result.isError,true);
  assert.equal(unpack(result).code,'WORKFLOW_REVISION_MISMATCH');
  assert.equal(writer.getWorkflow(wf.id).description,'edited before deletion');
});

const variants=[
  {action:'import_json',jsonText:payload,name:'Canceled JSON'},
  {action:'import_zip',zipBase64:Buffer.from(zipSync({'workflow.json':strToU8(payload)})).toString('base64'),name:'Canceled ZIP'},
];

for (const args of variants) {
  test('MCP cancellation retires a staged Studio '+args.action+' before local files or index are written',async t=>{
    const {runtime,call,read}=await setup(t);
    const started=Promise.withResolvers(),release=Promise.withResolvers();
    t.after(()=>release.resolve());
    runtime.client.getObjectInfo=async(_node,signal)=>{
      started.resolve(signal);
      await release.promise; // simulated catalogue that can complete even after cancellation
      return {};
    };
    const caller=new AbortController();
    const waiting=call('ui_workflow_action',args,caller.signal);
    const rejected=assert.rejects(waiting);
    const requestSignal=await started.promise;
    assert.ok(requestSignal,'local import must forward a combined endpoint and MCP signal');
    caller.abort();
    await rejected;
    await t.waitFor(()=>assert.equal(requestSignal.aborted,true),{timeout:2000});
    release.resolve();
    await setImmediate();
    assert.equal((await read('list_workflows',{})).total,0);
    assert.equal(runtime.store.listWorkflows().length,0);
  });

  test('Studio '+args.action+' cannot persist against a changed device, but still imports offline',async t=>{
    const {runtime,call,read}=await setup(t);
    const started=Promise.withResolvers(),release=Promise.withResolvers();
    let requested=0;
    t.after(()=>release.resolve());
    runtime.client.getObjectInfo=async()=>{requested++;return {};};
    const mismatch=await call('ui_workflow_action',{...args,expectedComfyUrl:alternate});
    assert.equal(mismatch.isError,true);
    assert.equal(unpack(mismatch).imported,false);
    assert.equal(requested,0);

    runtime.client.getObjectInfo=async()=>{started.resolve();await release.promise;return {};};
    const waiting=call('ui_workflow_action',{...args,expectedComfyUrl:endpoint});
    await started.promise;
    runtime.client.setEndpoint(alternate,false);
    release.resolve();
    const stale=await waiting;
    assert.equal(stale.isError,true);
    assert.equal(unpack(stale).code,'COMFY_READBACK_CHANGED');
    assert.equal(unpack(stale).expectedComfyUrl,endpoint);
    assert.equal(unpack(stale).currentComfyUrl,alternate);
    assert.equal((await read('list_workflows',{})).total,0);

    runtime.client.getObjectInfo=async()=>{throw Error('offline fixture');};
    const imported=await read('ui_workflow_action',{...args,expectedComfyUrl:alternate});
    assert.equal(imported.workflow.name,args.name);
    assert.equal((await read('list_workflows',{})).total,1);
  });
}
