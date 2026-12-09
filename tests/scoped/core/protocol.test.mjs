import { publishedTool, executable } from '../integrated-map.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock, PNG, until, snooze } from '../engine/mock.mjs';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const local = process.env.AGY_BUNDLE_DIR || root;
const dist = (n) => executable(local,n);
const info = {
  EmptyImage: {
    input: {
      required: {
        width: ['INT', { min: 1, max: 8192 }],
        height: ['INT', { min: 1, max: 8192 }],
        batch_size: ['INT', { min: 1, max: 100 }],
        color: ['INT', { min: 0, max: 16777215 }],
      },
    },
    output: ['IMAGE'],
    output_node: false,
    python_module: 'nodes',
  },
  SaveImage: {
    input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    output: [],
    output_node: true,
    python_module: 'nodes',
  },
};
const flow = JSON.parse(await readFile(path.join(local, 'examples', '01-local-smoke.api.json'), 'utf8'));
const jobid = async (m, n) => until(() => m.posts[n]?.id);
async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agy-core-test-'));
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, AGY_COMFYUI_PLUGIN_DATA:path.join(dir,'shared'), AGY_COMFY_HOME: path.join(dir, 'data') };
  const m = await mock({ objectInfo: info });
  const clients = [],
    sides = [];
  t.after(async () => {
    for (const s of sides)
      if (s.exitCode === null && s.signalCode === null) {
        const stop = once(s, 'exit');
        s.kill();
        await stop;
      }
    for (const c of clients) await c.close().catch(() => {});
    await m.stop();
    await rm(dir, { recursive: true, force: true });
  });
  async function client() {
    const c = new Client({ name: 'protocol-acceptance', version: '1.0' });
    const tr = new StdioClientTransport({
      command: process.execPath,
      args: [dist('server')],
      env,
      stderr: 'pipe',
    });
    await c.connect(tr);
    clients.push(c);
    return c;
  }
  const call = async (c, k, a, opt) => {
    const r = await c.callTool({ name: publishedTool(k), arguments: a }, undefined, opt);
    if (r.isError) throw Error(r.content[0].text);
    return r;
  };
  const c = await client();
  const { sessionKey } = (await call(c, 'open_session', {})).structuredContent;
  const use = (k, a = {}, opts) => call(c, k, { sessionKey, ...a }, opts);
  await use('connect', { url: m.base });
  const wf = (
    await use('import_workflow', {
      name: '实时连接色卡',
      graph: flow,
      notes: '只有选择这个文件才读取 notes.md。',
    })
  ).structuredContent.workflow;
  const begin = async (key, add = {}) =>
    (await use('run_workflow', { workflowId: wf.id, mode: 'async', idempotencyKey: key, ...add }))
      .structuredContent.job;
  const config = (...args) => {
    const r = spawnSync(process.execPath, [dist('configure'), '--session', sessionKey, ...args], {
      env,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const hook = (event) => {
    const r = spawnSync(process.execPath, [dist('hook')], {
      env,
      input: JSON.stringify(event),
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), '{}');
  };
  async function side({ bom = false } = {}) {
    const bin = path.join(dir, 'bin');
    await mkdir(bin, { recursive: true });
    const log = path.join(dir, 'sent.jsonl');
    const fake = path.join(bin, 'agentapi');
    await writeFile(
      fake,
      '#!/usr/bin/env node\nrequire("fs").appendFileSync(process.env.AGY_STUB_LOG,JSON.stringify(process.argv.slice(2))+"\\n");\n',
      { mode: 0o700 },
    );
    const cfg = path.join(dir, 'host-config.json');
    await writeFile(
      cfg,
      (bom ? '\uFEFF' : '') +
        JSON.stringify({ sidecars: { 'agy-comfyui/comfyui-watcher': { enabled: true, projectId: 'project-X' } } }),
    );
    const proc = spawn(process.execPath, [dist('sidecar')], {
      env: { ...env, AGY_STUB_LOG: log, AGY_COMFY_HOST_CONFIG: cfg, PATH: bin + path.delimiter + env.PATH },
      stdio: 'ignore',
    });
    sides.push(proc);
    await until(async () => (await use('get_settings')).structuredContent.settings.sidecarConnected, 7000);
    return async () => {
      try {
        return (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
      } catch {
        return [];
      }
    };
  }
  return { dir, env, m, client, c, call, use, sessionKey, wf, begin, config, hook, side };
}
test('packaged official SDK stdio client: handshake, resource, live validation, WS notifications, idempotency, media, scope', async (t) => {
  const f = await fixture(t),
    { c, m, use, sessionKey, wf, call } = f;
  assert.equal(c.getServerVersion().name, 'agy-comfyui');
  const tools = (await c.listTools()).tools;
  assert.ok(tools.length >= 30);
  assert.equal(
    tools.some(t => t._meta?.['com.google.antigravity/ui']?.entrypoints?.some(x => x.type === 'aux_pane')),
    true,
  );
  const page = await c.readResource({ uri: 'ui://agy-comfyui/studio.html' });
  assert.match(page.contents[0].mimeType, /mcp-app/);
  assert.ok(page.contents[0].text.includes('ComfyUI Studio'));
  assert.match(
    (await use('workflow_skill', { id: wf.id, reference: 'notes.md' })).structuredContent.text,
    /选择/,
  );
  assert.deepEqual((await use('list_models', { folder: 'checkpoints' })).structuredContent.models, [
    'fixture.safetensors',
  ]);
  assert.equal(
    (await use('validate_workflow', { workflowId: wf.id })).structuredContent.liveValidated,
    true,
  );
  const times = [],
    messages = [];
  const run = use(
    'run_workflow',
    { workflowId: wf.id, mode: 'sync', idempotencyKey: 'single', timeoutMs: 6000 },
    {
      onprogress: (p) => {
        times.push(performance.now());
        messages.push(p.message);
      },
    },
  );
  const id = await jobid(m, 0);
  m.event(id, 'execution_start', {});
  m.event(id, 'executing', { node: '1' });
  await snooze(30);
  const pt = performance.now();
  m.event(id, 'progress', { node: '1', value: 2, max: 4 });
  await until(() => messages.some((s) => s.includes('2/4')));
  const delta = times[messages.findIndex((s) => s.includes('2/4'))] - pt;
  const finish = performance.now();
  m.finish(id);
  const r = await run,
    elapsed = performance.now() - finish;
  assert.equal(r.structuredContent.job.status, 'succeeded');
  assert.ok(delta < 1000 && elapsed < 2000);
  console.log(
    'bundled MCP mock sampler→progress ' +
      delta.toFixed(2) +
      'ms; success→tool-return ' +
      elapsed.toFixed(2) +
      'ms',
  );
  const again = await f.begin('single');
  assert.equal(again.id, id);
  assert.equal(m.posts.length, 1);
  const outputs = await use('get_outputs', { jobId: id, includeImage: true });
  assert.ok(outputs.content.some((x) => x.type === 'image' && x.data === PNG.toString('base64')));
  const ref = outputs.structuredContent.outputs[0].id,
    bytes = (await use('get_media', { jobId: id, outputId: ref, limit: 13 })).structuredContent;
  assert.equal(bytes.nextOffset, 13);
  assert.deepEqual(Buffer.from(bytes.data, 'base64'), PNG.subarray(0, 13));
  assert.equal((await use('get_job', { jobId: id })).structuredContent.notificationDelivery, 'none');
  const c2 = await f.client(),
    other = (await call(c2, 'open_session', {})).structuredContent.sessionKey;
  assert.notEqual(other, sessionKey);
  await assert.rejects(call(c2, 'get_job', { sessionKey: other, jobId: id }));
  assert.equal((await call(c2, 'list_jobs', { sessionKey: other })).structuredContent.jobs.length, 0);
  const receipt = (await use('create_receipt', { jobId: id })).structuredContent.receipt;
  const redeemed = await call(c2, 'read_completion', { receipt });
  assert.equal(redeemed.structuredContent.job.id, id);
  assert.ok(!JSON.stringify(redeemed).includes(sessionKey));
  await assert.rejects(call(c2, 'cancel_job', { receipt, jobId: id }));
  const outputRoot = path.join(f.dir, 'output'),
    authorizedChild = path.join(outputRoot, 'studio');
  await mkdir(authorizedChild, { recursive: true });
  await writeFile(path.join(authorizedChild, 'result.png'), PNG);
  f.config('--output-dir', outputRoot);
  await use('update_settings', { outputDirectory: authorizedChild });
  assert.equal(
    (await use('output_path', { jobId: id, outputId: ref })).structuredContent.path,
    path.join(authorizedChild, 'result.png'),
  );
  const sibling = path.join(outputRoot, 'other');
  await mkdir(sibling);
  await use('update_settings', { outputDirectory: sibling });
  await assert.rejects(use('output_path', { jobId: id, outputId: ref }));
  await assert.rejects(use('forget_asset', { jobId: id, outputId: ref, confirm: false }));
  await use('forget_asset', { jobId: id, outputId: ref, confirm: true });
  assert.equal((await use('get_outputs', { jobId: id })).structuredContent.outputs.length, 0);
  assert.ok(!m.requests.some((k) => k.startsWith('DELETE')));
  assert.ok((await use('debug_log')).structuredContent.entries.length > 0);
});
test(
  'cross-process mock sidecar: expired/replayed/unmatched hook cannot bind; correct original vs configured new; no repeats',
  {
    skip:
      process.platform === 'win32'
        ? 'fixture executable is POSIX; run real Windows acceptance separately'
        : false,
  },
  async (t) => {
    const f = await fixture(t);
    const { use, config, hook, sessionKey, m } = f,
      logs = await f.side({ bom: true });
    const old = await f.begin('default-off');
    m.finish(old.id);
    await use('wait_job', { jobId: old.id });
    assert.equal((await logs()).length, 0);
    await assert.rejects(use('update_settings', { notificationMode: 'existing-session' }));
    function bind(cid) {
      const tick = config('--bind-current').ticket;
      const e = {
        hookEventName: 'PostToolUse',
        error: '',
        toolCall: {
          name: 'mcp_agy-comfyui_comfyui_comfyui_bind_chat',
          id: 't',
          args: { sessionKey, ticket: tick },
        },
        workspacePaths: ['C:/test'],
        conversationId: cid,
      };
      return { tick, e };
    }
    const expired = bind('conversation-expired'),
      file = path.join(f.env.AGY_COMFY_HOME, 'studios', sessionKey, 'operator.json');
    const pol = JSON.parse(await readFile(file, 'utf8'));
    pol.ticketExpiry = Date.now() - 1000;
    await writeFile(file, JSON.stringify(pol));
    hook(expired.e);
    await assert.rejects(use('bind_chat', { ticket: expired.tick }));
    const a = bind('conversation-A');
    await use('bind_chat', { ticket: a.tick });
    hook({ ...a.e, conversationId: 'other', error: 'request rejected' });
    hook({ ...a.e, conversationId: 'other', toolCall: { ...a.e.toolCall, name: 'other' } });
    await assert.rejects(use('update_settings', { notificationMode: 'existing-session' }));
    hook(a.e);
    hook({ ...a.e, conversationId: 'replay-wrong' });
    await use('update_settings', { notificationMode: 'existing-session' });
    const j = await f.begin('notify-original');
    m.finish(j.id);
    await until(async () => (await logs()).length === 1, 5000);
    const [msg] = await logs();
    assert.deepEqual(msg.slice(0, 2), ['send-message', 'conversation-A']);
    assert.ok(!msg.join(' ').includes(sessionKey));
    const receipt = msg[2].match(/[0-9a-f]{48}/)[0];
    assert.equal((await f.call(f.c, 'read_completion', { receipt })).structuredContent.job.id, j.id);
    m.event(j.id, 'execution_success');
    await use('wait_job', { jobId: j.id });
    assert.equal((await logs()).length, 1);
    // Previously armed tasks cannot follow a newly bound target.
    const old2 = await f.begin('old-target');
    const b = bind('conversation-B');
    hook(b.e);
    m.finish(old2.id);
    await use('wait_job', { jobId: old2.id });
    config('--new-project', 'different-project');
    await use('update_settings', { notificationMode: 'new-session' });
    const bad = await f.begin('wrong-project');
    m.finish(bad.id);
    await until(
      async () =>
        (await use('get_job', { jobId: bad.id })).structuredContent.notificationDelivery ===
        'failed-or-uncertain',
      7000,
    );
    assert.equal((await logs()).length, 1);
    config('--new-project', 'project-X');
    await use('update_settings', { notificationMode: 'new-session' });
    const n = await f.begin('new-chat');
    m.finish(n.id);
    await until(async () => (await logs()).length === 2, 7000);
    assert.equal((await logs())[1][0], 'new-conversation');
    assert.ok(!(await logs()).some((x) => x.includes('conversation-B')));
    await use('update_settings', { notificationMode: 'off' });
  },
);

test('a job-specific watcher ignores normal progress and completion from a different job', async (t) => {
  const f = await fixture(t),
    a = await f.begin('focus-A'),
    b = await f.begin('focus-B');
  const first = (await f.use('watch_job', { jobId: a.id, timeoutMs: 0 })).structuredContent;
  let ready = false;
  const observing = f
    .use('watch_job', {
      jobId: a.id,
      after: first.revision,
      serverInstanceId: first.serverInstanceId,
      timeoutMs: 1400,
    })
    .then((r) => {
      ready = true;
      return r.structuredContent;
    });
  f.m.event(b.id, 'execution_start', {});
  f.m.event(b.id, 'progress', { node: '1', value: 2, max: 3 });
  f.m.finish(b.id);
  await f.use('wait_job', { jobId: b.id, timeoutMs: 900 });
  await snooze(55);
  assert.equal(ready, false, 'unrelated tasks must not wake this watch');
  f.m.event(a.id, 'execution_start', {});
  const reply = await observing;
  assert.equal(reply.changed, true);
  assert.equal(reply.job.id, a.id);
  const checked = (await f.use('connect', { detect: true })).structuredContent;
  assert.equal(checked.detection, 'known-endpoint');
  assert.equal(checked.connection.baseUrl, f.m.base);
});
test('recover an active wait on clean broker transfer and locate original submission without upstream access', async (t) => {
  const f = await fixture(t),
    watcher = await f.client(),
    j = await f.begin('lost-ack-in-local-stdio');
  const wait = f.call(watcher, 'wait_job', { sessionKey: f.sessionKey, jobId: j.id, timeoutMs: 7000 });
  const guarded = wait.then(
    () => {},
    () => {},
  );
  await snooze(80);
  await f.c.close();
  f.m.finish(j.id);
  const settled = await wait;
  await guarded;
  assert.equal(settled.structuredContent.job.id, j.id);
  assert.equal(settled.structuredContent.job.status, 'succeeded');
  assert.equal(f.m.posts.length, 1);
  const reqs = f.m.requests.length,
    other = (await f.call(watcher, 'open_session', {})).structuredContent.sessionKey;
  const r = (
    await f.call(watcher, 'find_submission', {
      sessionKey: f.sessionKey,
      idempotencyKey: 'lost-ack-in-local-stdio',
    })
  ).structuredContent;
  assert.equal(r.job.id, j.id);
  assert.equal(r.found, true);
  const wrong = (
    await f.call(watcher, 'find_submission', {
      sessionKey: other,
      idempotencyKey: 'lost-ack-in-local-stdio',
    })
  ).structuredContent;
  assert.deepEqual(wrong, { found: false });
  assert.equal(f.m.posts.length, 1);
  // Not-found can also mean the previous request is still acquiring a local reservation. Never auto-resubmit.
  const empty = (
    await f.call(watcher, 'find_submission', { sessionKey: f.sessionKey, idempotencyKey: 'different' })
  ).structuredContent;
  assert.equal(empty.found, false);
  assert.equal(f.m.requests.slice(reqs).filter((v) => v.startsWith('POST')).length, 0);
});
test('the local operator can revoke directories and trusted nodes; stale selected paths never override a new grant', async (t) => {
  const f = await fixture(t),
    one = path.join(f.dir, 'old-output'),
    two = path.join(f.dir, 'new-output');
  await mkdir(one);
  await mkdir(two);
  f.config('--output-dir', one, '--trust-node', 'MyLocalNode');
  await f.use('update_settings', { outputDirectory: one });
  f.config('--revoke-output-dir', '--untrust-node', 'MyLocalNode');
  const none = (await f.use('get_settings')).structuredContent.settings;
  assert.equal(none.outputDirectory, undefined);
  f.config('--output-dir', two);
  assert.equal((await f.use('get_settings')).structuredContent.settings.outputDirectory, two);
  const policy = JSON.parse(
    await readFile(path.join(f.env.AGY_COMFY_HOME, 'studios', f.sessionKey, 'operator.json'), 'utf8'),
  );
  assert.deepEqual(policy.trustedClasses, []);
  const inner = path.join(two, 'subset');
  await mkdir(inner);
  await f.use('update_settings', { outputDirectory: inner });
  await rm(inner, { recursive: true });
  assert.equal(
    (await f.use('get_settings')).structuredContent.settings.outputDirectory,
    undefined,
    'disappeared authorized subset must not widen to whole output root',
  );
});
test('rebinding a studio does not silently opt new jobs into the new target', async (t) => {
  const f = await fixture(t);
  f.config('--new-project', 'project-A');
  await f.use('update_settings', { notificationMode: 'new-session' });
  f.config('--new-project', 'project-B');
  const settings = (await f.use('get_settings')).structuredContent.settings;
  assert.equal(settings.notificationMode, 'off');
  assert.equal(settings.notificationNeedsConfirmation, true);
  const before = await f.begin('do-not-arm-new-target');
  f.m.finish(before.id);
  await f.use('wait_job', { jobId: before.id });
  await f.use('update_settings', { notificationMode: 'new-session' });
  const after = (await f.use('get_settings')).structuredContent.settings;
  assert.equal(after.notificationMode, 'new-session');
  assert.equal(after.notificationNeedsConfirmation, false);
});
