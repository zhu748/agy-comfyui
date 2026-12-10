// Run against fresh isolated stock ComfyUI with --cpu, and a built plugin directory.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [url, root] = process.argv.slice(2);
if (!url || !root) throw Error('Usage: node tests/real/fresh25-native-progress.mjs <isolated-loopback-ComfyUI> <bundle directory>');
const endpoint = new URL(url);
assert.equal(endpoint.hostname,'127.0.0.1');
assert.equal(endpoint.protocol,'http:');
assert.equal(endpoint.pathname+endpoint.search+endpoint.hash,'/');
assert.equal(endpoint.username+endpoint.password,'');
const json = async route => {
  const response = await fetch(new URL(route,endpoint),{redirect:'error',signal:AbortSignal.timeout(5000)});
  assert.ok(response.ok);
  return response.json();
};
const stats = await json('/system_stats');
assert.ok(stats.devices.some(device => device.type === 'cpu'));
assert.deepEqual(await json('/history'),{},'requires a dedicated fresh instance');
assert.deepEqual(await json('/queue'),{queue_running:[],queue_pending:[]});
process.env.AGY_COMFYUI_NO_POINTER = '1';
const data = await mkdtemp(join(tmpdir(),'agy-fresh25-native-progress-'));
let daemon;
try {
  const {ComfySidecarDaemon} = await import(pathToFileURL(resolve(root,'dist/sidecar.mjs')));
  daemon = new ComfySidecarDaemon({dataDir:data});
  daemon.store.updateSettings({comfyUrl:endpoint.origin,autoDetect:false,notifyMode:'none'});
  await daemon.start();
  await daemon.ws.ready();
  const published = [];
  daemon.jobManager.on('job_updated', job => {
    if (job.status === 'running' && job.progress.nodeStates)
      published.push({jobId:job.id,total:job.progress.totalNodes,done:job.progress.executedNodeCount,
        states:Object.keys(job.progress.nodeStates).length});
  });
  const graph = {
    1:{class_type:'EmptyImage',inputs:{width:29,height:19,batch_size:1,color:0x306090}},
    2:{class_type:'ImageInvert',inputs:{image:['1',0]}},
    3:{class_type:'ImageInvert',inputs:{image:['2',0]}},
    4:{class_type:'SaveImage',inputs:{images:['3',0],filename_prefix:'fresh25-progress'}},
  };
  const offered = await daemon.jobManager.submitWorkflow({
    prompt:graph,workflowName:'Stock CPU native progress',studioScope:'isolated-cpu',
    mode:'async',noticePlan:null,
  });
  const job = await daemon.jobManager.waitForJob(offered.id,{timeoutMs:15000});
  assert.equal(job.status,'completed');
  const bytes = await readFile(job.outputs[0].localPath);
  assert.deepEqual([bytes.readUInt32BE(16),bytes.readUInt32BE(20)],[29,19]);
  assert.deepEqual(Object.keys(await json('/history')),[job.promptId]);
  const samples = published.filter(sample=>sample.jobId===job.id);
  assert.ok(samples.some(sample=>sample.states>0 && sample.states<4),'stock WS did not produce a partial state sample');
  assert.ok(samples.every(sample=>sample.total===4 && sample.done<=4),JSON.stringify(samples));
  console.log('PASS stock ComfyUI '+stats.system.comfyui_version+' CPU; partial WS samples keep the four-node plan and archive 29×19 PNG.');
} finally {
  await daemon?.stop();
  await rm(data,{recursive:true,force:true});
}
