import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createComfyMcpRuntime} from '../src/mcp/server.ts';
import {mock, until} from './scoped/engine/mock.mjs';

const graph = JSON.parse(await readFile(new URL('../examples/01-local-smoke.api.json',import.meta.url),'utf8'));
graph[3] = structuredClone(graph[1]); // a second node of the same declared class
const objectInfo = {
  EmptyImage: {input:{required:{width:['INT'],height:['INT'],color:['INT'],batch_size:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage: {input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};

test('scoped MCP progress delivery is advisory and repeated node types still report new node progress', {timeout:15000}, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r17-progress-'));
  const originalHome = process.env.AGY_COMFY_HOME;
  process.env.AGY_COMFY_HOME = path.join(home,'old');
  t.after(() => {
    if (originalHome === undefined) delete process.env.AGY_COMFY_HOME;
    else process.env.AGY_COMFY_HOME = originalHome;
  });
  const device = await mock({objectInfo});
  const runtime = createComfyMcpRuntime({dataDir:path.join(home,'new')});
  const client = new Client({name:'scope-progress-transport-failure',version:'1'});
  const [clientWire,serverWire] = InMemoryTransport.createLinkedPair();
  const send = serverWire.send.bind(serverWire);
  let failed = false;
  serverWire.send = async (message,opts) => {
    if (!failed && message.method === 'notifications/progress') {
      failed = true;
      throw Error('only the first progress write failed');
    }
    return send(message,opts);
  };
  t.after(async () => {
    await client.close().catch(() => {});
    await runtime.shutdown();
    await device.stop();
    await rm(home,{recursive:true,force:true});
  });
  await runtime.server.connect(serverWire);
  await client.connect(clientWire);
  async function call(name,args={},opts) {
    const reply = await client.callTool({name:'comfyui_'+name,arguments:args},undefined,opts);
    assert.ok(!reply.isError,reply.content[0]?.text);
    return reply.structuredContent ?? JSON.parse(reply.content[0].text);
  }
  const {sessionKey} = await call('open_session');
  await call('connect',{sessionKey,url:device.base});
  const {workflow} = await call('import_workflow',{sessionKey,name:'progress evidence',graph});
  const updates = [];
  const workflowRun = call('run_workflow',{sessionKey,workflowId:workflow.id,mode:'sync',timeoutMs:6500,idempotencyKey:'only-one-post'},
    {onprogress: update => updates.push(update)});
  let failure;
  const settled = workflowRun.then(value => ({value}), error => {failure = error; return {error};});
  await until(() => failed);
  const pid = device.posts[0].id;
  const emit = node => device.event(pid,'progress',{node,value:1,max:5});
  const ticks = () => updates.filter(p=>p.message === 'running · EmptyImage · 1/5');
  device.event(pid,'execution_start');
  emit('1');
  await until(() => failure || ticks().length === 1,3000);
  assert.ifError(failure);
  // Same status, class and steps, but a different graph node.
  emit('3');
  await until(() => failure || ticks().length === 2,3000);
  assert.ifError(failure);
  device.finish(pid);
  const result = await settled;
  if (result.error) throw result.error;
  assert.equal(result.value.job.status,'succeeded');
  assert.equal(result.value.job.promptId,pid);
  assert.equal(result.value.timedOut,false);
  const finished = await call('wait_job',{sessionKey,jobId:result.value.job.id});
  assert.equal(finished.job.id,result.value.job.id);
  assert.equal(finished.timedOut,false);
  const replay = await call('run_workflow',{sessionKey,workflowId:workflow.id,mode:'sync',idempotencyKey:'only-one-post'});
  assert.equal(replay.job.id,result.value.job.id);
  assert.equal(replay.timedOut,false);
  assert.equal(device.posts.length,1);
  assert.ok(updates.every((p,i) => i === 0 || p.progress > updates[i-1].progress));
});
