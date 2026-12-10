import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { mock } from '../engine/mock.mjs';

test('scoped node names have byte-limited exact continuation and omission evidence', { timeout: 10000 }, async t => {
  // Control strings exercise JSON-serialized byte cost, not character count.
  const giant = 'a'.repeat(9000), bRows = Array.from({ length: 9 }, (_, i) => 'b' + i + '界'.repeat(2600));
  const names = [giant, ...bRows, 'normal', 'z-last'];
  const device = await mock({ objectInfo: Object.fromEntries(names.map(n => [n, {}])) });
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh19-catalog-'));
  const owner = new Broker(home), peer = new Broker(home);
  t.after(async () => {
    await Promise.allSettled([peer.close(), owner.close()]);
    await device.stop();
    await rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await owner.call('open_session', {});
  await owner.call('connect', { sessionKey, url: device.base });
  const read = async (offset, query) => peer.call('list_nodes', { sessionKey, offset, query });
  const omitted = await peer.call('list_nodes', { sessionKey, limit: 1 });
  assert.deepEqual(omitted, { nodes: [], offset: 0, total: names.length, nextOffset: 1, omittedCount: 1 });
  let offset = 0;
  const complete = [];
  let notices = 0;
  do {
    const page = await read(offset);
    assert.equal(page.offset, offset);
    assert.equal(page.total, names.length);
    assert.ok(Buffer.byteLength(JSON.stringify(page.nodes)) <= 16 * 1024 + 1);
    complete.push(...page.nodes);
    notices += page.omittedCount || 0;
    if (page.nextOffset !== undefined) assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  } while (offset !== undefined);
  assert.equal(notices, 1);
  assert.deepEqual(complete, names.slice(1));
  assert.deepEqual(await read(0, 'NORMAL'), { nodes: ['normal'], offset: 0, total: 1 });
  assert.deepEqual(await peer.call('list_nodes', { sessionKey, className: 'normal' }), { nodes: { normal: {} } });
  assert.equal(device.requests.filter(r => r === 'GET /object_info').length, 1);
});
