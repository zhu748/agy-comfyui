import { publishedTool, executable } from '../integrated-map.mjs';
// Independent black-box checks of the packaged entry point and local-only protocol.
// AGY_BUNDLE_DIR may point at an extracted release instead of the source checkout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock, until } from '../engine/mock.mjs';

const source = fileURLToPath(new URL('../../../', import.meta.url));
const bundle = process.env.AGY_BUNDLE_DIR || source;
const entry = executable(bundle,'server');
const cap = 8 * 1024 * 1024;
function env(home) {
  // Never pass real app configuration or application secrets to fixture processes.
  const p = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'ComSpec', 'TMP', 'TEMP', 'TMPDIR'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
  return {...p, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_DATA_HOME: home, AGY_COMFY_HOME: path.join(home,'private'), AGY_COMFYUI_PLUGIN_DATA:path.join(home,'shared')};
}
async function within(p, ms, message) {
  let t; try { return await Promise.race([p,new Promise((_, reject) => {t = setTimeout(() => reject(Error(message)),ms)})]); }
  finally { clearTimeout(t); }
}
function silentWav(bytes) {
  const b = Buffer.alloc(bytes);
  b.write('RIFF'); b.writeUInt32LE(bytes - 8,4); b.write('WAVEfmt ',8);
  b.writeUInt32LE(16,16); b.writeUInt16LE(1,20); b.writeUInt16LE(1,22);
  b.writeUInt32LE(44100,24); b.writeUInt32LE(88200,28); b.writeUInt16LE(2,32); b.writeUInt16LE(16,34);
  b.write('data',36); b.writeUInt32LE(bytes - 44,40); return b;
}
const info = {
  EmptyImage:{input:{required:{width:['INT',{min:1,max:8192}],height:['INT',{min:1,max:8192}],batch_size:['INT',{min:1,max:64}],color:['INT',{min:0,max:16777215}]}},output:['IMAGE'],output_node:false,python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'}
};

test('packaged MCP process exits on host stdin EOF without OS signals and removes its broker record', {timeout:20000}, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(),'agy-stdio-eof-'));
  const proc = spawn(process.execPath,[entry],{stdio:['pipe','pipe','pipe'],env:env(home),windowsHide:true});
  const closed = once(proc,'close');
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    await closed; await rm(home,{recursive:true,force:true});
  });
  const parser = createInterface({input:proc.stdout});
  const lines = parser[Symbol.asyncIterator]();
  const write = p => proc.stdin.write(JSON.stringify({jsonrpc:'2.0',...p})+'\n');
  const answer = async id => {
    while(true) {
      const {value,done} = await within(lines.next(),6000,'no MCP response');
      assert.equal(done,false); const msg = JSON.parse(value); if (msg.id === id) return msg;
    }
  };
  write({id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'independent-eof',version:'1'}}});
  assert.equal((await answer(1)).result.serverInfo.name,'agy-comfyui');
  write({method:'notifications/initialized'}); write({id:2,method:'tools/call',params:{name:'comfyui_open_session',arguments:{}}});
  assert.match((await answer(2)).result.structuredContent.sessionKey,/^[a-f0-9]{32}$/);
  const desc = path.join(home,'private','broker-v1.json'); assert.ok((await stat(desc)).isFile());
  const start = performance.now(); proc.stdin.end();
  assert.deepEqual(await within(closed,3000,'MCP owner remained alive after host closed stdin'),[0,null]);
  await assert.rejects(stat(desc), {code:'ENOENT'});
  t.diagnostic('Host EOF → cleaned broker + normal process exit: '+Math.round(performance.now()-start)+' ms in this process fixture.');
});

test('two packaged MCP processes: 8 MiB WAV crosses proxy, owner transfers and work is not resubmitted', {timeout:45000}, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(),'agy-owner-review-'));
  const comfy = await mock({objectInfo:info}), clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map(c => c.close()));
    await comfy.stop(); await rm(home,{recursive:true,force:true});
  });
  const client = async (name) => {
    const c = new Client({name,version:'1'},{capabilities:{}});
    clients.push(c); await c.connect(new StdioClientTransport({command:process.execPath,args:[entry],stderr:'pipe',env:env(home)})); return c;
  };
  const call = async (c,k,args={}) => {
    const r = await c.callTool({name:publishedTool(k),arguments:args});assert.notEqual(r.isError,true,k+': '+(r.content[0]?.text??'tool error')); return r.structuredContent;
  };
  const owner = await client('independent-owner'), observer = await client('independent-observer');
  const {sessionKey} = await call(owner,'open_session'); const s = {sessionKey};
  assert.equal((await call(owner,'connect',{...s,url:comfy.base})).connection.connected,true);
  // The observer uses both real MCP stdio and the authenticated in-user broker transport.
  const uploaded = await call(observer,'upload_media',{...s,filename:'silence.wav',mime:'audio/wav',data:silentWav(cap).toString('base64')});
  assert.equal(uploaded.name,'silence.wav'); assert.equal(comfy.uploads.length,1);
  const graph = JSON.parse(await readFile(path.join(source,'examples/01-local-smoke.api.json'),'utf8'));
  const workflow = (await call(owner,'import_workflow',{...s,name:'本地交接测试',graph})).workflow;
  const submission = {...s,workflowId:workflow.id,idempotencyKey:'once-across-owners',mode:'async'};
  const job = (await call(owner,'run_workflow',submission)).job;
  assert.equal((await call(observer,'get_job',{...s,jobId:job.id})).job.id,job.id);
  await owner.close();
  const transfer = performance.now();
  await call(observer,'get_job',{...s,jobId:job.id});
  await until(() => comfy.wsCount>=2 && comfy.sockets.size>0,10000);
  const transferMs = Math.round(performance.now()-transfer);
  const waited = call(observer,'wait_job',{...s,jobId:job.id,timeoutMs:6000});
  comfy.event(job.promptId,'execution_start'); comfy.event(job.promptId,'progress',{node:'1',value:1,max:2});
  const end = performance.now(); comfy.finish(job.promptId);
  const restored = (await waited).job; const completionMs = Math.round(performance.now()-end); assert.equal(restored.status,'succeeded'); assert.equal(restored.outputs.length,1);
  assert.equal((await call(observer,'run_workflow',submission)).job.id,job.id); assert.equal(comfy.posts.length,1);
  t.diagnostic('Loopback-only mock: broker failover '+transferMs+' ms; finish → wait result '+completionMs+' ms. Not a Windows/GPU benchmark.');
});
