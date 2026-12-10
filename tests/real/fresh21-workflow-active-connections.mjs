/** Optional: node tests/real/fresh21-workflow-active-connections.mjs http://127.0.0.1:PORT [bundle] */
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
const home = await mkdtemp(join(tmpdir(), 'agy-fresh21-real-'));
const client = new Client({ name: 'fresh21-active-connection', version: '1' });
async function get(route) {
  const response = await fetch(new URL(route, url), { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.equal(response.ok, true, route + ' returned ' + response.status);
  return response;
}
const json = async route => (await get(route)).json();
const graph = {
  1: { class_type: 'EmptyImage', inputs: { width: 32, height: 32, batch_size: 2, color: 0x284668 } },
  2: { class_type: 'CreateVideo', inputs: { images: ['1', 0], fps: 3 } },
  3: { class_type: 'PrimitiveFloat', inputs: { value: 19 } },
  4: { class_type: 'SaveVideo', inputs: {
    video: ['2', 0], filename_prefix: 'fresh21/active-connection', format: 'mp4', 'format.codec': 'h264',
    'format.codec.encoding': 're-encode', 'format.codec.encoding.crf': ['3', 0],
  } },
  5: { class_type: 'PrimitiveFloat', inputs: { value: 30 } },
};
try {
  const stats = await json('/system_stats');
  assert.ok(stats.devices.some(d => d.type === 'cpu'), 'Only exercise an isolated CPU backend.');
  assert.deepEqual(await json('/queue'), { queue_running: [], queue_pending: [] });
  const before = Object.keys(await json('/history')).sort();
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: bundle, args: [join(bundle, 'dist/mcp-server.mjs')],
    env: { ...process.env, HOME: home, USERPROFILE: home, AGY_COMFYUI_NATIVE_HOST: '1', AGY_COMFYUI_NO_POINTER: '1',
      AGY_COMFYUI_PREFLIGHT: '1', AGY_COMFYUI_DATA_DIR: join(home, 'scoped'), AGY_COMFY_HOME: join(home, 'native') },
  }));
  const call = async (name, args) => {
    const response = await client.callTool({ name: 'comfyui_' + name, arguments: args,
      _meta: { 'antigravity.google/root_conversation_id': 'fresh21-real-native' } }, undefined, { timeout: 30000 });
    assert.notEqual(response.isError, true, name + ': ' + response.content[0]?.text);
    return response.structuredContent ?? JSON.parse(response.content[0].text);
  };
  const graphFor = workflowId => call('get_workflow', { workflowId, includePromptGraph: true, liveChoices: false });
  await call('connect', { url: url.origin, autoDetect: false });
  const { workflow: source } = await call('import_workflow', { name: 'Stock linked video', workflowJson: graph, autoValidate: false });
  const pin = { workflowId: source.id, expectedWorkflowUpdatedAt: source.updatedAt };
  const target = { targetNodeId: '4', inputName: 'format.codec.encoding.crf' };
  const { connectionView } = await call('get_workflow', { ...pin, connectionView: { ...target, limit: 1 } });
  assert.equal(connectionView.target.declaration, 'concrete', JSON.stringify(connectionView.target));
  assert.deepEqual(connectionView.target.current, { state: 'linked', sourceNodeId: '3', sourceSlot: 0 });
  const page = await call('get_workflow', { ...pin, connectionView: {
    ...target, limit: 1, offset: connectionView.nextOffset, expectedRevision: connectionView.revision,
  } });
  assert.deepEqual(page.connectionView.items, [{ nodeId: '5', slot: 0, type: 'FLOAT' }]);
  assert.equal(page.connectionView.authorizesExecution, false);
  const { edgePreview } = await call('get_workflow', { ...pin, connectionView: {
    ...target, expectedRevision: connectionView.revision, proposedSource: { nodeId: '5', slot: 0 },
  } });
  assert.equal(edgePreview.validation.localPolicy.status, 'no_errors_found');
  assert.equal(edgePreview.saveAsNew.status, 'eligible');
  const { workflow: variant, submitted, authorizesExecution } = await call('import_workflow', { edgeVariant: {
    ...target, sourceWorkflowId: source.id, expectedSourceUpdatedAt: source.updatedAt, sourceNodeId: '5', sourceSlot: 0,
    expectedConnectionRevision: connectionView.revision, proof: edgePreview.saveAsNew.proof,
    destinationWorkflowId: 'fresh21-video-draft', destinationName: 'Stock repaired video', confirm: true,
  } });
  assert.equal(submitted, false);
  assert.equal(authorizesExecution, false);
  assert.deepEqual(Object.keys(await json('/history')).sort(), before);
  assert.deepEqual((await graphFor(source.id)).apiPrompt, graph);
  const expected = { ...graph, 4: { ...graph[4], inputs: { ...graph[4].inputs, [target.inputName]: ['5', 0] } } };
  assert.deepEqual((await graphFor(variant.id)).apiPrompt, expected);
  const run = { workflowId: variant.id, expectedWorkflowUpdatedAt: variant.updatedAt, expectedComfyUrl: url.origin };
  const plan = await call('validate_workflow', { ...run, includePlan: true });
  assert.equal(plan.valid, true, JSON.stringify(plan));
  const { job } = await call('run_workflow', { ...run, mode: 'async', idempotencyKey: 'fresh21-execute-variant' });
  assert.equal((await call('wait_job', { jobId: job.id, timeoutSec: 20 })).job.status, 'completed');
  const history = await json('/history');
  assert.deepEqual(Object.keys(history).sort(), [...before, job.promptId].sort());
  assert.deepEqual(history[job.promptId].prompt[2], expected);
  const media = Object.values(history[job.promptId].outputs['4']).flat().filter(row =>
    row && typeof row.filename === 'string' && row.filename.endsWith('.mp4'));
  assert.equal(media.length, 1);
  const {filename,subfolder,type} = media[0];
  assert.match(filename, /\.mp4$/i);
  const bytes = Buffer.from(await (await get('/view?' + new URLSearchParams({ filename, subfolder, type }))).arrayBuffer());
  assert.equal(bytes.subarray(4, 8).toString('ascii'), 'ftyp');
  assert.deepEqual(await json('/queue'), { queue_running: [], queue_pending: [] });
  console.log(JSON.stringify({ cpuComfyVersion: stats.system.comfyui_version, activePath: target.inputName,
    previewAndSaveDispatched: false, sourceUnchanged: true, exactWireEdge: ['5', 0],
    terminalStatus: 'completed', result: 'H.264 MP4', encodedBytes: bytes.length, historyJobsAdded: 1 }));
} finally {
  await client.close().catch(() => {});
  await rm(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
}
