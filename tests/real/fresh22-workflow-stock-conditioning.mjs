/** Optional: node tests/real/fresh22-workflow-stock-conditioning.mjs http://127.0.0.1:PORT [bundle] */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const url = new URL(process.argv[2]);
assert.equal(url.href, 'http://127.0.0.1:' + url.port + '/');
const bundle = resolve(process.argv[3] ?? fileURLToPath(new URL('../..', import.meta.url)));
const home = await mkdtemp(join(tmpdir(), 'agy-fresh22-workflow-'));
const client = new Client({ name: 'fresh22-stock-conditioning', version: '1' });
async function get(route) {
  const response = await fetch(new URL(route, url), { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.equal(response.ok, true, route + ' returned ' + response.status);
  return response;
}
const json = async route => (await get(route)).json();
const node = (class_type, inputs) => ({ class_type, inputs });
const families = {
  CLIPTextEncodeSD3: ['clip_l', 'clip_g', 't5xxl'],
  CLIPTextEncodeHiDream: ['clip_l', 'clip_g', 't5xxl', 'llama'],
  CLIPTextEncodeHunyuanDiT: ['bert', 'mt5xl'],
  CLIPTextEncodeKandinsky5: ['clip_l', 'qwen25_7b'],
  CLIPTextEncodeLumina2: ['user_prompt'],
  CLIPTextEncodePixArtAlpha: ['text'],
};
const graph = {
  1: node('CLIPTextEncodeSD3', { clip_l: 'l', clip_g: 'g', t5xxl: 't5', empty_padding: 'none' }),
  2: node('CLIPTextEncodeSD3', { clip_l: 'nl', clip_g: 'ng', t5xxl: 'nt5', empty_padding: 'none' }),
  3: node('KSampler', { positive: ['1', 0], negative: ['2', 0], seed: 7 }),
  4: node('VAEDecode', { samples: ['3', 0] }),
  5: node('SaveImage', { images: ['4', 0], filename_prefix: 'fresh22/conditioning' }),
};
try {
  const stats = await json('/system_stats');
  assert.ok(stats.devices.some(d => d.type === 'cpu'), 'Only exercise an isolated CPU backend.');
  assert.deepEqual(await json('/queue'), { queue_running: [], queue_pending: [] });
  const before = Object.keys(await json('/history')).sort();
  for (const [classType, fields] of Object.entries(families)) {
    const metadata = (await json('/object_info/' + classType))[classType];
    assert.equal(metadata.output[0], 'CONDITIONING', classType);
    for (const field of fields) assert.equal(metadata.input.required[field]?.[0], 'STRING', classType + '.' + field);
  }

  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: bundle, args: [join(bundle, 'dist/mcp-server.mjs')],
    env: { ...process.env, HOME: home, USERPROFILE: home, AGY_COMFYUI_NATIVE_HOST: '1', AGY_COMFYUI_NO_POINTER: '1',
      AGY_COMFYUI_PREFLIGHT: '1', AGY_COMFYUI_DATA_DIR: join(home, 'scoped'), AGY_COMFY_HOME: join(home, 'native') },
  }));
  const call = async (name, args) => {
    const response = await client.callTool({ name: 'comfyui_' + name, arguments: args,
      _meta: { 'antigravity.google/root_conversation_id': 'fresh22-workflow-real-native' } }, undefined, { timeout: 30_000 });
    assert.notEqual(response.isError, true, name + ': ' + response.content[0]?.text);
    return response.structuredContent ?? JSON.parse(response.content[0].text);
  };
  await call('connect', { url: url.origin, autoDetect: false });
  const { workflow } = await call('import_workflow', { name: 'Stock SD3 prompt readback', workflowJson: graph, autoValidate: false });
  const pin = { workflowId: workflow.id, expectedWorkflowUpdatedAt: workflow.updatedAt };
  const { parameterPage } = await call('get_workflow', { ...pin, parameterView: { limit: 24 } });
  for (const field of families.CLIPTextEncodeSD3) {
    assert.equal(parameterPage.items.find(row => row.key === 'positive_' + field)?.nodeId, '1');
    assert.equal(parameterPage.items.find(row => row.key === 'negative_' + field)?.nodeId, '2');
  }
  const plan = await call('validate_workflow', { ...pin, expectedComfyUrl: url.origin,
    params: { negative_clip_g: 'new negative g' }, includePlan: true });
  assert.equal(plan.staticValid, true);
  assert.equal(plan.executionPlan.catalogState, 'available');
  assert.deepEqual(plan.executionPlan.parameterEffects?.changedNodeIds, ['2']);
  assert.equal(plan.executionPlan.parameterEffects?.changedInputCount, 1);
  assert.equal(plan.valid, false, 'Graph intentionally lacks a checkpoint and the validation must not authorize it');
  const ambiguous = await call('validate_workflow', { ...pin, expectedComfyUrl: url.origin,
    params: { prompt: 'ambiguous' }, includePlan: true });
  assert.equal(ambiguous.staticValid, false);
  assert.equal(ambiguous.issues[0]?.code, 'INVALID_OVERRIDE');
  assert.deepEqual((await call('get_workflow', { ...pin, includePromptGraph: true })).apiPrompt, graph);
  assert.deepEqual(Object.keys(await json('/history')).sort(), before);

  // Independently verify that this real backend and stdio transport can run a
  // model-free workflow; do not mislabel it as SD3 inference.
  const modelFree = {
    1: node('EmptyImage', { width: 20, height: 12, batch_size: 1, color: 0x284668 }),
    2: node('SaveImage', { images: ['1', 0], filename_prefix: 'fresh22/cpu' }),
  };
  const { job } = await call('run_workflow', { workflowJson: modelFree, expectedComfyUrl: url.origin,
    params: { width: 24 }, mode: 'async', idempotencyKey: 'fresh22-workflow-cpu-png' });
  assert.equal((await call('wait_job', { jobId: job.id, timeoutSec: 20 })).job.status, 'completed');
  const history = await json('/history');
  assert.deepEqual(Object.keys(history).sort(), [...before, job.promptId].sort());
  assert.deepEqual(history[job.promptId].prompt[2], { ...modelFree, 1: node('EmptyImage', { ...modelFree[1].inputs, width: 24 }) });
  const [{ filename, subfolder, type }] = history[job.promptId].outputs[2].images;
  const png = Buffer.from(await (await get('/view?' + new URLSearchParams({ filename, subfolder, type }))).arrayBuffer());
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [24, 12]);
  assert.deepEqual(await json('/queue'), { queue_running: [], queue_pending: [] });
  console.log(JSON.stringify({ cpuComfyVersion: stats.system.comfyui_version, catalogFamilies: Object.keys(families).length,
    sd3PromptFields: 6, changedNode: '2', ambiguousAliasRejected: true, previewSubmitted: false,
    modelFreeResult: '24x12 PNG', historyJobsAdded: 1 }));
} finally {
  await client.close().catch(() => {});
  await rm(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
}
