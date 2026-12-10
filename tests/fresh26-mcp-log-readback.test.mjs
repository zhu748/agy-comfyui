import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('MCP stdio reports verified, fallback, bounded and unavailable ComfyUI device logs', { timeout: 16000 }, async t => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const home = await mkdtemp(join(tmpdir(), 'agy-fresh26-logs-'));
  const routes = new Map(), visited = [];
  const device = createServer((req, res) => {
    visited.push([req.method, req.url]);
    const route = req.url.replace(/^\/api\//, '/');
    const [status, type, body] = route === '/queue' ? [200, 'application/json', JSON.stringify({queue_running: [], queue_pending: []})] :
      route === '/system_stats' ? [200, 'application/json', JSON.stringify({system: {os: 'fixture'}, devices: []})] :
      routes.get(route) ?? [404, 'application/json', '{}'];
    res.writeHead(status, {'content-type': type});
    res.end(body);
  });
  const json = (path, body) => routes.set(path, [200, 'application/json', JSON.stringify(body)]);
  await new Promise(resolve => device.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + device.address().port;
  const client = new Client({ name: 'fresh26-device-logs', version: '1' });
  t.after(async () => {
    await client.close().catch(() => {});
    device.closeAllConnections();
    await new Promise(resolve => device.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root,
    args: [process.env.AGY_FRESH26_MCP_ENTRY ?? join(root, 'dist/mcp-server.mjs')], stderr: 'ignore',
    env: { ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: join(home, 'legacy'),
      AGY_COMFYUI_DATA_DIR: join(home, 'native'), AGY_COMFYUI_PREFLIGHT: '1', AGY_COMFYUI_NO_POINTER: '1' },
  }));
  const call = async (name, args) => {
    const r = await client.callTool({ name: 'comfyui_' + name, arguments: args }, undefined, { timeout: 5000 });
    assert.ok(!r.isError, r.content[0]?.text);
    return r.structuredContent ?? JSON.parse(r.content[0].text);
  };
  await call('connect', { url, autoDetect: false });
  const info = (includeLogs = true) => call('system_info', { includeLogs, expectedComfyUrl: url });
  assert.equal((await info(false)).logs, undefined);
  assert.ok(!visited.some(([, path]) => path.includes('logs')), 'log reads stay opt-in');

  const entry = { t: '2026-12-10T04:00:00', m: 'ready to run\n' };
  json('/internal/logs/raw', { entries: [entry], size: { cols: 120, rows: 40 } });
  let result = await info();
  assert.deepEqual(result.logs, { entries: [entry] });
  assert.deepEqual(result.diagnosticReadbacks.logs, { status: 'available', format: 'entries', total: 1, returned: 1 });
  json('/internal/logs/raw', { entries: [] });
  result = await info();
  assert.deepEqual(result.logs, { entries: [] });
  assert.deepEqual(result.diagnosticReadbacks.logs, { status: 'available', format: 'entries', total: 0, returned: 0 });

  json('/internal/logs/raw', { entries: [false], unrelated: 'never expose arbitrary JSON' });
  json('/internal/logs', 'stock legacy route\n');
  result = await info();
  assert.deepEqual(result.logs, { raw: 'stock legacy route\n' });
  assert.deepEqual(result.diagnosticReadbacks.logs, { status: 'available', format: 'text' });
  json('/internal/logs', '');
  assert.deepEqual((await info()).logs, { raw: '' }, 'legacy empty log is known empty, not missing');
  routes.delete('/internal/logs');
  routes.set('/logs', [200, 'text/plain; charset=utf-8', 'plain older route\n']);
  assert.deepEqual((await info()).logs, { raw: 'plain older route\n' });

  routes.set('/logs', [200, 'text/html', '<html>not ComfyUI logs</html>']);
  result = await info();
  assert.deepEqual(result.logs, { unavailable: true });
  assert.deepEqual(result.diagnosticReadbacks.logs, { status: 'unavailable', reason: 'invalid_response' });
  assert.doesNotMatch(JSON.stringify(result), /arbitrary JSON|<html>/);

  json('/internal/logs/raw', { entries: [entry, { ...entry, m: '长'.repeat(40000) }] });
  result = await info();
  assert.deepEqual(result.logs, { entries: [entry], truncated: true });
  assert.deepEqual(result.diagnosticReadbacks.logs, {
    status: 'available', format: 'entries', total: 2, returned: 1, truncated: true,
  });
  json('/internal/logs/raw', { entries: [{ ...entry, m: 'a'.repeat(2 * 1024 * 1024) }] });
  result = await info();
  assert.deepEqual(result.diagnosticReadbacks.logs, { status: 'unavailable', reason: 'response_too_large' });
  assert.ok(visited.every(([method]) => method === 'GET'));
});
