// Actual stock ComfyUI CPU and the bundled Sidecar; hold delivery of a real queue snapshot.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [url, root] = process.argv.slice(2);
if (!url || !root) throw Error('Pass a fresh isolated loopback ComfyUI CPU URL and built plugin directory.');
const endpoint = new URL(url);
assert.equal(endpoint.hostname,'127.0.0.1');
assert.equal(endpoint.protocol,'http:');
assert.equal(endpoint.pathname+endpoint.search+endpoint.hash,'/');
assert.equal(endpoint.username+endpoint.password,'');
async function json(route, init) {
  const result = await fetch(new URL(route, endpoint),{...init,redirect:'error',signal:AbortSignal.timeout(5000)});
  assert.ok(result.ok,await (result.ok?'':result.text()));
  return result.json();
}
const stats = await json('/system_stats');
assert.ok(stats.devices.some(device => device.type === 'cpu'));
assert.deepEqual(await json('/history'),{});
assert.deepEqual(await json('/queue'),{queue_running:[],queue_pending:[]});
process.env.AGY_COMFYUI_NO_POINTER = '1';
const dir = await mkdtemp(join(tmpdir(),'agy-r26-external-cpu-'));
let daemon;
const pending = Promise.withResolvers();
try {
  const {ComfySidecarDaemon} = await import(pathToFileURL(resolve(root,'dist/sidecar.mjs')));
  daemon = new ComfySidecarDaemon({dataDir:dir,reconcileIntervalMs:60_000});
  daemon.store.updateSettings({comfyUrl:endpoint.origin,autoDetect:false,notifyMode:'none'});
  const firstStatus = once(daemon.ws,'status');
  await daemon.start();
  await daemon.ws.ready();
  await firstStatus;

  let seenWork = false;
  const idle = Promise.withResolvers();
  daemon.ws.on('status',({queueRemaining}) => {
    if (queueRemaining > 0) seenWork = true;
    else if (seenWork) idle.resolve();
  });
  const graph = {1:{class_type:'EmptyImage',inputs:{width:1800,height:1200,batch_size:1,color:0x8090a0}}};
  for (let node=2;node<=13;node++) graph[node] = {class_type:'ImageInvert',inputs:{image:[String(node-1),0]}};
  graph[14]={class_type:'SaveImage',inputs:{images:['13',0],filename_prefix:'fresh26-foreign'}};
  const posted = await json('/prompt', {method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({client_id:'foreign-stock-cpu',prompt:graph})});
  const promptId = posted.prompt_id;
  const actualGetQueue = daemon.client.getQueue.bind(daemon.client);
  let snapshot;
  daemon.client.getQueue = async (...args) => {
    const result = await actualGetQueue(...args);
    if (snapshot) return result;
    snapshot = result;
    await pending.promise;
    return result;
  };
  const attach = daemon.jobManager.attachExternalJob(promptId,'foreign-run-proof');
  attach.catch(()=>{});
  for (let i=0; !snapshot && i<100; ++i) await delay(15);
  assert.ok(snapshot?.queue_running.concat(snapshot.queue_pending).some(row=>row[1]===promptId),
    'test setup needs a real in-flight queue snapshot');
  await Promise.race([idle.promise, delay(8000, undefined, {ref:false}).then(()=>{throw Error('No native completion broadcast');})]);
  assert.deepEqual(daemon.store.listJobs(),[], 'terminal status preceded durable association');
  pending.resolve();
  const adopted = await attach;
  assert.equal(adopted.origin,'external');
  for (let i=0; daemon.store.getJob(adopted.id).status!=='completed' && i<140; ++i) await delay(15);
  const done = daemon.store.getJob(adopted.id);
  assert.equal(done.status,'completed');
  assert.equal(done.clientId,'foreign-stock-cpu');
  assert.equal(done.outputs.length,1);
  const bytes = await readFile(done.outputs[0].localPath);
  assert.equal(bytes.subarray(1,4).toString('ascii'),'PNG');
  assert.deepEqual([bytes.readUInt32BE(16),bytes.readUInt32BE(20)],[1800,1200]);
  assert.deepEqual(Object.keys(await json('/history')),[promptId]);
  console.log('PASS stock ComfyUI '+stats.system.comfyui_version+' CPU; real foreign-client terminal broadcast during attach recovered exact 1800×1200 PNG with one prompt.');
} finally {
  pending.resolve();
  await daemon?.stop();
  await rm(dir,{recursive:true,force:true});
}
