/** Optional: node tests/real/fresh19-scoped-ws-admission.mjs http://127.0.0.1:PORT [bundle] */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const url = new URL(process.argv[2]);
assert.equal(url.origin, 'http://127.0.0.1:' + url.port);
assert.equal(url.href, url.origin + '/');
assert.ok(url.port);
const root = path.resolve(process.argv[3] ?? fileURLToPath(new URL('../..', import.meta.url)));
const data = await mkdtemp(path.join(os.tmpdir(), 'agy-fresh19-real-scoped-'));
async function get(route) {
  const response = await fetch(new URL(route, url), { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.ok(response.ok, route + ' returned ' + response.status);
  return response.json();
}
const c = new Client({ name: 'fresh19-real-scoped', version: '1' });
try {
  const stats = await get('/system_stats');
  assert.ok(stats.devices.some(d => d.type === 'cpu'), 'Only exercise an isolated CPU backend.');
  assert.deepEqual(await get('/queue'), { queue_running: [], queue_pending: [] });
  const before = new Set(Object.keys(await get('/history')));
  const { mcpServers } = JSON.parse(await readFile(path.join(root, 'mcp_config.json'), 'utf8'));
  const args = mcpServers.comfyui.args.map(x => x.replaceAll('${PLUGIN_ROOT}', root));
  await c.connect(new StdioClientTransport({
    command: process.execPath, args,
    env: { ...process.env, AGY_COMFYUI_NATIVE_HOST: '', AGY_COMFYUI_NO_POINTER: '1',
      AGY_COMFYUI_PREFLIGHT: '1', AGY_COMFYUI_DATA_DIR: path.join(data, 'native'), AGY_COMFY_HOME: path.join(data, 'legacy') },
  }));
  async function raw(name, args) {
    return c.callTool({ name: 'comfyui_' + name, arguments: args });
  }
  async function ok(name, args) {
    const result = await raw(name, args);
    assert.ok(!result.isError, name + ': ' + result.content[0]?.text);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  }
  const { sessionKey } = await ok('open_session', {});
  const legacy = (name, args={}) => ok(name, { sessionKey, ...args });
  const { connection } = await legacy('connect', { url: url.origin });
  assert.equal(connection.connected, true);
  assert.equal(connection.baseUrl, url.origin);
  assert.ok(connection.clientId);
  const catalog = await legacy('list_nodes', { query: 'EmptyImage', limit: 1 });
  assert.equal(catalog.nodes[0], 'EmptyImage');
  const graph = JSON.parse(await readFile(path.join(root, 'examples/01-local-smoke.api.json'), 'utf8'));
  const { workflow } = await legacy('import_workflow', { name: 'round 19 scoped identity CPU', graph });
  assert.equal((await legacy('validate_workflow', { workflowId: workflow.id })).valid, true);
  const intent = { workflowId: workflow.id, idempotencyKey: 'single-real-cpu', mode: 'sync', timeoutMs: 12000 };
  const { job } = await legacy('run_workflow', intent);
  assert.equal(job.status, 'succeeded');
  const replay = await legacy('run_workflow', intent);
  assert.equal(replay.job.id, job.id);
  const { outputs } = await legacy('get_outputs', { jobId: job.id });
  assert.equal(outputs.length, 1);
  const media = await legacy('get_media', { jobId: job.id, outputId: outputs[0].id, limit: 16 });
  assert.equal(Buffer.from(media.data, 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const invalid = await raw('run_workflow', { sessionKey, ...intent, idempotencyKey: 'unknown-workflow', workflowId: 'missing' });
  assert.equal(invalid.isError, true);
  assert.equal((await legacy('find_submission', { idempotencyKey: 'unknown-workflow' })).found, false);
  const history = await get('/history');
  assert.deepEqual(Object.keys(history).filter(id => !before.has(id)), [job.promptId]);
  assert.equal(history[job.promptId].prompt[3].client_id, connection.clientId);
  assert.equal(history[job.promptId].prompt[3].agy_comfyui_job_id, job.id);
  assert.deepEqual(await get('/queue'), { queue_running: [], queue_pending: [] });
  console.log(JSON.stringify({ cpuComfyVersion: stats.system.comfyui_version, verifiedWelcome: true,
    calls: ['connect', 'list_nodes', 'import_workflow', 'validate_workflow', 'run_workflow', 'get_outputs', 'get_media', 'find_submission'],
    newHistoryJobs: 1, terminal: job.status, invalidRunReserved: false, mediaHeader: 'PNG', idleQueue: true }));
} finally {
  await c.close();
  await rm(data, { recursive: true, force: true });
}
