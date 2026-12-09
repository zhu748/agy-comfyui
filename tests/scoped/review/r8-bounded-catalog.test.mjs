import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Broker } from '../../../src/scoped/service/broker.ts';
import { JobEngine } from '../../../src/scoped/engine/index.ts';
import { Store } from '../../../src/scoped/engine/store.ts';
import { newestFirst } from '../../../src/mcp/catalog-page.ts';
import { projectAssets } from '../../../src/merged/projection.ts';
import { graph as runnable, mock } from '../engine/mock.mjs';

const graph = JSON.parse(await readFile(new URL('../../../examples/01-local-smoke.api.json', import.meta.url)));
const stamp = Date.UTC(2026, 4, 10);
const uuid = i => `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`;
const outId = i => i.toString(16).padStart(24, '0');

async function workspace(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r8-bounded-catalog-'));
  const seed = new Broker(home), owner = new Broker(home), client = new Broker(home);
  t.after(async () => {
    await Promise.allSettled([client.close(), owner.close(), seed.close()]);
    await rm(home, { recursive: true, force: true });
  });
  const { sessionKey } = await seed.call('open_session', {});
  await seed.close();
  const studio = path.join(home, 'studios', sessionKey);
  const call = (method, args = {}) => client.call(method, { sessionKey, ...args });
  return { studio, owner, call, sessionKey };
}

test('scoped catalog pages preserve exact totals and tie ordering without projecting off-page rows', { timeout: 12000 }, async t => {
  const { studio, sessionKey, owner, call } = await workspace(t);
  const store = await Store.open(path.join(studio, 'engine'), sessionKey);
  const history = Array.from({ length: 110 }, (_, i) => {
    const id = uuid(i + 1);
    const createdAt = stamp + (i % 9);
    const finishedAt = stamp + 100 + (i % 5);
    const outputs = Array.from({ length: 32 }, (_, n) => ({
      id: outId(31 - n),
      filename: `fixture-${i}-${n}.${n % 3 === 0 ? 'wav' : 'png'}`,
      subfolder: 'studio',
      type: 'output',
      nodeId: '2',
      kind: n % 3 === 0 ? 'audio' : 'image',
      mime: n % 3 === 0 ? 'audio/wav' : 'image/png',
    }));
    const job = {
      id, scope: sessionKey, promptId: id, label: 'Fixture ' + i, status: i % 7 === 0 ? 'failed' : 'succeeded',
      createdAt, finishedAt, updatedAt: finishedAt, cachedNodes: ['1'], hasPreview: false, outputs,
      params: { '1.width': 192, tag: i % 2 ? 'parity-filter' : 'even fixture' },
    };
    return { job, graph, server: 'http://127.0.0.1:8188', effectiveParams: { '1.height': 96 } };
  });
  for (const saved of history) await store.initial(saved);
  await owner.call('ping', {});
  const parse = Store.prototype.readGraph;
  let graphsRead = 0, initial;
  Store.prototype.readGraph = async function (id) {
    graphsRead++;
    return parse.call(this, id);
  };
  try {
    initial = await call('snapshot');
  } finally {
    Store.prototype.readGraph = parse;
  }
  assert.equal(graphsRead, 0, 'initial catalog/Snapshot should not parse archived generation graphs');
  assert.equal(initial.jobTotal, history.length);
  assert.equal(initial.jobs.length, 100);
  assert.equal(initial.assets.length, 80);

  const target = history[106].job;
  const hidden = `m_${target.id}_${target.outputs[0].id}`;
  await call('forget_asset', { jobId: target.id, outputId: target.outputs[0].id, confirm: true });
  const indexed = history.flatMap(({ job, effectiveParams }) => projectAssets({ ...job, params: { ...effectiveParams, ...job.params } }))
    .filter(o => o.id !== hidden).sort(newestFirst);
  assert.equal(indexed.length, history.length * target.outputs.length - 1);

  // An open coordinator must only format rows relevant to the requested page.
  const rt = owner.rt, session = await rt.open(sessionKey);
  session.engine.list = () => { throw Error('full archived job cloning is not needed'); };
  let summaryCount = 0, parameterCount = 0;
  const summary = rt.summary.bind(rt), params = rt.params.bind(rt);
  rt.summary = (...args) => { summaryCount++; return summary(...args); };
  rt.params = (...args) => { parameterCount++; return params(...args); };
  const deep = await call('internal_catalog_page', { collection: 'assets', offset: 1019, limit: 12 });
  assert.equal(deep.total, indexed.length);
  assert.deepEqual(deep.rows.map(o => o.id), indexed.slice(1019, 1031).map(o => o.id));
  assert.ok(parameterCount <= 2, `only the matching groups need params, read ${parameterCount}`);
  const filtered = indexed.filter(o => o.kind === 'image' && o.paramsSummary.tag === 'parity-filter');
  const query = await call('internal_catalog_page', {
    collection: 'assets', kind: 'image', search: 'PARITY-FILTER', offset: filtered.length - 4, limit: 20,
  });
  assert.equal(query.total, filtered.length);
  assert.deepEqual(query.rows.map(o => o.id), filtered.slice(-4).map(o => o.id));
  const scoped = await call('internal_catalog_page', { collection: 'assets', jobId: target.id, offset: 0, limit: 40 });
  assert.equal(scoped.total, 31);
  assert.ok(scoped.rows.every(row => row.jobId === target.id && row.id !== hidden));

  const completed = history.filter(row => row.job.status === 'succeeded');
  const jobs = await call('internal_catalog_page', { collection: 'jobs', offset: 13, limit: 6, status: 'completed' });
  assert.equal(jobs.total, completed.length);
  assert.equal(jobs.rows.length, 6);
  assert.equal(summaryCount, 6);
  const direct = await call('list_jobs', { offset: 108, limit: 10 });
  assert.equal(direct.total, history.length);
  assert.equal(direct.jobs.length, 2);
  assert.equal(direct.nextOffset, undefined);
  const detail = await call('get_job', { jobId: target.id });
  assert.equal(detail.job.outputs.length, 31, 'explicit job read is still complete');
  assert.equal(detail.job.params['1.height'], 96);

  const stable = await call('snapshot', { internalRevisionOnly: true });
  assert.deepEqual(Object.keys(stable).sort(), ['revision', 'serverInstanceId']);
  const originalSnapshot = rt.snapshot;
  rt.snapshot = () => { throw Error('revision-only broker path should not build a snapshot'); };
  const wait = call('watch_job', { internalRevisionOnly: true, ...stable, after: stable.revision, timeoutMs: 800 });
  await call('update_settings', { waitTimeoutMs: 4321 });
  const next = await wait;
  assert.deepEqual(Object.keys(next).sort(), ['changed', 'revision', 'serverInstanceId']);
  assert.equal(next.changed, true);
  assert.ok(next.revision > stable.revision);
  rt.snapshot = originalSnapshot;
  assert.equal((await call('snapshot')).settings.waitTimeoutMs, 4321);
});

test('archived input stays off the read path and can still be loaded for explicit engine retry', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agy-r8-archived-retry-'));
  const device = await mock();
  const projectId = 'retry-fixture', id = uuid(321), scope = 'immutable-fixture';
  const store = await Store.open(dir, projectId);
  await store.initial({
    job: {
      id, scope, promptId: id, label: 'archived before restart', status: 'failed',
      createdAt: stamp, finishedAt: stamp + 10, updatedAt: stamp + 10,
      cachedNodes: [], outputs: [], hasPreview: false,
    },
    graph: runnable, key: 'initial', signature: 'fixture-old-idempotency-hash', server: device.base,
  });
  const engine = await JobEngine.open({ dataDir: dir, projectId, baseUrl: device.base });
  t.after(async () => {
    await engine.close();
    await device.stop();
    await rm(dir, { recursive: true, force: true });
  });
  assert.equal(engine.jobs.get(id).graph, undefined);
  assert.equal(engine.get(scope, id).status, 'failed');
  assert.equal(engine.findByKey(scope, 'initial').id, id);
  const retried = await engine.retry(scope, id, 'explicit-retry');
  assert.notEqual(retried.id, id);
  assert.equal(device.posts.length, 1);
  assert.deepEqual(device.posts[0].prompt, runnable);
  device.finish(retried.promptId);
  assert.equal((await engine.wait(scope, retried.id, { timeoutMs: 2500 })).status, 'succeeded');
  assert.equal(engine.jobs.get(retried.id).graph, undefined, 'settled jobs release the in-memory copy too');
});

test('legacy get_workflow does not read discarded skill bodies but still verifies the graph snapshot', async t => {
  const { studio, sessionKey, owner, call } = await workspace(t);
  await owner.call('ping', {});
  const { workflow } = await call('import_workflow', { name: 'R8 immutable metadata', graph });
  const dir = path.join(studio, 'workflows', 'workflows', workflow.id);
  await rename(path.join(dir, 'SKILL.md'), path.join(dir, 'SKILL.fixture-backup'));
  const listed = await call('list_workflows', { query: 'R8 immutable', offset: 0, limit: 1 });
  assert.equal(listed.total, 1);
  assert.equal(listed.workflows[0].id, workflow.id);
  const { workflow: metadata } = await call('get_workflow', { id: workflow.id });
  assert.equal(metadata.parameters.find(p => p.key === '1.width').value, 128);
  assert.equal(metadata.graph, undefined);
  assert.equal(metadata.skill, undefined);
  assert.deepEqual((await call('get_workflow', { id: workflow.id, includeGraph: true })).workflow.graph, graph);
  await assert.rejects(call('workflow_skill', { id: workflow.id }), /SKILL\.md/i);
  await writeFile(path.join(dir, 'workflow.json'), JSON.stringify({ ...graph, 3: graph['1'] }));
  await assert.rejects(call('get_workflow', { id: workflow.id }), /快照/);
  assert.equal((await call('snapshot', { internalRevisionOnly: true })).revision > 0, true);
  assert.match(sessionKey, /^[a-f0-9]{32}$/);
});
