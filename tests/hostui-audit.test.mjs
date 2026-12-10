import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { ComfySidecarDaemon } from '../src/sidecar/main.ts';
import { PluginStore } from '../src/store/store.ts';
import { classifySubmission } from '../src/ui/submission-recovery.ts';
import { ConcurrentToolQueue, studioTransport } from '../src/ui/rpc.ts';
import { evaluateHookPayload } from '../src/hooks/main.ts';
import { formatBytesGb, formatDuration } from '../src/ui/i18n.ts';

const root = process.env.AGY_TEST_PLUGIN_ROOT || process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../', import.meta.url));
const source = fileURLToPath(new URL('../', import.meta.url));
const executable = await (async () => {
  for (const p of [process.env.AGY_CHROMIUM, chromium.executablePath(), '/usr/bin/chromium'].filter(Boolean)) {
    try { await access(p); return p; } catch {}
  }
})();

test('submission recovery requires an actual, unambiguous job or batch record', () => {
  assert.deepEqual(classifySubmission({ found: true, pendingConfirmation: true, jobIds: ['reserved'] }), { state: 'pending' });
  assert.deepEqual(classifySubmission({ found: true, ambiguous: true, job: { id: 'one' }, jobIds: ['one', 'two'] }), { state: 'ambiguous' });
  assert.deepEqual(classifySubmission({ found: true, job: { id: 'job' } }), { state: 'recorded', jobId: 'job' });
  assert.deepEqual(classifySubmission({ found: true, batch: { id: 'batch' } }), { state: 'recorded', batchId: 'batch' });
  assert.deepEqual(classifySubmission({ found: false }), { state: 'unrecorded' });
});

test('Sidecar applies endpoint changes even if a job or batch already refreshed its shared store', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-sidecar-endpoint-'));
  const writer = new PluginStore(dir);
  const daemon = new ComfySidecarDaemon({ dataDir: dir });
  t.after(async () => { daemon.stop(); await rm(dir, { recursive: true, force: true }); });
  const oldEndpoint = daemon.client.getBaseUrl();
  writer.updateSettings({ comfyUrl: 'http://127.0.0.1:18189', autoDetect: false });
  assert.equal(daemon.store.syncIfModifiedExternally(), true);
  assert.equal(daemon.client.getBaseUrl(), oldEndpoint);
  // With no armed handoff this only refreshes local state; there is no AgentAPI call.
  const verdict = await daemon.handleTerminalJob({ id: 'job-local', status: 'completed' });
  assert.equal(verdict.reason, 'notify_mode_none');
  assert.equal(daemon.client.getBaseUrl(), 'http://127.0.0.1:18189');
  assert.match(daemon.ws.getStatus().url, /127\.0\.0\.1:18189/);
});

test('aborted queued MCP work rejects before an in-flight slot returns and later requests keep their place', async () => {
  const q = new ConcurrentToolQueue(), gate = Promise.withResolvers();
  const signal = new AbortController().signal, abort = new AbortController();
  const inProgress = [0, 1, 2].map(() => q.run(() => gate.promise, signal));
  let abandoned = false, next = false;
  const old = q.run(async () => { abandoned = true; }, abort.signal);
  const last = q.run(async () => { next = true; }, signal);
  abort.abort();
  try {
    await assert.rejects(old, { name: 'AbortError' });
    assert.equal(abandoned, false);
    assert.equal(next, false);
  } finally { gate.resolve(); }
  await Promise.all([...inProgress, last]);
  assert.equal(next, true);
});

test('MCP Apps transport accepts only its parent, passes valid wire messages and cleans up', async () => {
  const listener = new Set(), sent = [], accepted = [], errors = [];
  const parent = { postMessage: (...args) => sent.push(args) };
  const view = { parent, addEventListener: (_, fn) => listener.add(fn), removeEventListener: (_, fn) => listener.delete(fn) };
  const transport = studioTransport(view);
  transport.onmessage = m => accepted.push(m);
  transport.onerror = e => errors.push(e.message);
  await transport.start();
  const message = { jsonrpc: '2.0', id: 1, result: {} };
  const receive = [...listener][0];
  receive({ source: {}, data: message });
  receive({ source: parent, data: { jsonrpc: '2.0', id: {} } });
  receive({ source: parent, data: message });
  assert.deepEqual(accepted, [message]);
  assert.deepEqual(errors, ['Invalid JSON-RPC message from the MCP Apps host.']);
  await transport.send(message);
  assert.deepEqual(sent, [[message, '*']]);
  await transport.close();
  assert.equal(listener.size, 0);
});

test('conversation hook distinguishes equal-sized job sets; unresolved jobs direct AI to the original ID', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-hook-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const current = { hookEventName: 'SessionStart', conversationId: 'chat-a' };
  const message = () => evaluateHookPayload(current, dir).injectSteps?.[0].systemMessage.systemMessage;
  const put = (id, status) => writeFile(join(dir, 'store.json'), JSON.stringify({
    jobs: { x: { id, status, conversationId: 'chat-a', workflowName: 'DO NOT INJECT NAME' }, y: null, z: { id: 'other-chat', status, conversationId: 'chat-b' } },
    pendingWakeups: [null],
  }));
  await put('first-active', 'queued');
  assert.match(message(), /first-active/);
  assert.equal(message(), undefined);
  await put('second-active', 'queued');
  assert.match(message(), /second-active/);
  await put('second-active', 'unresolved');
  const cue = message();
  assert.match(cue, /second-active.*comfyui_get_job.*不要重新提交/);
  assert.doesNotMatch(cue, /other-chat|DO NOT INJECT NAME/);
  assert.equal(message(), undefined);
});

test('Windows lifecycle CLI finder does not let stale PATH entries block safe inspect', { skip: process.platform === 'win32' && 'portable shim test; no native exe fixture' }, async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'agy-cli-path-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const missing = join(tmp, 'missing'), disabled = join(tmp, 'disabled'), valid = join(tmp, 'valid');
  await Promise.all([missing, disabled, valid].map(dir => mkdir(dir)));
  await symlink(join(tmp, 'no-such-agy'), join(missing, 'agy'));
  await writeFile(join(disabled, 'agy'), '#!/bin/sh\nexit 91\n', { mode: 0o600 });
  await writeFile(join(valid, 'agy'), '#!/bin/sh\nprintf "[]\\n"\n', { mode: 0o700 });
  const { stdout } = await promisify(execFile)(process.execPath, [join(source, 'scripts/windows/manage.mjs'), 'inspect'], {
    env: { ...process.env, HOME: tmp, PATH: [missing, disabled, valid].join(delimiter) },
  });
  assert.deepEqual(JSON.parse(stdout), { installed: false });
});

test('managed uninstall stops before invoking the CLI when the installed plugin contains operator files', { skip: process.platform === 'win32' && 'portable shim test; no native exe fixture' }, async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'agy-managed-uninstall-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const home=join(tmp,'home'), bin=join(tmp,'bin'), target=join(home,'.gemini','config','plugins','agy-comfyui');
  await Promise.all([mkdir(bin,{recursive:true}),mkdir(target,{recursive:true})]);
  const { version } = JSON.parse(await readFile(join(source,'plugin.json'),'utf8'));
  const manifest=JSON.stringify({name:'agy-comfyui',version});
  await writeFile(join(target,'plugin.json'),manifest);
  await writeFile(join(target,'agy-comfyui.install-receipt.json'),JSON.stringify({
    marker:'agy-comfyui:official-cli-installer:v3', id:'agy-comfyui',version,sidecarDefinition:false,
    files:{'plugin.json':createHash('sha256').update(manifest).digest('hex')},
  }));
  await writeFile(join(target,'operator-notes.txt'),'please keep');
  await writeFile(join(bin,'agy'),'#!/bin/sh\ncase "$1 $2" in "plugin list") printf "%s\\n" "$AGY_LOCAL_LIST";; *) printf "%s\\n" "unexpected mutation" > "$AGY_LOCAL_MUTATION";; esac\n',{mode:0o700});
  const mutation=join(tmp,'unexpected-mutation');
  await assert.rejects(promisify(execFile)(process.execPath,[join(source,'scripts/windows/manage.mjs'),'uninstall'],{
    env:{...process.env,HOME:home,PATH:bin,AGY_LOCAL_LIST:JSON.stringify([{name:'agy-comfyui',version,path:target}]),AGY_LOCAL_MUTATION:mutation},
  }), error => /files\/directories changed or were added.*operator-notes/.test(error.stderr));
  await assert.rejects(access(mutation),{code:'ENOENT'});
  assert.equal(await readFile(join(target,'operator-notes.txt'),'utf8'),'please keep');
});

test('non-finite elapsed time and memory telemetry stays human readable', () => {
  for (const value of [undefined, 0, -1, NaN, Infinity]) {
    assert.equal(formatDuration(value), '0.0s');
    assert.equal(formatBytesGb(value), '0.0 GB');
  }
});

async function fixture(t, file, route) {
  const html = await readFile(join(root, 'dist/ui', file));
  const bridge = await readFile(new URL('./ui/pipeline-host.mjs', import.meta.url));
  const top = '<!doctype html><meta charset="utf-8"><style>html,body,iframe{width:100%;height:100%;border:0;margin:0}</style><iframe sandbox="allow-scripts"></iframe><script type="module" src="/bridge"></script>';
  const server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/bridge' ? 'text/javascript' : 'text/html; charset=utf-8');
    res.end(req.url === '/bridge' ? bridge : req.url === '/studio' ? html : top);
  });
  await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok));
  t.after(() => new Promise(ok => { server.close(ok); server.closeAllConnections(); }));
  const browser = await chromium.launch({ executablePath: executable, headless: true, timeout: 12000 });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  page.setDefaultTimeout(7000);
  const errors = [], consoleMessages = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => consoleMessages.push({ text: m.text(), args: Promise.all(m.args().map(arg => arg.jsonValue().catch(() => undefined))) }));
  await page.exposeFunction('initialScene', () => ({ structuredContent: {} }));
  await page.exposeFunction('abortRelay', () => {});
  await page.exposeFunction('proxyTool', async (_id, p) => {
    try { return { content: [{ type: 'text', text: JSON.stringify(await route(p.name, p.arguments, p._meta)) }] }; }
    catch (e) { return { isError: true, content: [{ type: 'text', text: String(e) }] }; }
  });
  await page.goto('http://127.0.0.1:' + server.address().port, { waitUntil: 'domcontentloaded', timeout: 8000 });
  return { page, f: page.frameLocator('iframe'), errors, consoleMessages };
}

const browserOptions = { skip: !executable && 'No Chromium', timeout: 30000 };
const workflow = id => ({ id, name: 'Workflow ' + id, sourceFormat: 'api', category: 'image', tags: [], params: [], loadArea: [], skillFiles: [], nodeCount: 1 });
const job = (id, status = 'completed') => ({ id, status, workflowName: 'Target ' + id, outputs: [], paramsUsed: {}, createdAt: new Date().toISOString(), progress: { percent: 100, isDeterminate: true, label: '' } });
const heldReply = t => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  return gate;
};
async function waitForRpc(t, gate, label) {
  const timer = new AbortController();
  try {
    await Promise.race([gate.promise, delay(7000, undefined, { signal: AbortSignal.any([timer.signal, t.signal]) })
      .then(() => { throw Error(`Studio did not dispatch ${label}`); })]);
  } finally { timer.abort(); }
}

async function selectWorkflow(f, id) {
  const name = new RegExp(`^Workflow ${id}\\b`);
  // Use the sidebar control rather than ambiguous text shared with the heading,
  // and wait for the newly chosen editor to render before releasing held RPCs.
  await f.getByRole('button', { name }).click();
  await f.getByRole('button', { name, pressed: true }).waitFor();
}

test('Studio keeps uncertain submissions in their own workflow and never unlocks a reservation-only result', browserOptions, async t => {
  const posts = new Map(), lookups = [];
  const seenA = Promise.withResolvers();
  const seenLookupA = Promise.withResolvers();
  const afterRecoveryRefresh = Promise.withResolvers();
  let returningRecovery = false;
  const finishA = heldReply(t), finishLookupA = heldReply(t);
  const { f, errors } = await fixture(t, 'studio.html', async (name, args) => {
    if (name === 'comfyui_ui_state') {
      if (returningRecovery && !args.afterRevision) afterRecoveryRefresh.resolve();
      return { revision: 'workflow-state', ws: { connected: true }, settings: { language: 'zh-CN' }, jobs: [], assets: [], logs: [], workflows: [workflow('A'), workflow('B')] };
    }
    if (name === 'comfyui_ui_workflow_action' && args.action === 'validate') return { validation: { valid: true } };
    if (name === 'comfyui_ui_workflow_action' && args.action === 'run') {
      assert.ok(!posts.has(args.workflowId), 'must not issue a second run');
      posts.set(args.workflowId, args.idempotencyKey);
      if (args.workflowId === 'A') {
        seenA.resolve();
        await finishA.promise;
      }
      throw Error('Simulated lost submission reply');
    }
    if (name === 'comfyui_find_submission') {
      lookups.push(args.idempotencyKey);
      if (lookups.length === 1) return { found: true, jobIds: ['reserved-a'], pendingConfirmation: true };
      seenLookupA.resolve();
      await finishLookupA.promise;
      returningRecovery = true;
      return { found: true, job: job('known-a'), jobIds: ['known-a'] };
    }
    throw Error('Unexpected operation ' + name);
  });
  const run = f.getByRole('button', { name: '一键运行', exact: true });
  const find = f.getByRole('button', { name: '按原提交键找回', exact: true });
  await f.getByRole('button', { name: /工作流管理/ }).click();
  await selectWorkflow(f, 'A');
  await run.click();
  await waitForRpc(t, seenA, 'the original Workflow A run');
  await selectWorkflow(f, 'B');
  finishA.resolve();
  // B can be submitted, and its recovery pane never contains A's key.
  await run.click();
  await find.waitFor();
  await f.locator('code').getByText(posts.get('B'), { exact: true }).waitFor();
  assert.equal(await f.getByText(posts.get('A'), { exact: true }).count(), 0);
  await selectWorkflow(f, 'A');
  await f.locator('code').getByText(posts.get('A'), { exact: true }).waitFor();
  await find.click();
  await f.getByText(/尚未发现实际任务或批次/).waitFor();
  assert.equal(await run.isDisabled(), true);
  assert.equal(await f.getByRole('button', { name: /我已核实未提交/ }).count(), 0);
  await find.click();
  await waitForRpc(t, seenLookupA, 'the second lookup for Workflow A');
  await selectWorkflow(f, 'B');
  finishLookupA.resolve();
  // Watch the meaningful outcome rather than asserting against the already
  // visible B pane before the asynchronous recovery has reached the app.
  await waitForRpc(t, afterRecoveryRefresh, 'the snapshot after recovering Workflow A');
  await f.getByRole('button', { name: /^Workflow B\b/, pressed: true }).waitFor();
  assert.equal(await run.isDisabled(), true, 'A lookup cannot clear B');
  await selectWorkflow(f, 'A');
  await run.and(f.locator('button:enabled')).waitFor();
  await selectWorkflow(f, 'B');
  await f.locator('code').getByText(posts.get('B'), { exact: true }).waitFor();
  assert.equal(await run.isDisabled(), true);
  assert.deepEqual(lookups, [posts.get('A'), posts.get('A')]);
  assert.deepEqual([...posts.keys()], ['A', 'B']);
  assert.deepEqual(errors, []);
});

for (const recover of [false, true]) {
  test(`Studio does not steal a new visit to the same workflow after a late ${recover ? 'recovery' : 'run'} receipt`, browserOptions, async t => {
    const issued = Promise.withResolvers(), ack = heldReply(t);
    const original = [], lookups = [];
    const updatedAt = '2026-12-10T08:00:00.000Z';
    const { f, errors } = await fixture(t, 'studio.html', async (name, args) => {
      if (name === 'comfyui_ui_state') return { ws: { connected: true }, settings: { language: 'zh-CN' }, jobs: [], assets: [], logs: [], workflows: ['A', 'B'].map(id => ({ ...workflow(id), updatedAt })) };
      if (name === 'comfyui_ui_workflow_action' && args.action === 'validate') return { validation: { valid: true, executionPlan: { workflowUpdatedAt: updatedAt } } };
      if (name === 'comfyui_ui_workflow_action' && args.action === 'run') {
        assert.equal(args.expectedWorkflowUpdatedAt, updatedAt);
        original.push({ id: args.workflowId, key: args.idempotencyKey });
        if (recover) throw Error('Simulated lost submission reply');
      } else if (name === 'comfyui_find_submission') lookups.push(args.idempotencyKey);
      else throw Error('Unexpected operation ' + name);
      issued.resolve();
      await ack.promise;
      return { found: true, job: job('original-a') };
    });
    const run = f.getByRole('button', { name: '一键运行', exact: true });
    await f.getByRole('button', { name: /工作流管理/ }).click();
    await selectWorkflow(f, 'A');
    await run.click();
    if (recover) await f.getByRole('button', { name: '按原提交键找回', exact: true }).click();
    await waitForRpc(t, issued, recover ? 'recovery of Workflow A' : 'the original Workflow A run');
    await selectWorkflow(f, 'B');
    await selectWorkflow(f, 'A');
    ack.resolve();
    // The original attempt may clear from the ledger, but it must not force
    // navigation to the queue or reissue anything in the new visit to A.
    await run.and(f.locator('button:enabled')).waitFor();
    assert.deepEqual(original.map(item => item.id), ['A']);
    assert.ok(original[0].key);
    assert.deepEqual(lookups, recover ? [original[0].key] : []);
    assert.deepEqual(errors, []);
  });
}

test('inline rerun remains tied to its original job until a persisted replacement is found', browserOptions, async t => {
  const reruns = [], searches = [];
  const { page, f, errors } = await fixture(t, 'inline-card.html', async (name, args) => {
    if (name === 'comfyui_watch_job') return { job: job(args.jobId) };
    if (name === 'comfyui_ui_job_action') {
      reruns.push(args);
      throw Error('Simulated lost rerun reply');
    }
    if (name === 'comfyui_find_submission') {
      searches.push(args.idempotencyKey);
      if (searches.length === 1) return { found: true, jobIds: ['reserved'], pendingConfirmation: true };
      return { found: true, job: job('new') };
    }
    throw Error('Unexpected operation ' + name);
  });
  await f.getByText('ComfyUI 生成任务', { exact: true }).waitFor();
  await page.evaluate(() => document.querySelector('iframe').contentWindow.postMessage({
    jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { jobId: 'original' } },
  }, '*'));
  await f.getByText('Target original', { exact: true }).waitFor();
  await f.getByRole('button', { name: '重新运行', exact: true }).click();
  await f.getByRole('button', { name: '确认重新运行', exact: true }).click();
  const find = f.getByRole('button', { name: '找回原重新运行任务', exact: true });
  await find.click();
  await f.getByText(/尚无实际任务记录/).waitFor();
  assert.equal(await f.getByText('Target reserved', { exact: true }).count(), 0);
  await find.click();
  await f.getByText('Target new', { exact: true }).waitFor();
  assert.equal(reruns.length, 1);
  assert.deepEqual(searches, [reruns[0].idempotencyKey, reruns[0].idempotencyKey]);
  assert.deepEqual(errors, []);
});

test('a failed post-action snapshot restarts the queue watch; wire contents stay out of console logs', browserOptions, async t => {
  let mutation = false, refused = false, reads = 0;
  const capabilities = new Set();
  const { f, errors, consoleMessages } = await fixture(t, 'studio.html', async (name, args, meta) => {
    const view = meta?.['agy-comfyui/view-capability'];
    if (view) capabilities.add(view);
    if (name === 'comfyui_ui_job_action' && args.action === 'free_memory_only') {
      mutation = true;
      assert.equal(args.expectedComfyUrl, 'http://127.0.0.1:8188');
      return { ok: true, action: args.action, comfyUrl: args.expectedComfyUrl,
        receipt: { requestStatus: 'acknowledged', verificationStatus: 'not_checked' } };
    }
    if (name === 'comfyui_ui_state') {
      reads++;
      if (mutation && !refused && !args.afterRevision) {
        refused = true;
        throw Error('Temporary snapshot interruption');
      }
      return {
        revision: refused ? 'r2' : 'r1', ws: { connected: true },
        settings: { language: 'zh-CN', comfyUrl: 'http://127.0.0.1:8188' },
        jobs: [job(refused ? 'after-refresh' : 'before-refresh')], assets: [], logs: [], workflows: [],
      };
    }
    throw Error('Unexpected operation ' + name);
  });
  await f.getByText('Target before-refresh', { exact: true }).waitFor();
  await f.getByRole('button', { name: '仅清缓存', exact: true }).click();
  await f.getByText(/Temporary snapshot interruption/).waitFor();
  await f.getByText('Target after-refresh', { exact: true }).waitFor();
  assert.ok(reads >= 3);
  assert.equal(capabilities.size, 1);
  const [privateView] = capabilities;
  const logs = JSON.stringify(await Promise.all(consoleMessages.map(async m => [m.text, await m.args])));
  assert.equal(logs.includes(privateView), false, 'never log a live view recovery capability');
  assert.equal(logs.includes('Target after-refresh'), false, 'never log raw tool results');
  assert.deepEqual(errors, []);
});

test('settings, preset save and unsupported downloads all fail visibly without uncaught rejections', browserOptions, async t => {
  const operations = [];
  const savedRevision = '2026-06-01T00:00:00.000Z';
  const preset = {...workflow('A'), updatedAt:savedRevision, params:[
    {key:'steps', label:'Steps', labelZh:'采样步数', kind:'steps', valueType:'integer', currentValue:10},
  ]};
  let attemptedSave;
  const { f, errors } = await fixture(t, 'studio.html', async (name, args) => {
    if (name === 'comfyui_ui_state') return { activeComfyUrl:'http://127.0.0.1:8188', ws: { connected: true }, settings: { language: 'zh-CN' }, jobs: [], assets: [], logs: [], workflows: [preset] };
    operations.push(args.action);
    if (args.action === 'auto_detect') return { ok: true, candidates: [] };
    if (args.action === 'reconnect_ws') {
      assert.equal(args.expectedComfyUrl,'http://127.0.0.1:8188');
      throw Error('Reconnect was rejected');
    }
    if (args.action === 'update_params') {
      attemptedSave = args;
      throw Error('Default save was rejected');
    }
    throw Error('Unexpected operation ' + name);
  });
  await f.getByRole('button', { name: '自动检测连接', exact: true }).click();
  await f.getByText(/未找到可连接的 ComfyUI/).waitFor();
  await f.getByRole('button', { name: '设置', exact: true }).click();
  await f.getByRole('button', { name: '重连 WS', exact: true }).click();
  await f.getByText(/Reconnect was rejected/).waitFor();
  await f.getByRole('button', { name: /工作流管理/ }).click();
  await f.getByLabel('采样步数', { exact: true }).fill('12');
  await f.getByRole('button', { name: '保存参数', exact: true }).click();
  await f.getByText(/Default save was rejected/).waitFor();
  await f.getByRole('button', { name: '导出 .zip', exact: true }).click();
  await f.getByText(/当前宿主不支持下载预设/).waitFor();
  assert.deepEqual(operations, ['auto_detect', 'reconnect_ws', 'update_params'], 'unsupported downloads do not fetch the entire preset');
  assert.deepEqual(attemptedSave, {action:'update_params', workflowId:'A', params:{steps:12}, expectedWorkflowUpdatedAt:savedRevision});
  assert.deepEqual(errors, []);
});

test('a WebSocket connected flag is not a device address for a Settings reconnect',browserOptions,async t=>{
  const sent=[];
  const {f}=await fixture(t,'studio.html',async (name,args)=>{
    if(name==='comfyui_ui_state')return {ws:{connected:true},settings:{language:'zh-CN'},jobs:[],assets:[],logs:[],workflows:[]};
    sent.push(args.action);
    throw Error('No action should be issued without a displayed target');
  });
  await f.getByRole('button',{name:'设置',exact:true}).click();
  const reconnect=f.getByRole('button',{name:'重连 WS',exact:true});
  await reconnect.waitFor();assert.equal(await reconnect.isDisabled(),true);assert.deepEqual(sent,[]);
});

test('variable-size queue/asset pages advance contiguously and Back restores visited offsets', browserOptions, async t => {
  const queue = [0, 1, 2, 3, 4].map(i => job('q' + i));
  const assets = [0, 1, 2, 3, 4].map(i => ({
    id: 'movie' + i, jobId: 'fixture-job', kind: 'video', mimeType: 'video/webm',
    filename: 'fixture-' + i + '.webm', workflowName: 'Movie fixture',
  }));
  const slices = new Map([[0, 2], [2, 3], [3, 5]]);
  const offsets = { queue: [], assets: [] };
  const { f, errors } = await fixture(t, 'studio.html', async (name, args) => {
    assert.equal(name, 'comfyui_ui_state');
    const jobOffset = args.jobOffset ?? 0, assetOffset = args.assetOffset ?? 0;
    offsets.queue.push(jobOffset); offsets.assets.push(assetOffset);
    const jobEnd = slices.get(jobOffset), assetEnd = slices.get(assetOffset);
    assert.ok(jobEnd && assetEnd, 'UI must not jump by its nominal window sizes');
    return {
      ws: { connected: true }, settings: { language: 'zh-CN' }, logs: [], workflows: [],
      jobs: queue.slice(jobOffset, jobEnd), jobOffset, jobTotal: queue.length, ...(jobEnd < queue.length ? { jobNextOffset: jobEnd } : {}),
      assets: assets.slice(assetOffset, assetEnd), assetOffset, assetTotal: assets.length, ...(assetEnd < assets.length ? { assetNextOffset: assetEnd } : {}),
    };
  });
  const controls = (aria, suffix) => {
    const nav = f.getByRole('navigation', { name: aria });
    return {
      nav, range: text => nav.getByText(text, { exact: true }).waitFor(),
      next: nav.getByRole('button', { name: '下一页' + suffix }),
      prev: nav.getByRole('button', { name: '上一页' + suffix }),
    };
  };
  const exercise = async (ui, second, third) => {
    await ui.range('1–2 / 5');
    await ui.next.click();
    await second.waitFor();
    await ui.range('3–3 / 5');
    await ui.next.click();
    await third.waitFor();
    await ui.range('4–5 / 5');
    assert.equal(await ui.next.isDisabled(), true);
    await ui.prev.click();
    await ui.range('3–3 / 5');
    await ui.prev.click();
    await ui.range('1–2 / 5');
  };
  await exercise(controls('任务历史翻页', '任务'), f.getByText('Target q2', { exact: true }), f.getByText('Target q3', { exact: true }));
  await f.getByRole('button', { name: /生成资产/ }).click();
  await exercise(controls('生成资产翻页', '资产'), f.getByText('fixture-2.webm', { exact: true }), f.getByText('fixture-3.webm', { exact: true }));
  const dedup = xs => xs.filter((n, i) => i === 0 || xs[i-1] !== n);
  assert.deepEqual(dedup(offsets.queue), [0, 2, 3, 2, 0]);
  assert.deepEqual(dedup(offsets.assets), [0, 2, 3, 2, 0]);
  assert.deepEqual(errors, []);
});
