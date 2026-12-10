import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { graph as seedGraph, mock, until } from './scoped/engine/mock.mjs';

const root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('..', import.meta.url));
const saveImage = { input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } }, output_node: true, output: [], python_module: 'nodes' };
const catalog = {
  EmptyImage: { input: { required: { width: ['INT'], height: ['INT'], batch_size: ['INT'], color: ['INT'] } }, output: ['IMAGE'], python_module: 'nodes' },
  SaveImage: saveImage,
  KSampler: { input: { required: { steps: ['INT'], seed: ['INT', { min: 0 }] } }, output: ['IMAGE'], python_module: 'nodes' },
  CheckpointLoaderSimple: { input: { required: { ckpt_name: [['fixture.safetensors']] } }, output: ['MODEL', 'CLIP', 'VAE'], python_module: 'nodes' },
};
const smoke = {
  1: { class_type: 'EmptyImage', inputs: { width: 128, height: 96, batch_size: 1, color: 0 } },
  2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'tool-review' } },
};

async function setup(t, env = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-mcp-model-'));
  const dataDir = path.join(home, 'device');
  const c = new Client({ name: 'mcp-model-reliability', version: '1' });
  const raw = (name, args = {}) => c.callTool({ name: 'comfyui_' + name, arguments: args }, undefined, { timeout: 10000 });
  const unpack = r => r.structuredContent ?? JSON.parse(r.content[0].text);
  const call = async (name, args) => {
    const r = await raw(name, args);
    assert.ok(!r.isError, name + ': ' + r.content[0]?.text);
    return unpack(r);
  };
  const start = () => c.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, 'dist/mcp-server.mjs')],
    stderr: 'pipe',
    env: {
      ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: path.join(home, 'private'),
      AGY_COMFYUI_NATIVE_HOST: '', AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_DATA_DIR: dataDir,
      AGY_COMFYUI_PREFLIGHT: '1', ...env,
    },
  }));
  t.after(async () => { await c.close(); await rm(home, { recursive: true, force: true }); });
  return { dataDir, start, raw, call, unpack };
}

test('MCP discovery returns continuation and live HTTP choices without a WebSocket', { timeout: 15000 }, async t => {
  const schema = structuredClone(catalog);
  const device = await mock({ objectInfo: schema, blockWs: true });
  t.after(() => device.stop());
  const f = await setup(t);
  await f.start();
  assert.equal((await f.call('connect', { url: device.base, autoDetect: false })).ws.connected, false);
  const page = await f.call('list_nodes', { limit: 2 });
  assert.equal(page.nextOffset, 2);
  const rest = await f.call('list_nodes', { limit: 2, offset: page.nextOffset });
  assert.equal(rest.nextOffset, undefined);
  assert.equal(new Set([...page.nodes, ...rest.nodes].map(n => n.classType)).size, 4);
  assert.ok((await f.call('list_nodes', { nodeType: 'SaveImage' })).SaveImage.output_node);
  const missing = await f.raw('list_nodes', { nodeType: 'NotInstalledExample' });
  assert.equal(missing.isError, true);
  assert.equal(f.unpack(missing).code, 'NODE_NOT_FOUND');

  const wf = (await f.call('import_workflow', {
    name: 'Live choices fixture', autoValidate: false,
    workflowJson: { ...smoke, 3: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'fixture.safetensors' } } },
  })).workflow;
  schema.CheckpointLoaderSimple.input.required.ckpt_name[0].push('new-live-choice.safetensors');
  const choices = detail => detail.params.find(p => p.inputName === 'ckpt_name').choices ?? [];
  const current = await f.call('get_workflow', { workflowId: wf.id, liveChoices: true });
  assert.equal(current.liveCatalogAvailable, true);
  assert.equal(current.updatedAt, wf.updatedAt);
  assert.ok(choices(current).includes('new-live-choice.safetensors'));
  const stored = await f.call('get_workflow', { workflowId: wf.id, liveChoices: false, includeOutputNodes: true });
  assert.equal(stored.liveCatalogAvailable, true, 'HTTP was used to discover output nodes');
  assert.ok(!choices(stored).includes('new-live-choice.safetensors'), 'Output discovery does not force live parameter enrichment');
  for (const type of Object.keys(schema)) delete schema[type];
  const offline = await f.call('get_workflow', { workflowId: wf.id });
  assert.equal(offline.liveCatalogAvailable, false, 'An empty catalog does not masquerade as live data');
  assert.equal(device.posts.length, 0);
});

test('MCP raw runs share their live catalog and batch seeds respect explicit aliases', { timeout: 15000 }, async t => {
  const device = await mock({ objectInfo: catalog });
  t.after(() => device.stop());
  const f = await setup(t);
  await f.start();
  await f.call('connect', { url: device.base, autoDetect: false });
  const countCatalog = () => device.requests.filter(r => r === 'GET /object_info').length;
  const before = countCatalog();
  await f.call('run_workflow', {
    workflowJson: seedGraph, mode: 'async', idempotencyKey: 'qualified-seed-zero',
    batchCount: 2, params: { '4.seed': 0 },
  });
  assert.equal(countCatalog() - before, 1);
  assert.deepEqual(device.posts.map(p => p.prompt[4].inputs.seed), [0, 0]);

  const increment = await f.call('run_workflow', {
    workflowJson: seedGraph, mode: 'async', idempotencyKey: 'increment-alias-priority',
    batchCount: 2, params: { seed: 24, '4.seed': 24 }, seedStrategy: 'increment',
  });
  assert.deepEqual(device.posts.map(p => p.prompt[4].inputs.seed), [0, 0, 24, 25]);
  const { job: incrementedJob } = await f.call('get_job', { jobId: increment.jobs[1].id });
  assert.equal(incrementedJob.paramsUsed.seed, 25);
  assert.equal(incrementedJob.paramsUsed['4.seed'], 25, 'qualified readback agrees with the replayable Seed');


  await f.call('run_workflow', {
    workflowJson: seedGraph, mode: 'async', idempotencyKey: 'sweep-alias-priority',
    params: { seed: 24, '4.seed': 24 }, paramOverrides: [{ seed: 0 }, { '4.seed': 3 }],
  });
  assert.deepEqual(device.posts.map(p => p.prompt[4].inputs.seed), [0, 0, 24, 25, 0, 3]);
});

test('MCP does not switch the active device if the settings write fails', { timeout: 15000 }, async t => {
  const old = await mock(), newer = await mock();
  t.after(async () => { await old.stop(); await newer.stop(); });
  const f = await setup(t);
  await f.start();
  await f.call('connect', { url: old.base, autoDetect: false });
  await writeFile(path.join(f.dataDir, 'store.json'), '{ invalid JSON');
  const failed = await f.raw('connect', { url: newer.base, autoDetect: false });
  assert.equal(failed.isError, true);
  const failedSave = await f.raw('ui_settings_action', { action: 'save', settings: { comfyUrl: newer.base } });
  assert.equal(failedSave.isError, true);
  assert.equal((await f.call('system_info')).url, old.base);
  assert.deepEqual(newer.requests, ['GET /system_stats'], 'only the read-only candidate probe reached the new device');
  assert.equal(newer.wsCount, 0);
});

test('a newer explicit connect beats startup discovery without stranding persisted batches', { timeout: 15000 }, async t => {
  const device = await mock({ objectInfo: catalog });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const slow = createServer(async (_req, res) => {
    entered.resolve();
    await release.promise;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ system: { os: 'past-device' }, devices: [] }));
  });
  await new Promise(resolve => slow.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    release.resolve();
    slow.closeAllConnections();
    await new Promise(resolve => slow.close(resolve));
    await device.stop();
  });
  const f = await setup(t, { AGY_COMFYUI_PREFLIGHT: '0', COMFYUI_URL: 'http://127.0.0.1:' + slow.address().port });
  const folder = path.join(f.dataDir, 'managed-batches');
  const batchId = 'batch_' + '1'.repeat(32), jobId = 'job_' + '1'.repeat(32), scope = 'saved-studio';
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, batchId + '.json'), JSON.stringify({
    id: batchId, scope, title: 'Persisted work', endpoint: device.base,
    createdAt: new Date().toISOString(), paused: false, canceled: false,
    entries: [{ jobId, plan: {
      prompt: smoke, studioScope: scope, endpoint: device.base, reservedJobId: jobId,
      mode: 'async', workflowName: 'Persisted work', noticePlan: null,
    } }],
  }));
  await f.start();
  await entered.promise;
  try { assert.equal((await f.call('connect', { url: device.base, autoDetect: false })).url, device.base); }
  finally { release.resolve(); }
  await until(() => device.posts.length === 1, 4500);
  assert.equal((await f.call('get_settings')).settings.comfyUrl, device.base);
  assert.equal(device.posts[0].prompt[1].inputs.width, 128);
});

test('stdio resolves exact dynamic branch choices without reading siblings or posting a prompt', { timeout: 15000 }, async t => {
  const mode = codec => ({key:'format.with.dots', inputs:{optional:{codec}}});
  const schema = { MediaWriter:{input:{required:{
    format:['COMFY_DYNAMICCOMBO_V3',{options:[
      mode(['COMBO',{options:['a1','a2','b1','a3']}]),
      {key:'other',inputs:{required:{codec:[['sibling-only']]}}},
    ]}],
    quality:['INT'],
  }}} };
  const dev = await mock({objectInfo:schema});
  t.after(() => dev.stop());
  const f = await setup(t); await f.start();
  await f.call('connect', {url:dev.base, autoDetect:false});
  const exact = await f.call('list_nodes', {nodeType:'MediaWriter', maxChoices:1});
  const branch = exact.MediaWriter.input.required.format[1].options[0];
  assert.deepEqual(branch.inputs.optional.codec[1].options,['a1']);
  assert.deepEqual(exact.choicesTruncated,{format:2});
  const path = ['format','format.with.dots','codec'];
  assert.deepEqual(exact.nestedChoicesTruncated,[{path,total:4}]);
  const page = async (path, extra={}) => f.call('list_nodes',{nodeType:'MediaWriter',choicePage:{path,...extra}});
  const out = await page(path,{search:'A', limit:2});
  assert.equal(out.comfyUrl,dev.base);
  const {revision,...choicePage}=out.choicePage;
  assert.match(revision,/^[a-f0-9]{64}$/);
  assert.deepEqual(choicePage,{path,kind:'enum',total:4,matched:3,offset:0,limit:2,items:['a1','a2'],omittedCount:0,nextOffset:2});
  assert.deepEqual((await page(path,{search:'a',offset:2,limit:2,expectedRevision:revision})).choicePage.items,['a3']);
  assert.deepEqual((await page(['format'],{offset:1})).choicePage.items,['other']);
  assert.deepEqual((await page(['format','other','codec'])).choicePage.items,['sibling-only']);
  assert.deepEqual((await page(path,{search:'not-in-list'})).choicePage.items,[]);
  for(const [args,code] of [
    [{choicePage:{path}},'NODE_TYPE_REQUIRED'],
    [{nodeType:'MediaWriter',choicePage:{path:['format','other']}},'INVALID_CHOICE_PATH'],
    [{nodeType:'MediaWriter',choicePage:{path:['quality']}},'CHOICE_LIST_UNAVAILABLE'],
    [{nodeType:'MediaWriter',choicePage:{path:['format','unavailable','codec']}},'CHOICE_LIST_UNAVAILABLE'],
  ]) {
    const result=await f.raw('list_nodes',args);
    assert.equal(result.isError,true); assert.equal(f.unpack(result).code,code);
  }
  assert.equal(dev.posts.length,0);
  assert.ok(!dev.requests.includes('GET /object_info'), 'exact query never needs the complete catalog');
});
