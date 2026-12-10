/** Optional: node tests/real/fresh21-scoped-owner-handoff.mjs http://127.0.0.1:PORT [bundle] */
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const device = new URL(process.argv[2]);
assert.match(device.href, /^http:\/\/127\.0\.0\.1:\d+\/$/);
const root = path.resolve(process.argv[3] ?? fileURLToPath(new URL('../..', import.meta.url)));
const sandbox = await mkdtemp(path.join(tmpdir(), 'agy-fresh21-real-owner-'));
const scopedHome = path.join(sandbox, 'scoped');
const descriptor = path.join(scopedHome, 'broker-v1.json');
const json = async p => JSON.parse(await readFile(p, 'utf8'));
const remote = async route => {
  const reply = await fetch(new URL(route, device), { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.ok(reply.ok, route + ' returned ' + reply.status);
  return reply.json();
};
const clients = [];
let sessionKey;
async function start(name) {
  const c = new Client({ name, version: '1' });
  clients.push(c);
  const { mcpServers } = await json(path.join(root, 'mcp_config.json'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: mcpServers.comfyui.args.map(x => x.replaceAll('${PLUGIN_ROOT}', root)),
    env: {
      ...process.env, HOME: sandbox, USERPROFILE: sandbox, AGY_COMFY_HOME: scopedHome,
      AGY_COMFYUI_DATA_DIR: path.join(sandbox, 'native'), AGY_COMFYUI_PREFLIGHT: '1',
      AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_NATIVE_HOST: '',
    },
  });
  await c.connect(transport);
  const call = async (key, args = {}) => {
    const r = await c.callTool({ name: 'comfyui_' + key, arguments: { ...args, ...(sessionKey ? { sessionKey } : {}) } });
    assert.notEqual(r.isError, true, r.content[0]?.text);
    return r.structuredContent ?? JSON.parse(r.content[0].text);
  };
  return { c, call, transport };
}
try {
  const stats = await remote('/system_stats');
  assert.ok(stats.devices.some(d => d.type === 'cpu'), 'requires an isolated CPU device');
  assert.deepEqual(await remote('/queue'), { queue_running: [], queue_pending: [] });
  const historyBefore = Object.keys(await remote('/history'));
  const owner = await start('fresh21-owner'), peer = await start('fresh21-peer');
  ({ sessionKey } = await owner.call('open_session'));
  await owner.call('connect', { url: device.origin });
  const old = await json(descriptor);
  assert.equal(old.pid, owner.transport.pid);
  const graph = await json(new URL('../../examples/01-local-smoke.api.json', import.meta.url));
  graph['2'].inputs.filename_prefix = 'fresh21/scoped-handoff';
  const { workflow } = await owner.call('import_workflow', { name: 'Scoped CPU handoff', graph });
  const args = { workflowId: workflow.id, idempotencyKey: 'fresh21-cpu-handoff' };
  const { job } = await owner.call('run_workflow', args);
  assert.equal((await peer.call('find_submission', { idempotencyKey: args.idempotencyKey })).job.id, job.id);
  assert.equal((await json(descriptor)).token, old.token, 'the peer did not elect a second writer');
  await owner.c.close();
  await assert.rejects(access(descriptor), { code: 'ENOENT' });
  await peer.call('connect', { url: device.origin });
  const replacement = await json(descriptor);
  assert.equal(replacement.pid, peer.transport.pid);
  assert.notEqual(replacement.token, old.token);
  const replay = await peer.call('run_workflow', args);
  assert.equal(replay.job.id, job.id);
  const { job: terminal } = await peer.call('wait_job', { jobId: job.id, timeoutMs: 20000 });
  assert.equal(terminal.status, 'succeeded');
  assert.equal(terminal.promptId, job.promptId);
  const { outputs } = await peer.call('get_outputs', { jobId: job.id });
  assert.equal(outputs.filter(x => x.kind === 'image').length, 1);
  const media = await peer.call('get_media', { jobId: job.id, outputId: outputs[0].id, limit: 256 * 1024 });
  const bytes = Buffer.from(media.data, 'base64');
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const history = await remote('/history');
  assert.deepEqual(Object.keys(history).sort(), [...historyBefore, job.promptId].sort());
  console.log(JSON.stringify({ cpuComfyVersion: stats.system.comfyui_version, changedCoordinator: true,
    sameJobAfterIdempotencyReplay: true, historyJobsAdded: 1, status: terminal.status, output: 'PNG', bytes: bytes.length }));
} finally {
  await Promise.allSettled(clients.map(c => c.close()));
  await rm(sandbox, { recursive: true, force: true });
}
