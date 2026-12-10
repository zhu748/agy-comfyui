import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { VERSION } from '../../../src/scoped/service/common.ts';

test('new scoped broker never falls back to an unguarded run or retry on an older owner at the same wire version', { timeout: 10000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-same-version-trust-'));
  const key = 'a'.repeat(32), token = 'b'.repeat(64);
  const oldWrites = [], requests = [];
  const srv = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const { method } = JSON.parse(Buffer.concat(parts));
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    requests.push(method);
    res.setHeader('content-type', 'application/json');
    if (method === 'ping') return res.end(JSON.stringify({ ok: true, result: { ok: true, wire: '2', version: VERSION } }));
    if (['run_workflow', 'retry_job', 'internal_retry_exact_parent'].includes(method)) {
      oldWrites.push(method);
      return res.end(JSON.stringify({ ok: true, result: { job: { status: 'queued' } } }));
    }
    if (method === 'snapshot') return res.end(JSON.stringify({ ok: true, result: { sessionKey: key } }));
    res.end(JSON.stringify({ ok: false, error: '未知工具。' }));
  });
  const peer = new Broker(home);
  t.after(async () => {
    await peer.close();
    srv.closeAllConnections();
    await new Promise(resolve => srv.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  await writeFile(path.join(home, 'broker-v1.json'), JSON.stringify({ token, version: 1, pid: process.pid, port: srv.address().port }));
  assert.equal((await peer.call('snapshot', { sessionKey: key })).sessionKey, key, 'same-version reads still work');
  await assert.rejects(peer.call('run_workflow', { sessionKey: key, workflowId: 'fixture' }), /没有提交任务/);
  await assert.rejects(peer.call('retry_job', { sessionKey: key, jobId: 'fixture' }), /没有提交任务/);
  assert.deepEqual(oldWrites, []);
  assert.deepEqual(requests.filter(m => m !== 'ping'), ['snapshot', 'internal_run_guarded_dispatch', 'internal_retry_guarded_dispatch']);
});
