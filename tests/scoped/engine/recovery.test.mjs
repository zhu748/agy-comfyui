import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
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
test('a failed metadata write does not leave a new orphaned workflow graph', async (t) => {
  const { e, m } = await setup(t);
  e.store.save = async () => { throw Error('fixture disk write failure'); };
  await assert.rejects(e.run(job()), /reserve/);
  assert.deepEqual((await readdir(e.store.dir)).filter(f => f.endsWith('.input.json')), []);
  assert.equal(m.posts.length, 0);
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
test('reconnect recovers active jobs before an archival backlog and bounds background probes', async (t) => {
  const options = {};
  const { e, m } = await setup(t, options);
  const archived = new Set();
  for (let i = 0; i < 18; i++) {
    const row = await e.run(job('old-' + i));
    archived.add(row.promptId);
    m.queue.delete(row.promptId);
  }
  await e.reconcile('A');
  assert.equal(e.list('A').filter(j => j.status === 'unknown').length, archived.size);
  const active = await e.run(job('current'));
  const pending = await e.run(job('current-cancel'));
  const pendingHistory = latch(), releaseArchive = latch();
  t.after(() => releaseArchive.release());
  let archInFlight = 0, maxArchive = 0, issued = 0;
  options.onHistory = async (id) => {
    if (!archived.has(id)) return;
    issued++;
    archInFlight++;
    maxArchive = Math.max(maxArchive, archInFlight);
    if (archInFlight === 2) pendingHistory.release();
    try {
      await releaseArchive.promise;
    } finally {
      archInFlight--;
    }
  };
  m.sockets.get(e.connection().clientId).terminate();
  m.finish(active.promptId, { notify: false });
  await until(() => !e.connection().connected);
  const started = performance.now();
  try {
    await e.connect();
    const actual = await e.wait('A', active.id, { timeoutMs: 600 });
    assert.equal(actual.status, 'succeeded', 'live job should not wait on missing old histories');
    t.diagnostic('active recovery latency on held archive fixture: ' + Math.round(performance.now() - started) + ' ms');
    await Promise.race([
      pendingHistory.promise,
      snooze(600).then(() => { throw Error('archive did not reach its expected two-request window'); }),
    ]);
    const cancellation = await e.cancel('A', pending.id);
    assert.equal(cancellation.status, 'cancelled', 'targeted cancellation must not await unrelated archive reads');
    assert.equal(archInFlight, 2);
    assert.equal(maxArchive, 2);
  } finally {
    releaseArchive.release();
  }
  await until(() => issued >= 16 && archInFlight === 0);
  const count = m.requests.filter(p => p.startsWith('GET /history/')).length;
  assert.equal(issued, 16, 'one reconnect event has a bounded archival sweep');
  await snooze(120);
  assert.equal(m.requests.filter(p => p.startsWith('GET /history/')).length, count);
  assert.equal(m.posts.length, 20);
});
test('recovery uses no more than four concurrent active history requests', async (t) => {
  const options = {};
  const { e, m } = await setup(t, options);
  const rows = [];
  for (let i = 0; i < 6; i++) {
    const row = await e.run(job('current-' + i));
    rows.push(row);
    m.finish(row.promptId, { notify: false });
  }
  const release = latch();
  let current = 0, peak = 0;
  options.onHistory = async () => {
    peak = Math.max(peak, ++current);
    try {
      await release.promise;
    } finally {
      current--;
    }
  };
  const recovered = e.reconcile('A');
  try {
    await until(() => current >= 4, 600);
    assert.equal(current, 4);
  } finally {
    release.release();
  }
  await recovered;
  assert.equal(peak, 4);
  assert.ok(rows.every(row => e.get('A', row.id).status === 'succeeded'));
});
test('a new WebSocket cannot join an older snapshot which did not include a just-submitted job', async (t) => {
  const options = {};
  const { e, m } = await setup(t, options);
  await e.run(job('existing'));
  const captured = latch(), release = latch();
  options.onQueueSnapshot = () => {
    options.onQueueSnapshot = undefined;
    captured.release();
    return release.promise;
  };
  const earlier = e.connect();
  try {
    await captured.promise;
    const newer = await e.run(job('newer'));
    m.finish(newer.promptId, { notify: false });
    m.sockets.get(e.connection().clientId).terminate();
    await until(() => !e.connection().connected);
    await e.connect();
    assert.equal((await e.wait('A', newer.id, { timeoutMs: 600 })).status, 'succeeded');
  } finally {
    release.release();
    await earlier;
  }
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
test('recovery refuses conflicting prompt slots and never calls an ambiguous removal cancelled', async (t) => {
  const options = {};
  const { m, e } = await setup(t, options);
  const j = await e.run(job());
  const entry = [1, j.promptId, graph,
    { client_id: e.connection().clientId, agy_comfyui_job_id: j.id }, []];
  let reads = 0;
  options.onQueueSnapshot = q => {
    if (++reads > 1) q.queue_pending.push(entry, entry);
  };
  assert.equal((await e.cancel('A', j.id)).status, 'unknown');
  assert.equal(m.cancelRoutes.length, 1);
  assert.equal(e.get('A', j.id).finishedAt, undefined);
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
  try {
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
  } finally {
    await restored.close();
  }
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
  const options = {};
  const { m, e } = await setup(t, options);
  const j = await e.run(job());
  const p = j.promptId;
  m.event(p, 'executed', { node: '7', output: { images: [descriptor('partial.png')] } });
  m.event(p, 'execution_success');
  const initial = await e.wait('A', j.id, { timeoutMs: 2300 });
  assert.equal(initial.status, 'succeeded');
  assert.equal(initial.outputs.length, 1);
  options.onHistory = () => { throw Error('fixture history unavailable'); };
  assert.deepEqual((await e.refreshOutputs('A', j.id)).outputs, initial.outputs);
  options.onHistory = undefined;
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

test('simultaneous scoped cancels for one live job share one targeted mutation', async (t) => {
  const { m, e } = await setup(t);
  const j = await e.run(job());
  const cancelled = await Promise.all([
    e.cancel('A', j.id),
    e.cancel('A', j.id),
    e.cancel('A', j.id),
  ]);
  assert.deepEqual(cancelled.map(x => x.status), ['cancelled', 'cancelled', 'cancelled']);
  assert.deepEqual(m.cancelRoutes.map(x => x.id), [j.promptId]);
});

test('legacy cancellation rechecks queue and reports naturally finished jobs, without sending a delete', async (t) => {
  const options = { noTargetCancel: true };
  const { m, e } = await setup(t, options);
  const j = await e.run(job());
  options.onQueueSnapshot = () => {
    options.onQueueSnapshot = undefined;
    // The first snapshot still says pending; the second must find completion history.
    m.finish(j.promptId, { notify: false });
  };
  assert.equal((await e.cancel('A', j.id)).status, 'succeeded');
  assert.deepEqual(m.cancelRoutes, []);
});

test('a negative targeted cancellation acknowledgement does not imply a request is pending', async (t) => {
  const { m, e } = await setup(t, { declineTargetCancel: true });
  const j = await e.run(job());
  await assert.rejects(e.cancel('A', j.id), /did not confirm cancellation/i);
  const current = e.get('A', j.id);
  assert.equal(current.status, 'queued');
  assert.equal(current.cancelRequested, undefined);
  assert.equal(m.cancelRoutes.length, 1);
});

test('failures expose the failing node on WebSocket and history-only recovery', async (t) => {
  const { m, e } = await setup(t);
  const j = await e.run(job());
  m.event(j.promptId, 'progress', { node: '4', value: 1, max: 4 });
  await until(() => e.get('A', j.id).step === 1);
  m.event(j.promptId, 'execution_error', {
    node_id: '7', exception_type: 'OSError', exception_message: 'Unable to write image',
  });
  const failed = await e.wait('A', j.id);
  assert.equal(failed.nodeId, '7');
  assert.equal(failed.nodeType, 'SaveImage');
  assert.equal(failed.step, undefined);

  const h = await e.run(job('history-error'));
  m.finish(h.promptId, { notify: false, status: 'error', outputs: {} });
  m.history.get(h.promptId).status.messages.push([
    'execution_error',
    { node_id: '7:2', node_type: 'SaveImage', exception_message: 'Unable to write image' },
  ]);
  await e.reconcile();
  const recovered = e.get('A', h.id);
  assert.equal(recovered.status, 'failed');
  assert.equal(recovered.nodeId, '7:2');
  assert.equal(recovered.nodeType, 'SaveImage');
});

test('prompt rejections identify input and reason without copying raw validation details', async (t) => {
  const { m, e } = await setup(t, { badPrompt: {
    error: { message: 'Prompt outputs failed validation' },
    node_errors: { 4: { errors: [{
      type: 'required_input_missing',
      details: 'private-input-value',
      extra_info: { input_name: 'steps', input_value: 'private-input-value' },
    }] } },
  } });
  const failure = await e.run(job());
  assert.equal(failure.status, 'failed');
  assert.match(failure.error, /4\.steps: required_input_missing/);
  assert.doesNotMatch(failure.error, /private-input-value/);
  assert.equal(m.requests.filter(r => r === 'POST /prompt').length, 1);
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
