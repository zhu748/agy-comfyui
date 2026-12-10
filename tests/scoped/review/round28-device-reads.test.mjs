import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { atomic } from '../../../src/scoped/service/common.ts';
import { descriptor, mock } from '../engine/mock.mjs';

const graph = JSON.parse(await readFile(new URL('../../../examples/01-local-smoke.api.json', import.meta.url)));
const objectInfo = {
  EmptyImage: {
    input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } },
    output: ['IMAGE'], output_node: false, python_module: 'nodes',
  },
  SaveImage: {
    input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    output: [], output_node: true, python_module: 'nodes',
  },
};

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r28-scoped-device-'));
  const device = await mock({ objectInfo });
  const owner = new Broker(home), peer = new Broker(home);
  t.after(async () => {
    await Promise.allSettled([owner.close(), peer.close()]);
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await owner.call('open_session', {});
  const call = (method, args = {}, signal) => owner.call(method, { sessionKey, ...args }, signal);
  const callPeer = (method, args = {}, signal) => peer.call(method, { sessionKey, ...args }, signal);
  await call('connect', { url: device.base });
  return { home, device, sessionKey, call, callPeer };
}

for (const [method, route] of [['system_info', '/system_stats'], ['list_nodes', '/object_info']]) {
  test('aborting scoped ' + method + ' stops blocking explicit reconnect', { timeout: 10000 }, async t => {
    const f = await fixture(t), other = await mock();
    t.after(() => other.stop());
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const fetch = globalThis.fetch;
    let upstreamReads = 0;
    globalThis.fetch = async (input, init) => {
      if (String(input) !== f.device.base + route) return fetch(input, init);
      upstreamReads++;
      entered.resolve();
      // A client-shaped upstream wait that only stops early if given a signal.
      init?.signal?.throwIfAborted();
      await new Promise((resolve, reject) => {
        const abort = () => reject(init.signal.reason);
        init?.signal?.addEventListener('abort', abort, { once: true });
        release.promise.then(resolve).finally(() => init?.signal?.removeEventListener('abort', abort));
      });
      return fetch(input, init);
    };
    const controller = new AbortController();
    const oldRead = f.call(method, {}, controller.signal).then(
      value => ({ value }), error => ({ error }),
    );
    let replacement;
    try {
      await entered.promise;
      controller.abort();
      replacement = f.callPeer('connect', { url: other.base });
      const read = await Promise.race([oldRead, new Promise(resolve => {
        const timeout = setTimeout(resolve, 1200, null);
        oldRead.then(() => clearTimeout(timeout));
      })]);
      assert.equal(read?.error?.name, 'AbortError',
        'the gate reader releases while the upstream fixture remains blocked');
      assert.equal((await replacement).connection.baseUrl, other.base);
      if (method === 'list_nodes') {
        const result = await f.call('list_nodes');
        assert.deepEqual(result.nodes, ['KSampler', 'PartnerNode', 'SaveImage']);
      }
      assert.equal(upstreamReads, 1);
    } finally {
      release.resolve();
      globalThis.fetch = fetch;
      await Promise.allSettled([oldRead, replacement]);
    }
  });
}

test('one cancelled scoped catalog waiter does not cancel a coalesced survivor', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const fetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    if (String(input) === f.device.base + '/object_info') {
      calls++;
      entered.resolve();
      await release.promise;
    }
    return fetch(input, init);
  };
  const controller = new AbortController();
  const cancelled = f.call('list_nodes', {}, controller.signal).catch(error => error);
  let survivor;
  try {
    await entered.promise;
    survivor = f.call('list_nodes', { query: 'Save' });
    controller.abort();
    release.resolve();
    assert.equal((await cancelled).name, 'AbortError');
    assert.deepEqual((await survivor).nodes, ['SaveImage']);
    assert.equal(calls, 1);
  } finally {
    release.resolve();
    globalThis.fetch = fetch;
    await Promise.allSettled([cancelled, survivor]);
  }
});

for (const action of ['revoke', 'narrow']) {
  test('a scoped local asset path is not returned after directory policy changes during readback: ' + action,
    { timeout: 10000 }, async t => {
      const f = await fixture(t);
      const { workflow } = await f.call('import_workflow', { name: 'Scoped path', graph });
      const { job } = await f.call('run_workflow', { workflowId: workflow.id });
      const filename = 'old-approval.png';
      f.device.finish(job.promptId, { outputs: { 2: { images: [descriptor(filename)] } } });
      const { job: completed } = await f.call('wait_job', { jobId: job.id, timeoutMs: 4500 });
      const root = path.join(f.home, 'output');
      const file = path.join(root, 'studio', filename);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.mkdir(path.join(root, 'new-selection'));
      await fs.writeFile(file, 'local fixture');
      const outputDirectory = await fs.realpath(root);
      const policy = path.join(f.home, 'studios', f.sessionKey, 'operator.json');
      await atomic(policy, { outputDirectory });
      const args = { jobId: job.id, outputId: completed.outputs[0].id };
      assert.equal((await f.call('output_path', args)).path, await fs.realpath(file));
      const paused = Promise.withResolvers(), release = Promise.withResolvers();
      const stat = fs.stat;
      fs.stat = async (...params) => {
        const row = await stat(...params);
        if (path.basename(String(params[0])) === filename) {
          paused.resolve();
          await release.promise;
        }
        return row;
      };
      const read = f.call('output_path', args).then(result => ({ result }), error => ({ error }));
      try {
        await paused.promise;
        if (action === 'revoke') await atomic(policy, {});
        else await f.callPeer('update_settings', { outputDirectory: path.join(outputDirectory, 'new-selection') });
      } finally {
        release.resolve();
        fs.stat = stat;
      }
      const result = await read;
      assert.match(result.error?.message ?? '', /输出目录授权或选择已更改/);
      assert.equal(result.result, undefined, 'never return a stale local path');
      assert.equal(await fs.readFile(file, 'utf8'), 'local fixture');
    });
}
