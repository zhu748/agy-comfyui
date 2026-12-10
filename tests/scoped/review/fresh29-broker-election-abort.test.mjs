import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import locks from 'proper-lockfile';
import { Broker } from '../../../src/scoped/service/broker.ts';

test('a caller can abandon a stalled election without cancelling another caller or creating a Studio', { timeout: 6500 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-election-abort-'));
  const broker = new Broker(home);
  let unlock = await locks.lock(home, { lockfilePath: path.join(home, 'writer.lock') });
  t.after(async () => {
    await unlock?.();
    await broker.close();
    await rm(home, { recursive: true, force: true });
  });
  const request = new AbortController(), timer = new AbortController();
  const abandon = broker.call('open_session', {}, request.signal).then(() => 'opened', e => e.name);
  // A second request uses the same pending election, but does not create a Studio.
  const other = broker.call('ping', {}).then(v => ({ value: v }), error => ({ error }));
  await delay(80);
  request.abort();
  try {
    assert.equal(await Promise.race([
      abandon,
      delay(600, 'caller still waiting on election', { signal: timer.signal }),
    ]), 'AbortError');
  } finally {
    timer.abort();
    await unlock();
    unlock = undefined;
    assert.equal((await other).value?.ok, true);
  }
  assert.deepEqual((await readdir(home)).filter(name => name === 'studios'), [],
    'no Studio was created by the abandoned request');
});

test('closing a broker aborts an in-flight owner health probe without replacing its descriptor', { timeout: 6500 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-election-close-'));
  const entered = Promise.withResolvers();
  const srv = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"ok":');
    entered.resolve();
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const descriptor = { port: srv.address().port, token: '1'.repeat(64), version: 1 };
  await writeFile(path.join(home, 'broker-v1.json'), JSON.stringify(descriptor));
  const broker = new Broker(home);
  const timer = new AbortController();
  t.after(async () => {
    timer.abort();
    await broker.close();
    const closed = new Promise(resolve => srv.close(resolve));
    srv.closeAllConnections();
    await closed;
    await rm(home, { recursive: true, force: true });
  });
  const call = broker.call('ping', {}).catch(e => e);
  await entered.promise;
  assert.equal(await Promise.race([
    broker.close().then(() => 'closed'),
    delay(650, 'still waiting on probe', { signal: timer.signal }),
  ]), 'closed');
  assert.ok(await call instanceof Error);
  assert.deepEqual(await readdir(home), ['broker-v1.json']);
});
