import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { ComfySidecarDaemon } from '../src/sidecar/main.ts';
import { PluginStore } from '../src/store/store.ts';
import { mock } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';

async function waitUntil(predicate) {
  const until = performance.now() + 2500;
  while (!predicate() && performance.now() < until) await delay(10);
  assert.ok(predicate(), 'background fixture did not reach expected state');
}

test('sidecar stale-job maintenance is scoped to the selected ComfyUI device', {timeout:6000}, async t => {
  const data = await mkdtemp(path.join(os.tmpdir(), 'agy-r27-sidecar-endpoint-'));
  const device = await mock({});
  const store = new PluginStore(data);
  store.updateSettings({comfyUrl:device.base,autoDetect:false});
  const daemon = new ComfySidecarDaemon({dataDir:data,reconcileIntervalMs:30});
  t.after(async () => {
    daemon.stop();
    await device.stop();
    await rm(data,{recursive:true,force:true});
  });

  let advanced = 0;
  const clock = Date.now;
  t.mock.method(Date,'now',()=>clock()+advanced);
  const persist = (id, url, clientId) => {
    const job = {
      id, promptId:id, clientId, comfyUrl:url, status:'queued',
      createdAt:new Date().toISOString(), outputs:[], mode:'async', workflowName:'sidecar fixture',
      progress:{label:'queued', percent:null, isDeterminate:false}
    };
    store.reserveNewJob(job);
    if (url===device.base) device.queue.set(job.promptId,{state:'queued',d:{prompt:{},client_id:clientId}});
  };
  persist('activeElsewhere','http://127.0.0.1:8989','another-process');
  persist('sidecarOwned',device.base,daemon.ws.getClientId());
  await daemon.start();
  const queueReads = () => device.requests.filter(r=>r==='GET /queue').length;
  // Startup and the first WebSocket open each reconcile once. Start measuring
  // stale-job activity only after both reads have reached the device.
  await waitUntil(()=>daemon.ws.getStatus().connected && queueReads()>=2);
  const before = queueReads();
  advanced = 17_000;
  await delay(120);
  assert.equal(queueReads(),before,
    'stale foreign work from a different device must not trigger reconciliation of healthy local work');
  persist('activeHere',device.base,'another-process');
  await delay(120);
  advanced = 34_000;
  await waitUntil(()=>queueReads()>before);
  assert.equal(device.posts.length,0,'maintenance has no admission side effect');
});
