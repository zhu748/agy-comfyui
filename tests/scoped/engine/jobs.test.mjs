import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobEngine, loopbackBase } from '../../../src/scoped/engine/index.ts';
import { mock, graph, descriptor, preview, PNG, until, snooze } from './mock.mjs';
async function setup(t, opts = {}) {
  const m = await mock(opts);
  const root = await mkdtemp(join(tmpdir(), 'agy-engine-test-'));
  const config = {
    dataDir: root,
    projectId: 'test',
    baseUrl: m.base,
    requestTimeoutMs: 1200,
    connectTimeoutMs: 1000,
  };
  const e = await JobEngine.open(config);
  t.after(async () => {
    await e.close();
    await m.stop();
    await rm(root, { recursive: true, force: true });
  });
  return { m, e, root, config };
}
const input = (scope = 's', key = 'run-a') => ({
  scope,
  idempotencyKey: key,
  workflow: graph,
  workflowId: 'fixture',
  params: { seed: 1 },
});

test('legacy engine cannot accept a partial prompt receipt, but can recover the admitted prompt', async t => {
  const { e, m } = await setup(t, { onSubmit(s, id, _body, _req, res) {
    s.queue.delete(id);
    res.writeHead(206, { 'content-type': 'application/json', 'content-range': 'bytes 0-31/64' });
    res.end(JSON.stringify({ prompt_id: 'proxy-partial' }));
  } });
  await e.connect();
  const unknown = await e.run(input());
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.promptId, m.posts[0].id);
  m.finish(unknown.promptId, { notify: false });
  await e.reconcile('s');
  assert.equal(e.get('s', unknown.id).status, 'succeeded');
  assert.equal((await e.run(input())).id, unknown.id);
  assert.equal(m.posts.length, 1);
});
test('push-only progress, cached nodes, attributed preview, history outputs, bounded result and node—not fake run—percent', async (t) => {
  const { e, m } = await setup(t);
  const conn = await e.connect();
  assert.equal(conn.ws, 'connected');
  const j = await e.run(input());
  const p = j.promptId;
  await until(() => m.flags.length);
  assert.equal(m.flags[0].data.supports_preview_metadata, true);
  m.event(p, 'execution_start');
  m.event(p, 'execution_cached', { nodes: ['1', '2'] });
  m.event(p, 'executing', { node: '4' });
  let posAt = 0;
  const start = performance.now();
  const waited = e.wait('s', j.id, {
    timeoutMs: 3000,
    onProgress: (s) => {
      if (s.step === 2 && !posAt) posAt = performance.now();
    },
  });
  m.event(p, 'progress', { value: 2, max: 4, node: '4' });
  await until(() => posAt);
  assert.deepEqual(e.get('s', j.id).cachedNodes, ['1', '2']);
  assert.equal(e.get('s', j.id).nodePercent, 50);
  const sock = m.sockets.get(conn.clientId);
  sock.send(preview(p));
  await until(() => e.get('s', j.id).hasPreview);
  assert.deepEqual((await e.readPreview('s', j.id)).bytes, PNG);
  m.event(p, 'executing', { node: '7' });
  await until(() => e.get('s', j.id).nodeId === '7');
  assert.equal(e.get('s', j.id).nodePercent, undefined);
  const outputs = {
    7: {
      images: [descriptor()],
      videos: [descriptor('movie.mp4')],
      audio: [descriptor('mix.wav')],
    },
  };
  m.event(p, 'executed', { node: '7', output: outputs['7'] });
  const finishAt = performance.now();
  m.finish(p, { outputs });
  const result = await waited;
  const finishMs = performance.now() - finishAt;
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(
    result.outputs.map((o) => o.kind),
    ['image', 'video', 'audio'],
  );
  assert.ok(result.finishedAt >= result.startedAt);
  assert.deepEqual((await e.readOutput('s', j.id, result.outputs[0].id)).bytes, PNG);
  const range = await e.readOutputRange('s', j.id, result.outputs[0].id, { start: 1, end: 3 });
  assert.deepEqual(range.bytes, PNG.subarray(1, 4));
  assert.equal(range.total, PNG.length);
  assert.equal(m.posts.length, 1);
  assert.ok(posAt - start < 1000);
  assert.ok(finishMs < 2000);
  const initialCount = m.requests.length;
  await snooze(180);
  assert.equal(m.requests.length, initialCount, 'no periodic HTTP while WS connected');
  t.diagnostic(
    `synthetic loopback: sampler event→engine ${(posAt - start).toFixed(2)} ms; success→await result ${finishMs.toFixed(2)} ms`,
  );
});
test('idempotency (concurrent + persisted); errors and safe explicit retry; cancel specific own pending job', async (t) => {
  const { e, m, config } = await setup(t);
  const [a, b] = await Promise.all([e.run(input()), e.run(input())]);
  assert.equal(a.id, b.id);
  assert.equal(m.posts.length, 1);
  await assert.rejects(e.run({ ...input(), params: { seed: 2 } }), /different|conflict/);
  m.event(a.promptId, 'execution_error', {
    exception_type: 'ValueError',
    exception_message: 'missing model',
  });
  assert.equal((await e.wait('s', a.id)).status, 'failed');
  const r = await e.retry('s', a.id, 'retry-a');
  assert.notEqual(r.id, a.id);
  assert.equal(m.posts.length, 2);
  const c = await e.cancel('s', r.id);
  assert.equal(c.status, 'cancelled');
  assert.equal(m.cancelRoutes[0].id, r.promptId);
  assert.equal(m.requests.includes('POST /interrupt'), false);
  await e.close();
  const restored = await JobEngine.open(config);
  try {
    const old = await restored.run(input());
    assert.equal(old.id, a.id);
    assert.equal(old.status, 'failed');
    assert.equal(m.posts.length, 2);
  } finally {
    await restored.close();
  }
});
test('unknown submission never re-POSTs; old server-generated ID recovered from local queue marker', async (t) => {
  const { e, m } = await setup(t, {
    legacyIds: true,
    onSubmit: (_m, _pid, _d, req) => req.socket.destroy(),
  });
  const a = await e.run(input());
  assert.equal(a.status, 'unknown');
  await until(() => e.get('s', a.id).promptId === m.posts[0].id);
  const b = await e.run(input());
  assert.equal(b.id, a.id);
  assert.equal(m.posts.length, 1);
  assert.equal(e.get('s', a.id).status, 'queued');
});
test('early scoped events from old server assigning a different prompt ID are replayed after acknowledgment', async (t) => {
  const { m, e } = await setup(t, {
    legacyIds: true,
    onSubmit: async (st, id) => {
      st.event(id, 'execution_start');
      st.event(id, 'progress', { value: 3, max: 7, node: '4' });
      await snooze(30);
    },
  });
  const j = await e.run(input());
  assert.equal(j.promptId, m.posts[0].id);
  assert.equal(j.step, 3);
  assert.equal(j.status, 'running');
});
test('100% of a sampler is not completion; executing(null) with error history is not success', async (t) => {
  const { m, e } = await setup(t);
  const j = await e.run(input());
  m.event(j.promptId, 'progress', { node: '4', value: 4, max: 4 });
  await until(() => e.get('s', j.id).step === 4);
  assert.equal(e.get('s', j.id).status, 'running');
  m.finish(j.promptId, { notify: false, status: 'error' });
  m.event(j.promptId, 'executing', { node: null });
  assert.equal((await e.wait('s', j.id)).status, 'failed');
});
test('WS drop mid task recovers via /history, and restored client ID resumes queued job after restart', async (t) => {
  const { m, e, config } = await setup(t);
  const j = await e.run(input());
  const old = e.connection().clientId;
  m.sockets.get(old).terminate();
  await until(() => e.connection().connected === false);
  m.finish(j.promptId, { notify: false });
  const final = await e.wait('s', j.id, { timeoutMs: 3500 });
  assert.equal(final.status, 'succeeded');
  assert.ok(m.wsCount >= 2);
  const j2 = await e.run(input('s', 'second'));
  await e.close();
  m.finish(j2.promptId, { notify: false });
  const restart = await JobEngine.open(config);
  try {
    assert.equal(restart.connection().clientId, old);
    const second = await restart.wait('s', j2.id, { timeoutMs: 3500 });
    assert.equal(second.status, 'succeeded');
    assert.equal(second.outputs.length, 1);
    assert.equal(m.posts.length, 2);
  } finally {
    // setup() owns the first cleanup hook, including removing the common
    // directory. Flush this restored engine BEFORE that hook can remove it.
    await restart.close();
  }
});
test('isolation: two prompt IDs interleave independently, no foreign/legacy preview or cross-scope reads', async (t) => {
  const { m, e } = await setup(t);
  const a = await e.run(input('A', 'same'));
  const b = await e.run(input('B', 'same'));
  assert.notEqual(a.id, b.id);
  m.event(a.promptId, 'progress', { node: '4', value: 1, max: 4 });
  m.event(b.promptId, 'progress', { node: '4', value: 3, max: 6 });
  const sock = m.sockets.get(e.connection().clientId);
  sock.send(preview('foreign'));
  const h = Buffer.alloc(8);
  h.writeUInt32BE(1);
  h.writeUInt32BE(2, 4);
  sock.send(Buffer.concat([h, PNG]));
  sock.send(preview(a.promptId));
  await until(() => e.get('A', a.id).hasPreview);
  assert.equal(e.get('B', b.id).hasPreview, false);
  assert.equal(e.get('A', a.id).step, 1);
  assert.equal(e.get('B', b.id).step, 3);
  assert.throws(() => e.get('B', a.id), /not found/);
  await assert.rejects(e.readPreview('B', a.id), /not found/);
  await assert.rejects(e.cancel('B', a.id), /not found/);
  assert.equal(e.list('A').length, 1);
});
test('legacy cancellation deletes exact pending ID only; refuses global /interrupt for running task', async (t) => {
  const { m, e } = await setup(t, { noTargetCancel: true });
  const a = await e.run(input());
  const b = await e.run(input('s', 'other'));
  m.event(b.promptId, 'execution_start');
  await until(() => e.get('s', b.id).status === 'running');
  assert.equal((await e.cancel('s', a.id)).status, 'cancelled');
  await assert.rejects(e.cancel('s', b.id), /global interrupt/);
  assert.equal(m.requests.includes('POST /interrupt'), false);
  assert.deepEqual(m.cancelRoutes[0].body, { delete: [a.promptId] });
});
test('bounds, redirects, local discovery, model catalog and scoped non-overwriting media uploads', async (t) => {
  const { e, m } = await setup(t, { redirect: 'http://127.0.0.1:1/ignored' });
  for (const u of [
    'https://example.test',
    'http://192.0.2.1:8188',
    'http://127.0.0.1@other.example',
    'http://127.0.0.1:8188/a',
    'http://0x7f000001:80',
  ])
    assert.throws(() => loopbackBase(u));
  assert.equal((await e.detect([m.port])).connected, true);
  const sys = await e.systemInfo();
  assert.ok(!('argv' in sys.system));
  assert.deepEqual(await e.listModels('checkpoints'), ['fixture.safetensors']);
  await assert.rejects(e.listNodes('../bad'));
  await assert.rejects(e.uploadMedia({ filename: '../file.png', bytes: PNG }));
  await assert.rejects(e.uploadMedia({ filename: 'bad.png', bytes: Buffer.from('no') }));
  await assert.rejects(e.uploadMedia({ filename: 'tone.wav', bytes: PNG }), /header/);
  await assert.rejects(
    e.uploadMedia({ filename: 'clip.mp4', bytes: Buffer.from('not a video container') }),
    /header/,
  );
  const u = await e.uploadMedia({ filename: 'image.png', bytes: PNG });
  assert.ok(u.relativePath.startsWith('agy-comfyui/'));
  assert.ok(m.uploads[0].includes('false'));
  await assert.rejects(
    e.run({ ...input(), workflow: { 1: { class_type: 'PartnerNode', inputs: {} } } }),
    /Cloud\/API/,
  );
  const j = await e.run(input());
  m.finish(j.promptId, {
    outputs: {
      7: {
        images: [
          descriptor(),
          descriptor('../other.png'),
          { ...descriptor(), subfolder: '../outside' },
          { ...descriptor(), subfolder: 'one\\two' },
          { ...descriptor(), subfolder: 'one\\..\\secret' },
        ],
      },
    },
  });
  const result = await e.wait('s', j.id);
  assert.equal(result.outputs.length, 2);
  assert.equal(result.outputs[1].subfolder, 'one/two');
  await assert.rejects(e.readOutput('s', j.id, result.outputs[0].id));
  await assert.rejects(e.readOutput('s', j.id, 'not-in-history'));
});
test('wait timeout and abort never cancel a GPU job; queued/running are distinct from failures', async (t) => {
  const { e, m } = await setup(t);
  const j = await e.run(input());
  assert.equal((await e.wait('s', j.id, { timeoutMs: 15 })).status, 'queued');
  const c = new AbortController();
  const w = e.wait('s', j.id, { signal: c.signal });
  c.abort();
  await assert.rejects(w, /not cancelled/);
  assert.equal(m.cancelRoutes.length, 0);
  m.event(j.promptId, 'execution_interrupted', { node_id: '4' });
  assert.equal((await e.wait('s', j.id)).status, 'cancelled');
});
test('late history can enrich a succeeded job without another generation or a duplicate terminal transition', async (t) => {
  const { e, m } = await setup(t);
  const j = await e.run(input());
  const pid = j.promptId;
  let completions = 0;
  e.on('job', (snapshot) => {
    if (snapshot.id === j.id && snapshot.status === 'succeeded' && !snapshot.outputs.length) completions++;
  });
  m.event(pid, 'execution_success');
  m.event(pid, 'execution_success');
  m.event(pid, 'executing', { node: null });
  const t0 = performance.now(),
    res = await e.wait('s', j.id, { timeoutMs: 2300 });
  assert.equal(res.status, 'succeeded');
  assert.ok(performance.now() - t0 < 2000);
  assert.equal(completions, 1);
  assert.equal(res.outputs.length, 0);
  m.finish(pid, { notify: false });
  const withMedia = await e.refreshOutputs('s', j.id);
  assert.equal(withMedia.outputs.length, 1);
  assert.equal(withMedia.error, undefined);
  assert.equal(m.posts.length, 1);
  await assert.rejects(e.retry('s', j.id, 'prevent'), /explicit new run/);
});
test('when WS stays unavailable, only offline recovery checks HTTP; slow/unavailable history cannot delay an explicit success forever', async (t) => {
  const opts = {};
  const { m, e } = await setup(t, opts);
  const j = await e.run(input());
  opts.blockWs = true;
  m.sockets.get(e.connection().clientId).terminate();
  await until(() => !e.connection().connected);
  m.finish(j.promptId, { notify: false });
  assert.equal((await e.wait('s', j.id, { timeoutMs: 4500 })).status, 'succeeded');
  assert.equal(e.connection().connected, false);
  assert.equal(m.posts.length, 1);
  opts.blockWs = false;
  await e.connect();
  const b = await e.run(input('s', 'slow'));
  opts.holdHistoryMs = 2800;
  m.event(b.promptId, 'execution_success');
  const now = performance.now();
  assert.equal((await e.wait('s', b.id, { timeoutMs: 2300 })).status, 'succeeded');
  assert.ok(performance.now() - now < 2000);
});
test('explicit HTTP rejection is a single confirmed failure, and a legacy server cannot cause unconfirmed retries', async (t) => {
  const { m, e } = await setup(t, { badPrompt: true });
  const seen = [];
  e.on('job', (j) => seen.push(j.status));
  const bad = await e.run(input());
  assert.equal(bad.status, 'failed');
  assert.match(bad.error, /400.*nodes: 4/);
  assert.equal(seen.filter((x) => x === 'failed').length, 1);
  assert.equal(m.posts.length, 0);
  const next = await e.retry('s', bad.id, 'explicit');
  assert.equal(next.status, 'failed');
  assert.notEqual(next.id, bad.id);
});
test('subgraph node IDs keep accurate active node and 20 synthetic pushed samples arrive within the performance goals', async (t) => {
  const { m, e } = await setup(t);
  const sample = [],
    complete = [];
  const g = {
    '1:4': graph['4'],
    7: { ...graph['7'], inputs: { ...graph['7'].inputs, images: ['1:4', 0] } },
  };
  for (let i = 0; i < 20; i++) {
    const j = await e.run({ ...input('s', 'bench-' + i), workflow: g });
    let note;
    const got = new Promise((r) => {
      note = (s) => {
        if (s.id === j.id && s.nodeId === '1:4' && s.step === 3) {
          e.off('job', note);
          r(performance.now());
        }
      };
      e.on('job', note);
    });
    const now = performance.now();
    m.event(j.promptId, 'progress', { node: '1:4', value: 3, max: 4 });
    sample.push((await got) - now);
    assert.equal(e.get('s', j.id).nodeType, 'KSampler');
    const w = e.wait('s', j.id, { timeoutMs: 2000 }),
      start = performance.now();
    m.finish(j.promptId);
    assert.equal((await w).status, 'succeeded');
    complete.push(performance.now() - start);
  }
  const metrics = (a) => {
    a.sort((x, y) => x - y);
    return 'p50=' + a[9].toFixed(2) + ' p95=' + a[18].toFixed(2) + ' max=' + a.at(-1).toFixed(2) + ' ms';
  };
  t.diagnostic(
    '20 loopback samples, sampler frame→engine ' +
      metrics(sample) +
      '; success frame→await result ' +
      metrics(complete),
  );
  assert.ok(Math.max(...sample) < 1000);
  assert.ok(Math.max(...complete) < 2000);
});

test('isolated studio detects a random Desktop port via upstream PID lock; no graph is submitted', async t => {
  const {m,e,root} = await setup(t);
  const locks=join(root,'port-locks');
  await mkdir(locks);await writeFile(join(locks,'port-'+m.port+'.json'),JSON.stringify({pid:process.pid,timestamp:Date.now()}));
  const old=process.env.COMFY_PORT_LOCK_DIR;process.env.COMFY_PORT_LOCK_DIR=locks;
  try { const c=await e.detect();assert.equal(c.connected,true);assert.equal(c.baseUrl,m.base);assert.equal(m.posts.length,0); }
  finally {if(old===undefined) delete process.env.COMFY_PORT_LOCK_DIR;else process.env.COMFY_PORT_LOCK_DIR=old;}
});
