import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { JobEngine } from '../src/scoped/engine/index.ts';
import { Broker } from '../src/scoped/service/broker.ts';
import { descriptor, mock, until } from './scoped/engine/mock.mjs';

const graph = JSON.parse(await readFile(new URL('../examples/01-local-smoke.api.json', import.meta.url)));
const objectInfo = {
  EmptyImage: { input: { required: { width:['INT'], height:['INT'], batch_size:['INT'], color:['INT'] } },
    output:['IMAGE'], python_module:'nodes' },
  SaveImage: { input: { required: { images:['IMAGE'], filename_prefix:['STRING'] } },
    output:[], output_node:true, python_module:'nodes' },
};
async function fixture(t, count) {
  const home = await mkdtemp(path.join(tmpdir(), 'agy-output-readers-'));
  const options = { objectInfo }, device = await mock(options);
  const owner = new Broker(home);
  const { sessionKey } = await owner.call('open_session', {});
  const call = (name, args = {}, signal) => owner.call(name, { sessionKey, ...args }, signal);
  await call('connect', { url:device.base });
  const { workflow } = await call('import_workflow', { name:'Delayed output history', graph });
  const jobs = [];
  for (let i=0; i<count; i++) {
    const { job } = await call('run_workflow', { workflowId:workflow.id, idempotencyKey:'once-'+i });
    device.finish(job.promptId, { status:'error', outputs:{ 2:{ images:[descriptor(i+'.png')] } } });
    assert.equal((await call('wait_job', { jobId:job.id, timeoutMs:3000 })).job.status, 'failed');
    jobs.push(job);
  }
  const release = Promise.withResolvers(), requested = [];
  options.onHistory = async pid => { requested.push(pid); await release.promise; };
  t.after(async () => {
    release.resolve(); await owner.close(); await device.stop();
    await rm(home, { recursive:true, force:true });
  });
  return { owner, call, device, jobs, requested, release };
}
async function promptly(p) {
  let timer;
  try {
    return await Promise.race([p, new Promise((_,reject) => {
      timer = setTimeout(() => reject(Error('Still waiting on held device history')), 1600);
    })]);
  } finally { clearTimeout(timer); }
}

test('linked receipt and output listing share one read; leaving one does not block it or interrupt the other', {timeout:10000}, async t => {
  const f = await fixture(t,1), j = f.jobs[0], controller = new AbortController();
  const {receipt} = await f.call('create_receipt', {jobId:j.id});
  const leaving = f.call('get_outputs', {jobId:j.id}, controller.signal).catch(e=>e);
  await until(() => f.requested.length===1);
  // The observer signals after the real method joined the active read.
  // No network or return behavior is replaced and no sleep orders the calls.
  const joined = Promise.withResolvers();
  const original = JobEngine.prototype.refreshOutputs;
  t.mock.method(JobEngine.prototype,'refreshOutputs',function(...args) {
    const result = original.apply(this,args); joined.resolve(); return result;
  });
  const returned = f.owner.call('read_completion', {receipt});
  await joined.promise;
  controller.abort();
  try {
    assert.equal((await promptly(leaving)).name,'AbortError');
    assert.deepEqual(f.requested,[j.promptId]);
  } finally { f.release.resolve(); }
  const result = await returned;
  assert.equal(result.job.status,'failed');
  assert.deepEqual(result.job.outputs,[{kind:'image',mime:'image/png'}]);
  assert.deepEqual(f.requested,[j.promptId]);
  assert.equal(f.device.posts.length,1);
});

test('explicit history reads share a bounded archive budget; a departed queued caller sends nothing', {timeout:12000}, async t => {
  const f = await fixture(t,4), stop = new AbortController();
  const read = (i, signal) => f.call('get_outputs', {jobId:f.jobs[i].id},signal);
  const active = [read(0),read(1)];
  await until(() => f.requested.length===2);
  const abandoned = read(2,stop.signal).catch(e=>e), later = read(3);
  try {
    await new Promise(resolve=>setTimeout(resolve,80));
    assert.equal(f.requested.length,2,'do not issue four parallel historical device reads');
    stop.abort();
    assert.equal((await promptly(abandoned)).name,'AbortError');
  } finally { f.release.resolve(); }
  const results=await Promise.all([...active,later]);
  assert.deepEqual(results.map(r=>r.outputs[0].filename),['0.png','1.png','3.png']);
  assert.deepEqual(new Set(f.requested),new Set([0,1,3].map(i=>f.jobs[i].promptId)));
  assert.equal((await read(2)).outputs[0].filename,'2.png','fresh read is not poisoned by the abandoned one');
  assert.equal(f.device.posts.length,4);
});
