import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ComfyClient } from '../src/comfyui/client.ts';
import { ComfyWsMonitor } from '../src/comfyui/ws-monitor.ts';
import { JobManager } from '../src/jobs/job-manager.ts';
import { PluginStore } from '../src/store/store.ts';
import { mock, until } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';

const promptId = 'third-party-prompt', foreign = 'another-ComfyUI-client';
const graph = {'1':{class_type:'Fixture',inputs:{}}};
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(),'agy-fresh26-external-'));
  const reached = Promise.withResolvers(), release = Promise.withResolvers();
  let blockNext = false, snapshots = 0;
  const device = await mock({async onQueueSnapshot() {
    snapshots++;
    if (!blockNext) return;
    blockNext = false;
    reached.resolve();
    await release.promise;
  }});
  const store = new PluginStore(home);
  const ws = new ComfyWsMonitor({httpUrl:device.base});
  const manager = new JobManager(store,new ComfyClient(device.base),ws);
  t.after(async () => {
    release.resolve();
    ws.stop();
    await device.stop();
    await rm(home,{recursive:true,force:true});
  });
  const initial = once(ws,'status');
  await ws.ready();
  await initial;
  const raw = device.sockets.get(ws.getClientId());
  const status = async n => {
    const observed = once(manager,'ws_status');
    raw.send(JSON.stringify({type:'status', data:{status:{exec_info:{queue_remaining:n}}}}));
    await observed;
  };
  const row = {id:promptId,prompt:graph,client_id:foreign};
  device.posts.push(row);
  device.queue.set(promptId,{state:'running',d:row});
  return {
    manager, store, status, snapshots:() => snapshots,
    async finish(remaining) {
      device.finish(promptId,{notify:false,outputs:{}});
      await status(remaining);
    },
    holdNext() { blockNext = true; return {reached:reached.promise, release:release.resolve}; },
  };
}

test('a terminal queue broadcast received during a stale native scan gets a fresh readback',
  {timeout:4500},async t => {
    const f = await fixture(t);
    const adopted = await f.manager.attachExternalJob(promptId,'current-studio');
    assert.equal(adopted.status,'running');
    const hold = f.holdNext();
    await f.status(1);
    await hold.reached;
    const before = f.snapshots();
    // Stock task_done stores history before broadcasting status. There can
    // still be other work, so recovery cannot just special-case queue=0.
    await f.finish(3);
    await f.status(2);
    await f.status(1);
    hold.release();
    await until(() => f.store.getJob(adopted.id).status === 'completed', 1200);
    assert.equal(f.snapshots(),before+1,'broadcasts while a scan is blocked coalesce to one fresh queue read');
  });

test('attach catches a foreign task that finished before the association was written',
  {timeout:4500},async t => {
    const f = await fixture(t);
    const hold = f.holdNext();
    const attach = f.manager.attachExternalJob(promptId,'current-studio');
    await hold.reached;
    await f.finish(0);
    assert.equal(f.store.listJobs().length,0,'broadcast preceded the durable association');
    hold.release();
    const adopted = await attach;
    await until(() => f.store.getJob(adopted.id).status === 'completed',1200);
    assert.equal(f.store.listJobs().length,1,'readback must not create another job');
  });
