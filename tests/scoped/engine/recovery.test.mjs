import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobEngine } from '../../../src/scoped/engine/index.ts';
import { graph, mock, descriptor, snooze, until, preview, PNG } from './mock.mjs';
import { Store } from '../../../src/scoped/engine/store.ts';

const latch = () => {
  let release;
  const promise = new Promise((r) => {
    release = r;
  });
  return { release, promise };
};
const job = (key = 'r01', opts = {}) => ({
  scope: 'A',
  workflow: graph,
  workflowId: 'fixture',
  idempotencyKey: key,
  ...opts,
});
async function setup(t, options = {}) {
  const m = await mock(options);
  const dir = await mkdtemp(join(tmpdir(), 'agy-recovery-test-'));
  const config = {
    dataDir: dir,
    projectId: 'recovery',
    baseUrl: m.base,
    requestTimeoutMs: 900,
    connectTimeoutMs: 500,
  };
  const e = await JobEngine.open(config);
  t.after(async () => {
    await e.close();
    await m.stop();
    await rm(dir, { recursive: true, force: true });
  });
  return { e, m, config };
}

test('concurrent retries wait for the same durable reservation; failed initial write never returns a phantom job', async (t) => {
  const { e, m } = await setup(t);
  const started = latch(),
    proceed = latch();
  // Inject a normal storage failure at the write-before-dispatch boundary, never post the prompt.
  e.store.initial = async () => {
    started.release();
    await proceed.promise;
    throw Error('simulated full disk');
  };
  const first = e.run(job());
  await started.promise;
  const duplicate = e.run(job());
  const settled = Promise.allSettled([first, duplicate]);
  proceed.release();
  const result = await settled;
  assert.deepEqual(
    result.map((x) => x.status),
    ['rejected', 'rejected'],
  );
  assert.equal(m.posts.length, 0);
  assert.deepEqual(e.list('A'), []);
});
test('legacy ID: bursts of sampler events before HTTP acknowledgement cannot evict completion', async (t) => {
  const { m, e } = await setup(t, {
    legacyIds: true,
    onSubmit: async (st, pid) => {
      st.event(pid, 'execution_start');
      for (let n = 1; n <= 36; n++) st.event(pid, 'progress', { node: '4', value: n, max: 36 });
      st.finish(pid);
      await snooze(30);
    },
  });
  const first = await e.run(job());
  const final = await e.wait('A', first.id, { timeoutMs: 400 });
  assert.equal(final.status, 'succeeded');
  assert.equal(final.outputs.length, 1);
  assert.equal(m.posts.length, 1);
});
test('a queue recovery snapshot cannot undo a newer WebSocket progress update', async (t) => {
  const opts = {};
  const { m, e } = await setup(t, opts);
  const j = await e.run(job());
  const captured = latch(),
    proceed = latch();
  opts.onQueueSnapshot = async () => {
    captured.release();
    await proceed.promise;
  };
  const recover = e.reconcile();
  await captured.promise;
  m.event(j.promptId, 'execution_start');
  m.event(j.promptId, 'progress', { node: '4', value: 2, max: 4 });
  await until(() => e.get('A', j.id).step === 2);
  proceed.release();
  await recover;
  assert.equal(e.get('A', j.id).status, 'running');
  assert.equal(e.get('A', j.id).step, 2);
});
test('history from another recorded job marker cannot claim media, even for the same Comfy client and reused prompt ID', async (t) => {
  const { m, e } = await setup(t);
  const j = await e.run(job());
  m.queue.delete(j.promptId);
  m.history.set(j.promptId, {
    prompt: [
      1,
      j.promptId,
      graph,
      { client_id: e.connection().clientId, agy_comfyui_job_id: 'different-job' },
      [],
    ],
    status: { status_str: 'success', completed: true },
    outputs: { 7: { images: [descriptor('unrelated.png')] } },
  });
  await e.reconcile();
  const recovered = e.get('A', j.id);
  assert.equal(recovered.status, 'unknown');
  assert.deepEqual(recovered.outputs, []);
});
test('notification tag is reserved before dispatch, never sent upstream; replays and restart preserve the original grant only', async (t) => {
  const opts = {};
  const { m, e, config } = await setup(t, opts);
  const key = 'existing-session:binding-246';
  opts.onSubmit = async () => {
    assert.deepEqual(
      e.notificationPlans('A').map((p) => p.tag),
      [key],
    );
    const disk = await Store.open(config.dataDir, config.projectId);
    assert.deepEqual(
      (await disk.load()).map((s) => s.notificationTag),
      [key],
    );
  };
  const a = await e.run(job('notify', { notificationTag: key }));
  assert.equal(a.status, 'queued', 'the mock observed the on-disk intent before acknowledging POST');
  assert.equal(a.notificationTag, undefined);
  assert.deepEqual(e.notificationPlans('B'), []);
  assert.equal(JSON.stringify(m.posts[0]).includes(key), false);
  const replay = await e.run(job('notify', { notificationTag: 'new-session:another' }));
  assert.equal(replay.id, a.id);
  assert.deepEqual(e.notificationPlans('A'), [{ jobId: a.id, tag: key }]);
  await e.close();
  const restored = await JobEngine.open(config);
  t.after(() => restored.close());
  assert.deepEqual(restored.notificationPlans('A'), [{ jobId: a.id, tag: key }]);
  opts.onSubmit = undefined;
  await restored.connect();
  m.event(a.promptId, 'execution_error', { exception_message: 'missing input' });
  await until(() => restored.get('A', a.id).status === 'failed');
  const unarmed = await restored.retry('A', a.id, 'retry-without');
  assert.ok(!restored.notificationPlans('A').some((p) => p.jobId === unarmed.id));
  const newTag = 'existing-session:second';
  const armed = await restored.retry('A', a.id, 'retry-with', newTag);
  assert.ok(restored.notificationPlans('A').some((p) => p.jobId === armed.id && p.tag === newTag));
  assert.equal(JSON.stringify(m.posts).includes(newTag), false);
  await assert.rejects(restored.run(job('invalid', { notificationTag: 'not valid\n' })), /tag/i);
});

test('legacy acknowledgement was lost after completion: targeted history of observed WS ID proves client AND reservation marker, no repost or global history scan', async (t) => {
  const { m, e, config } = await setup(t, {
    legacyIds: true,
    onSubmit: async (st, pid, _body, req) => {
      st.event(pid, 'execution_start');
      st.finish(pid);
      await snooze(25);
      req.socket.destroy();
    },
  });
  const first = await e.run(job());
  await until(() => e.get('A', first.id).status === 'succeeded', 1400);
  const resolved = e.get('A', first.id);
  assert.equal(resolved.promptId, m.posts[0].id);
  assert.equal(resolved.outputs.length, 1);
  assert.equal(m.posts.length, 1);
  assert.ok(!m.requests.includes('GET /history'));
  await e.close();
  const re = await JobEngine.open(config);
  try {
    const again = await re.run(job());
    assert.equal(again.status, 'succeeded');
    assert.equal(m.posts.length, 1);
  } finally {
    await re.close();
  }
});
test('late committed history can add missing media even when executed already reported one asset', async (t) => {
  const { m, e } = await setup(t);
  const j = await e.run(job());
  const p = j.promptId;
  m.event(p, 'executed', { node: '7', output: { images: [descriptor('partial.png')] } });
  m.event(p, 'execution_success');
  const initial = await e.wait('A', j.id, { timeoutMs: 2300 });
  assert.equal(initial.status, 'succeeded');
  assert.equal(initial.outputs.length, 1);
  m.finish(p, {
    notify: false,
    outputs: { 7: { images: [descriptor('partial.png')], videos: [descriptor('late.mp4')] } },
  });
  const final = await e.refreshOutputs('A', j.id);
  assert.deepEqual(
    final.outputs.map((o) => o.filename),
    ['partial.png', 'late.mp4'],
  );
  const count = m.requests.filter((x) => x === 'GET /history/' + p).length;
  await e.refreshOutputs('A', j.id);
  assert.equal(m.requests.filter((x) => x === 'GET /history/' + p).length, count);
  assert.equal(m.posts.length, 1);
});
test('cancel verifies the live queue owner before sending a mutating operation to a reused job ID', async (t) => {
  const { m, e } = await setup(t);
  const j = await e.run(job());
  const row = m.queue.get(j.promptId);
  row.d.extra_data = { agy_comfyui_job_id: 'another-local-job' };
  await assert.rejects(e.cancel('A', j.id), /owner|identity|belong|ownership|工作室/i);
  assert.equal(m.cancelRoutes.length, 0);
  assert.ok(m.queue.has(j.promptId));
});

test('Windows console aliases and superscript COM/LPT parts are rejected for uploads and output metadata', async (t) => {
  const { m, e } = await setup(t);
  const invalid = ['CONIN$.png', 'CONOUT$.png', 'COM¹.png', 'cOm².png', 'LPT³.png'];
  for (const filename of invalid) await assert.rejects(e.uploadMedia({ filename, bytes: PNG }));
  assert.equal(m.uploads.length, 0);
  const j = await e.run(job());
  const candidates = [
    ...invalid.map((n) => descriptor(n)),
    ...invalid.map((n) => ({ ...descriptor(), subfolder: 'folder/' + n })),
    descriptor('preview.png'),
  ];
  m.finish(j.promptId, { outputs: { 7: { images: candidates } } });
  assert.deepEqual(
    (await e.wait('A', j.id)).outputs.map((o) => o.filename),
    ['preview.png'],
  );
});

test('lost-reply lookup by idempotency key is read-only, scoped, cloned, durable and invisible before reservation commit', async (t) => {
  const { m, e, config } = await setup(t);
  const reserving = latch(),
    proceed = latch();
  const initial = e.store.initial.bind(e.store);
  e.store.initial = async (record) => {
    reserving.release();
    await proceed.promise;
    return initial(record);
  };
  const running = e.run(job('lost-reply'));
  await reserving.promise;
  assert.equal(e.findByKey('A', 'lost-reply'), undefined);
  assert.deepEqual(e.list('A'), []);
  proceed.release();
  const j = await running;
  const count = m.requests.length;
  assert.equal(e.findByKey('A', 'missing'), undefined);
  assert.equal(e.findByKey('B', 'lost-reply'), undefined);
  const found = e.findByKey('A', 'lost-reply');
  assert.equal(found.id, j.id);
  found.label = 'modified copy';
  assert.notEqual(e.get('A', j.id).label, found.label);
  assert.equal(m.requests.length, count);
  await e.close();
  const restored = await JobEngine.open(config);
  try {
    assert.equal(restored.findByKey('A', 'lost-reply').id, j.id);
    assert.equal(m.posts.length, 1);
  } finally {
    await restored.close();
  }
});
test('preview revisions change only for attributable binary previews, not sampler progress; survive restart', async (t) => {
  const { m, e, config } = await setup(t);
  const j = await e.run(job());
  const sock = m.sockets.get(e.connection().clientId);
  assert.equal(j.previewRevision, undefined);
  sock.send(preview(j.promptId));
  await until(() => e.get('A', j.id).previewRevision === 1);
  m.event(j.promptId, 'progress', { node: '4', value: 1, max: 3 });
  sock.send(preview('another-prompt'));
  await until(() => e.get('A', j.id).step === 1);
  assert.equal(e.get('A', j.id).previewRevision, 1);
  sock.send(preview(j.promptId));
  await until(() => e.get('A', j.id).previewRevision === 2);
  await e.close();
  const restored = await JobEngine.open(config);
  try {
    assert.equal(restored.get('A', j.id).previewRevision, 2);
    assert.deepEqual((await restored.readPreview('A', j.id)).bytes, PNG);
  } finally {
    await restored.close();
  }
});
test('submission consults only distinct workflow classes; alternative cloud declarations also rejected', async (t) => {
  const catalog = {
    KSampler: {},
    SaveImage: {},
    'Safe:Filter': {},
    PartnerAlias: { is_api_node: true },
    PartnerModule: { python_module: 'comfy_api_nodes.partner' },
  };
  const { e, m } = await setup(t, { objectInfo: catalog });
  const extra = { 8: { class_type: 'Safe:Filter', inputs: {} } };
  await e.run(job('class-check', { workflow: { ...graph, ...extra, 9: graph['7'] } }));
  assert.ok(!m.requests.includes('GET /object_info'));
  assert.ok(m.requests.some((s) => s.includes('Safe%3AFilter')));
  assert.equal(m.requests.filter((s) => s.endsWith('/SaveImage')).length, 1);
  for (const name of ['PartnerAlias', 'PartnerModule'])
    await assert.rejects(
      e.run(job(name, { workflow: { 1: { class_type: name, inputs: {} } } })),
      /Cloud\/API/,
    );
  assert.equal(m.posts.length, 1);
});

test('shutdown flushes the latest attributed preview when a previous preview write was already in flight', async (t) => {
  const { m, e, config } = await setup(t);
  const j = await e.run(job());
  const sock = m.sockets.get(e.connection().clientId);
  const writing = latch(),
    proceed = latch();
  const save = e.store.savePreview.bind(e.store);
  let first = true;
  e.store.savePreview = async (id, bytes) => {
    if (first) {
      first = false;
      writing.release();
      await proceed.promise;
    }
    await save(id, bytes);
  };
  sock.send(preview(j.promptId));
  await writing.promise;
  const second = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEUAAACnej3aAAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==',
    'base64',
  );
  sock.send(preview(j.promptId, second));
  await until(() => e.get('A', j.id).previewRevision === 2);
  const closing = e.close();
  proceed.release();
  await closing;
  const re = await JobEngine.open(config);
  try {
    assert.equal(re.get('A', j.id).previewRevision, 2);
    assert.deepEqual((await re.readPreview('A', j.id)).bytes, second);
  } finally {
    await re.close();
  }
});
