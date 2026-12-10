import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { descriptor, mock } from './scoped/engine/mock.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const graph = JSON.parse(await readFile(join(root, 'examples/01-local-smoke.api.json'), 'utf8'));
const objectInfo = {
  EmptyImage: { python_module: 'nodes', input: {required: {width: ['INT'],height: ['INT'],batch_size: ['INT'],color: ['INT']}}, output: ['IMAGE'] },
  SaveImage: { python_module: 'nodes', input: {required: {images: ['IMAGE'], filename_prefix: ['STRING']}}, output: [], output_node: true },
};
const unpack = r => r.structuredContent ?? JSON.parse(r.content[0].text);

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'agy-fresh23-mcp-'));
  const client = new Client({ name: 'fresh23 MCP stdio', version: '1' });
  t.after(async () => {
    await client.close().catch(() => {});
    await rm(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
  });
  const transport = new StdioClientTransport({
    command: process.execPath, cwd: root,
    args: [process.env.AGY_FRESH23_MCP_ENTRY ?? join(root, 'dist/mcp-server.mjs')], stderr: 'pipe',
    env: { ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: join(home, 'legacy'),
      AGY_COMFYUI_DATA_DIR: join(home, 'active'), AGY_COMFYUI_NATIVE_HOST: '1',
      AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_PREFLIGHT: '1' },
  });
  transport.stderr?.resume();
  await client.connect(transport);
  const raw = (name, args, options = {}) => client.callTool({ name: 'comfyui_' + name, arguments: args,
    _meta: { 'antigravity.google/root_conversation_id': 'fresh23-owner' } }, undefined, { timeout: 6000, ...options });
  const call = async (...args) => {
    const r = await raw(...args);
    assert.equal(!!r.isError, false, r.content[0]?.text);
    return unpack(r);
  };
  return { call, raw };
}
async function httpDevice(t) {
  const writes = [];
  let onStats, respond = res => res.writeHead(200).end();
  const srv = createServer(async (req, res) => {
    if (req.url === '/system_stats') {
      if (onStats) await onStats(req, res);
      if (!res.destroyed) res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ system: { os: 'test', comfyui_version: 'fixture' }, devices: [] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/free') {
      const body = [];
      for await (const bytes of req) body.push(bytes);
      writes.push(JSON.parse(Buffer.concat(body)));
      respond(res);
      return;
    }
    res.writeHead(404).end();
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => new Promise(resolve => { srv.close(resolve); srv.closeAllConnections(); }));
  return { base: 'http://127.0.0.1:' + srv.address().port, writes,
    setStats: cb => onStats = cb, setReply: cb => respond = cb };
}

test('memory controls do not treat an unrelated HTML or text 200 as a successful request', { timeout: 12000 }, async t => {
  const { call, raw } = await fixture(t);
  const device = await httpDevice(t);
  await call('connect', { url: device.base, autoDetect: false });
  const control = (action, expectedComfyUrl = device.base) => raw('control', { action, expectedComfyUrl });
  const stale = await control('free_vram', 'http://127.0.0.1:1');
  assert.equal(unpack(stale).code, 'COMFY_ENDPOINT_MISMATCH');
  assert.deepEqual(device.writes, []);
  device.setReply(res => res.writeHead(200, { 'content-type': 'text/html' }).end('<html>PROXY_AUTH</html>'));
  const proxy = await control('free_vram');
  assert.equal(proxy.isError, true);
  assert.equal(unpack(proxy).receipt.requestStatus, 'unconfirmed');
  assert.equal(unpack(proxy).receipt.reason, 'unexpected_ack');
  assert.equal(unpack(proxy).receipt.verificationStatus, 'not_checked');
  assert.doesNotMatch(proxy.content[0].text, /PROXY_AUTH/);
  device.setReply(res => res.writeHead(200, { 'content-type': 'text/plain' }).end('not a ComfyUI reply'));
  const badUi = await raw('ui_job_action', { action: 'free_memory_only', expectedComfyUrl: device.base });
  assert.equal(badUi.isError, true);
  assert.equal(unpack(badUi).receipt.requestStatus, 'unconfirmed');
  device.setReply(res => res.writeHead(403).end());
  assert.equal(unpack(await control('unload_models')).receipt.requestStatus, 'rejected');
  device.setReply(res => res.writeHead(503).end());
  assert.equal(unpack(await control('unload_models')).receipt.requestStatus, 'unconfirmed');
  device.setReply(res => res.writeHead(200).end()); // official, empty acknowledgment
  const accepted = await control('unload_models');
  assert.equal(!!accepted.isError, false);
  assert.deepEqual(unpack(accepted).receipt, { requestStatus: 'acknowledged', reason: 'device_ack', httpStatus: 200,
    verificationStatus: 'not_checked' });
  assert.equal(unpack(accepted).comfyUrl, device.base);
  assert.deepEqual(device.writes, [
    { unload_models: true, free_memory: true },
    { unload_models: false, free_memory: true },
    { unload_models: true, free_memory: false },
    { unload_models: true, free_memory: false },
    { unload_models: true, free_memory: false },
  ]);
});

test('withdrawing the MCP control closes a held read-only route probe and never enters /free', { timeout: 12000 }, async t => {
  const { call, raw } = await fixture(t);
  const device = await httpDevice(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), closed = Promise.withResolvers();
  t.after(release.resolve);
  device.setStats(async (_req, res) => {
    res.once('close', closed.resolve);
    entered.resolve();
    await release.promise;
  });
  // Settings select without first negotiating the write route via connect.
  await call('ui_settings_action', { action: 'save', settings: { comfyUrl: device.base } });
  const ctl = new AbortController();
  const pending = raw('control', { action: 'free_vram', expectedComfyUrl: device.base }, { signal: ctl.signal });
  void pending.catch(() => {});
  await entered.promise;
  ctl.abort(new Error('withdraw memory request'));
  await assert.rejects(pending, /withdraw memory request/);
  try {
    const timeout = AbortSignal.timeout(1800);
    await Promise.race([closed.promise, new Promise((_, reject) => {
      timeout.addEventListener('abort', () => reject(Error('withdrawal did not close the read-only route probe')), { once: true });
    })]);
  } finally { release.resolve(); }
  assert.deepEqual(device.writes, []);
});

test('combined output catalog does not return a hidden descriptor when inline media overlaps a hide', { timeout: 14000 }, async t => {
  const { call, raw } = await fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const device = await mock({ objectInfo, async onView(_req, _res, url) {
    if (url.searchParams.get('filename') === 'hidden-during-read.png') {
      entered.resolve();
      await release.promise;
    }
  } });
  t.after(async () => { release.resolve(); await device.stop(); });
  const { sessionKey } = await call('open_session');
  await call('connect', { sessionKey, url: device.base });
  const { workflow } = await call('import_workflow', { sessionKey, name: 'Archived output catalog', graph });
  const run = await call('run_workflow', { sessionKey, workflowId: workflow.id, mode: 'async' });
  device.finish(run.job.promptId, { outputs: { 2: { images: [descriptor('hidden-during-read.png')] } } });
  assert.equal((await call('wait_job', { sessionKey, jobId: run.job.id, timeoutMs: 5000 })).job.status, 'succeeded');
  await call('restore_legacy', { sessionKey, confirm: true });
  const request = { jobId: run.job.id, includeImage: true };
  const metadata = await call('get_outputs', { ...request, includeImage: false });
  assert.equal(metadata.outputs.length, 1);
  const pending = raw('get_outputs', request);
  void pending.catch(() => {});
  try {
    await entered.promise;
    const hidden = await call('forget_asset', { jobId: run.job.id, outputId: metadata.outputs[0].outputId, confirm: true });
    assert.equal(hidden.forgotten, true);
  } finally { release.resolve(); }
  const stale = await pending;
  assert.equal(stale.isError, true);
  assert.equal(unpack(stale).code, 'OUTPUT_CATALOG_CHANGED');
  assert.doesNotMatch(JSON.stringify(stale), /hidden-during-read\.png/);
  assert.equal(stale.content.some(x => x.type === 'image'), false);
  const fresh = await call('get_outputs', request);
  assert.equal(fresh.total, 0);
  assert.deepEqual(fresh.outputs, []);
  assert.equal(device.posts.length, 1);
});
