import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const entry = process.env.AGY_FRESH25_MCP_ENTRY ?? join(root, 'dist/mcp-server.mjs');
const unpack = result => result.structuredContent ?? JSON.parse(result.content[0].text);

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'agy-fresh25-diagnostics-'));
  const requested = [];
  const state = { features: {}, embeddings: [], extensions: [] };
  let apiOnly = false;
  const server = createServer((req, res) => {
    requested.push([req.method, req.url]);
    const route = req.url.replace(/^\/api\//, '/').slice(1);
    const data = route === 'queue' ? { queue_running: [], queue_pending: [] } :
      route === 'system_stats' ? { system: { os: 'test' }, devices: [] } : state[route];
    const isDiagnostic = Object.hasOwn(state, route);
    const status = !data || data instanceof Error || apiOnly && isDiagnostic && !req.url.startsWith('/api/') ?
      data instanceof Error && !(apiOnly && !req.url.startsWith('/api/')) ? 503 : 404 : 200;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status === 200 ? data : { message: 'irrelevant-device-error' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const device = 'http://127.0.0.1:' + server.address().port;
  const client = new Client({ name: 'r25-diagnostics', version: '1' });
  t.after(async () => {
    await client.close().catch(() => {});
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, args: [entry], stderr: 'ignore',
    env: { ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: join(home, 'legacy'),
      AGY_COMFYUI_DATA_DIR: join(home, 'native'), AGY_COMFYUI_PREFLIGHT: '1', AGY_COMFYUI_NO_POINTER: '1' },
  }));
  const call = (name, args) => client.callTool({ name: 'comfyui_' + name, arguments: args }, undefined, { timeout: 7000 });
  assert.ok(!(await call('connect', { url: device, autoDetect: false })).isError);
  async function info(extra) {
    const result = await call('system_info', { expectedComfyUrl: device, ...extra });
    assert.ok(!result.isError, result.content[0]?.text);
    return { result, payload: unpack(result) };
  }
  return { state, info, requested, mountOptionalUnderApi: () => { apiOnly = true; } };
}

const all = { includeEmbeddings: true, includeExtensions: true };

test('stdio optional diagnostics separate confirmed empty lists, malformed replies, and unavailable routes', { timeout: 15000 }, async t => {
  const { state, info, requested, mountOptionalUnderApi } = await setup(t);
  const defaultRead = (await info()).payload;
  assert.equal(defaultRead.embeddings, undefined);
  assert.ok(!requested.some(([, path]) => /embeddings|extensions/.test(path)));
  state.features = ['not-an-object'];
  state.embeddings = new Error('offline');
  state.extensions = [{ invalid: 1 }];
  const bad = (await info(all)).payload;
  assert.equal(bad.queue.pendingCount, 0);
  assert.equal(bad.embeddings, undefined, 'HTTP failure cannot be reported as an empty inventory');
  assert.equal(Array.isArray(bad.features), false, 'an invalid feature response must not be projected');
  assert.deepEqual(defaultRead.diagnosticReadbacks, { features: { status: 'available' } });
  assert.deepEqual(bad.diagnosticReadbacks, {
    features: { status: 'unavailable', reason: 'invalid_response' },
    embeddings: { status: 'unavailable', reason: 'http_error', statusCode: 503 },
    extensions: { status: 'unavailable', reason: 'invalid_response' },
  });
  for (const key of ['features', 'embeddings', 'extensions']) assert.equal(bad[key], undefined);
  state.features = { core: true };
  state.embeddings = [];
  state.extensions = ['extensions/core.js'];
  mountOptionalUnderApi();
  const read = (await info(all)).payload;
  assert.deepEqual(read.features, { core: true });
  assert.deepEqual(read.embeddings, []);
  assert.deepEqual(read.extensions, ['extensions/core.js']);
  assert.deepEqual(read.diagnosticReadbacks, {
    features: { status: 'available' },
    embeddings: { status: 'available', total: 0, returned: 0 },
    extensions: { status: 'available', total: 1, returned: 1 },
  });
  assert.ok(requested.some(([, path]) => path === '/api/embeddings'));
  assert.ok(requested.every(([method]) => method === 'GET'));
});

test('stdio diagnostic readbacks are byte- and count-bounded without inventing shortened names', { timeout: 15000 }, async t => {
  const { state, info } = await setup(t);
  state.features = { tooLargeForTool: 'a'.repeat(40 * 1024) };
  const oversizeName = '过'.repeat(9000);
  state.embeddings = [oversizeName, 'exact.safetensors', ...Array.from({length: 300}, (_, i) => i + '.safetensors')];
  state.extensions = Array.from({length: 80}, (_, i) => '名'.repeat(600) + i + '.js');
  const { payload, result } = await info(all);
  assert.equal(Object.hasOwn(payload, 'features'), false, 'oversized feature records are not projected');
  assert.deepEqual(payload.diagnosticReadbacks.features, { status: 'unavailable', reason: 'output_budget' });
  assert.equal(payload.embeddings[0], 'exact.safetensors');
  assert.equal(payload.embeddings.length, 200);
  assert.deepEqual(payload.diagnosticReadbacks.embeddings, { status: 'available', total: 302, returned: 200, truncated: true });
  assert.equal(payload.diagnosticReadbacks.extensions.truncated, true);
  assert.ok(payload.extensions.length > 0 && payload.extensions.length < state.extensions.length);
  for (const name of payload.extensions) assert.ok(state.extensions.includes(name));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 80 * 1024);
  state.features = { beyondWireRead: 'a'.repeat(2 * 1024 * 1024) };
  state.embeddings = [oversizeName];
  const limit = (await info(all)).payload;
  assert.deepEqual(limit.diagnosticReadbacks.features, { status: 'unavailable', reason: 'response_too_large' });
  assert.deepEqual(limit.diagnosticReadbacks.embeddings, { status: 'available', total: 1, returned: 0, truncated: true });
  assert.deepEqual(limit.embeddings, [], 'an oversize item is not a confirmed empty list');
});
