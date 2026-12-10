/** Optional: node tests/real/fresh20-scoped-selector-edges.mjs http://127.0.0.1:PORT [bundle] */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const url = new URL(process.argv[2]);
assert.ok(url.port);
assert.equal(url.href, 'http://127.0.0.1:' + url.port + '/');
const root = path.resolve(process.argv[3] ?? fileURLToPath(new URL('../..', import.meta.url)));
const data = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh20-real-scoped-'));
const client = new Client({ name: 'fresh20-scoped-selector-edges', version: '1' });
async function get(route) {
  const response = await fetch(new URL(route, url), { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.ok(response.ok, route + ' returned ' + response.status);
  return response.json();
}
function graph(crf) {
  return {
    1: { class_type: 'EmptyImage', inputs: { width: 32, height: 32, batch_size: 2, color: 0x284668 } },
    2: { class_type: 'CreateVideo', inputs: { images: ['1', 0], fps: 3 } },
    3: { class_type: 'PrimitiveFloat', inputs: { value: 19 } },
    4: { class_type: 'SaveVideo', inputs: {
      video: ['2', 0], filename_prefix: 'fresh20/scoped-selector', format: 'mp4', 'format.codec': 'h264',
      'format.codec.encoding': 're-encode', 'format.codec.encoding.crf': crf,
    } },
  };
}
try {
  const stats = await get('/system_stats');
  assert.ok(stats.devices.some(d => d.type === 'cpu'), 'Only exercise an isolated CPU backend.');
  assert.deepEqual(await get('/queue'), { queue_running: [], queue_pending: [] });
  const before = Object.keys(await get('/history')).sort();
  const { mcpServers } = JSON.parse(await readFile(path.join(root, 'mcp_config.json'), 'utf8'));
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: mcpServers.comfyui.args.map(x => x.replaceAll('${PLUGIN_ROOT}', root)),
    env: { ...process.env, AGY_COMFYUI_NATIVE_HOST: '', AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_PREFLIGHT: '1',
      AGY_COMFYUI_DATA_DIR: path.join(data, 'scoped'), AGY_COMFY_HOME: path.join(data, 'native') },
  }));
  let sessionKey;
  const raw = (name, args = {}) => client.callTool({ name: 'comfyui_' + name, arguments: { ...args, ...(sessionKey ? { sessionKey } : {}) } });
  const call = async (name, args) => {
    const value = await raw(name, args);
    assert.notEqual(value.isError, true, name + ': ' + value.content[0]?.text);
    return value.structuredContent ?? JSON.parse(value.content[0].text);
  };
  ({ sessionKey } = await call('open_session'));
  await call('connect', { url: url.origin });
  const { workflow: linked } = await call('import_workflow', { name: 'Linked H264 source', graph: graph(['3', 0]) });
  const { workflow: scalar } = await call('import_workflow', { name: 'Fixed H264 source', graph: graph(19) });
  const overrides = { '4.format.codec.encoding': 'auto' };
  const initial = await call('validate_workflow', { workflowId: linked.id });
  assert.equal(initial.valid, true, JSON.stringify(initial));
  const checks = await Promise.all([
    call('validate_workflow', { workflowId: linked.id, overrides }),
    call('validate_workflow', { workflowId: scalar.id, overrides }),
  ]);
  assert.equal(checks[0].valid, false, JSON.stringify(checks[0]));
  assert.match(checks[0].errors.join(' '), /format\.codec\.encoding\.crf.*未声明/);
  assert.equal(checks[1].valid, true, JSON.stringify(checks[1]));
  assert.equal((await raw('run_workflow', { workflowId: linked.id, overrides, idempotencyKey: 'linked-video' })).isError, true);
  assert.equal((await call('find_submission', { idempotencyKey: 'linked-video' })).found, false);
  assert.deepEqual(Object.keys(await get('/history')).sort(), before);
  const { job } = await call('run_workflow', { workflowId: scalar.id, overrides, idempotencyKey: 'scalar-video', mode: 'sync', timeoutMs: 25000 });
  assert.equal(job.status, 'succeeded', JSON.stringify(job));
  const history = await get('/history'), row = history[job.promptId];
  assert.deepEqual(Object.keys(history).sort(), [...before, job.promptId].sort());
  assert.deepEqual(row.prompt[2][4].inputs, {
    video: ['2', 0], filename_prefix: 'fresh20/scoped-selector', format: 'mp4', 'format.codec': 'h264', 'format.codec.encoding': 'auto',
  });
  const { outputs } = await call('get_outputs', { jobId: job.id });
  assert.equal(outputs.length, 1);
  assert.match(outputs[0].filename, /\.mp4$/);
  const media = await call('get_media', { jobId: job.id, outputId: outputs[0].id, limit: 262144 });
  const bytes = Buffer.from(media.data, 'base64');
  assert.equal(bytes.subarray(4, 8).toString('ascii'), 'ftyp');
  assert.deepEqual(await get('/queue'), { queue_running: [], queue_pending: [] });
  console.log(JSON.stringify({ cpuComfyVersion: stats.system.comfyui_version, originalLinkedValid: true,
    changedLinkedValidated: false, changedLinkedDispatched: false, scalarStatus: job.status,
    result: 'H.264 MP4', encodedBytes: bytes.length, historyJobsAdded: 1 }));
} finally {
  await client.close();
  await rm(data, { recursive: true, force: true });
}
