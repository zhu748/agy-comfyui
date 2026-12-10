// Pass a fresh isolated loopback ComfyUI CPU endpoint and built plugin directory.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [raw, bundle] = process.argv.slice(2);
if (!raw || !bundle) throw Error('URL and bundle directory required');
const endpoint = new URL(raw);
assert.equal(endpoint.protocol, 'http:');
assert.equal(endpoint.hostname, '127.0.0.1');
assert.equal(endpoint.pathname, '/');
assert.equal(endpoint.username + endpoint.password + endpoint.search + endpoint.hash, '');
const read = async route => {
  const response = await fetch(new URL(route, endpoint), { redirect:'error', signal:AbortSignal.timeout(5000) });
  assert.ok(response.ok, route + ' HTTP ' + response.status);
  return response;
};
const stats = await (await read('/system_stats')).json();
const empty = { queue_running:[], queue_pending:[] };
assert.ok(stats.devices.some(device => device.type === 'cpu'));
assert.deepEqual(await (await read('/queue')).json(), empty);
assert.deepEqual(await (await read('/history')).json(), {}, 'requires an isolated device');
process.env.AGY_COMFYUI_NO_POINTER = '1';
const data = await mkdtemp(join(tmpdir(), 'agy-fresh24-native-real-'));
let daemon;
try {
  const { ComfySidecarDaemon } = await import(pathToFileURL(resolve(bundle, 'dist/sidecar.mjs')));
  daemon = new ComfySidecarDaemon({ dataDir:data });
  daemon.store.updateSettings({ comfyUrl:endpoint.origin, autoDetect:false, notifyMode:'none' });
  await daemon.start();
  await daemon.ws.ready();
  // The stock empty acknowledgement is positively recognized by the
  // updated native client; do not inject false responses into this lane.
  await daemon.client.clearPendingQueue();
  assert.deepEqual(await daemon.client.getQueue(), empty);
  const offered = await daemon.jobManager.submitWorkflow({
    prompt:{
      1:{ class_type:'EmptyImage', inputs:{width:32,height:24,batch_size:1,color:0x306090} },
      2:{ class_type:'SaveImage', inputs:{images:['1',0],filename_prefix:'fresh24-native'} },
    },
    workflowName:'fresh24 native control smoke', studioScope:'isolated-native', mode:'async', noticePlan:null,
  });
  const job = await daemon.jobManager.waitForJob(offered.id, {timeoutMs:15000});
  assert.equal(job.status, 'completed');
  const [asset] = job.outputs;
  const bytes = await readFile(asset.localPath);
  assert.equal(bytes.readUInt32BE(16), 32);
  assert.equal(bytes.readUInt32BE(20), 24);
  const history = await (await read('/history')).json();
  assert.deepEqual(Object.keys(history), [job.promptId]);
  assert.equal(history[job.promptId].prompt[3].agy_job_id, job.id);
  assert.deepEqual(await daemon.client.getQueue(), empty);
  console.log('PASS real ComfyUI ' + stats.system.comfyui_version +
    ' CPU: stock empty queue-mutation ACK; native WebSocket submit, exact one history and 32×24 archived PNG; no notifications.');
} finally {
  await daemon?.stop();
  await rm(data, {recursive:true,force:true});
}
