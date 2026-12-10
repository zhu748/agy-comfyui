import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ComfyClient } from '../src/comfyui/client.ts';
import { promptRoles } from '../src/workflows/conditioning.ts';
import { inspectWorkflow } from '../src/scoped/library/graph.ts';
import { mock } from './scoped/engine/mock.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundle = process.env.AGY_BUNDLE_DIR || root;
const node = (class_type, inputs = {}) => ({ class_type, inputs });

async function openMcp(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-r17-workflow-'));
  const client = new Client({ name: 'round17-workflow-evidence', version: '1' });
  t.after(async () => {
    await client.close();
    await rm(home, { force: true, recursive: true });
  });
  const args = process.env.AGY_WORKFLOW_SOURCE_TEST === '1'
    ? ['--import', 'tsx', path.join(root, 'src/mcp/server.ts')]
    : [path.join(bundle, 'dist/mcp-server.mjs')];
  await client.connect(new StdioClientTransport({
    command: process.execPath, args, cwd: root, stderr: 'pipe',
    env: { ...process.env, HOME: home, USERPROFILE: home,
      AGY_COMFY_HOME: path.join(home, 'legacy'), AGY_COMFYUI_DATA_DIR: path.join(home, 'native'),
      AGY_COMFYUI_NATIVE_HOST: '', AGY_COMFYUI_PREFLIGHT: '1', AGY_COMFYUI_NO_POINTER: '1' },
  }));
  return async (name, args) => {
    const result = await client.callTool({ name: 'comfyui_' + name, arguments: args });
    assert.ok(!result.isError, result.content[0]?.text);
    return result.structuredContent ?? JSON.parse(result.content[0].text);
  };
}

test('MCP connects through a 200 SPA shell and uses only the validated API mount', { timeout: 15000 }, async t => {
  const seen = [];
  const http = createServer((req, res) => {
    const route = req.method + ' ' + req.url;
    seen.push(route);
    if (route === 'GET /comfy/api/system_stats')
      return res.end('{"system":{"os":"round17-shell-fixture"},"devices":[]}');
    if (route === 'GET /comfy/api/queue')
      return res.end('{"queue_running":[],"queue_pending":[]}');
    if (route === 'GET /comfy/api/models') return res.end('<html>not a model folder list</html>');
    if (route === 'POST /comfy/api/queue') return res.end();
    if (req.method === 'GET' && !req.url.startsWith('/comfy/api/')) {
      res.setHeader('Content-Type', 'text/html');
      return res.end('<html>SPA fallback content</html>');
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    const end = new Promise(resolve => http.close(resolve));
    http.closeAllConnections();
    await end;
  });
  const url = 'http://127.0.0.1:' + http.address().port + '/comfy';
  const call = await openMcp(t);
  const conn = await call('connect', { url, autoDetect: false });
  assert.equal(conn.connected, true);
  assert.equal(conn.systemStats.system.os, 'round17-shell-fixture');
  const core = new ComfyClient(url);
  await core.clearPendingQueue();
  await assert.rejects(core.getModelTypes(), /valid ComfyUI model folder list/);
  assert.ok(seen.some(route => route === 'GET /comfy/system_stats'));
  assert.ok(seen.some(route => route === 'GET /comfy/api/system_stats'));
  assert.deepEqual(seen.filter(route => route.startsWith('POST')), ['POST /comfy/api/queue']);
});

test('a proxy page cannot be previewed or archived under the requested media filename', async t => {
  const http = createServer((_req, res) => {
    res.setHeader('Content-Type', 'Application/XHTML+XML; charset=utf-8');
    res.end('<html>Not an image</html>');
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    const end = new Promise(resolve => http.close(resolve));
    http.closeAllConnections();
    await end;
  });
  const core = new ComfyClient('http://127.0.0.1:' + http.address().port);
  const output = { filename: 'result.png', type: 'output' };
  await assert.rejects(core.viewMedia(output), /page instead of media/);
  await assert.rejects(core.streamMedia(output, { write: async () => assert.fail('a proxy page is not archive data') }), /page instead of media/);
  await assert.rejects(core.viewOutputRange(output), /无法读取媒体分片/);
});

test('MCP wire suggestions reject canonical ComfyUI list-mode socket metadata', { timeout: 15000 }, async t => {
  const catalog = {
    EmptyImage: { input: { required: {} }, output: ['IMAGE'], output_is_list: [false], python_module: 'nodes' },
    ImageScale: { input: { required: { image: ['IMAGE'] } }, is_input_list: true,
      output: ['IMAGE'], output_is_list: [false], python_module: 'nodes' },
  };
  const device = await mock({ objectInfo: catalog });
  t.after(() => device.stop());
  const call = await openMcp(t);
  await call('connect', { url: device.base, autoDetect: false });
  const { workflow } = await call('import_workflow', { name: 'List-mode evidence', autoValidate: false,
    workflowJson: { 1: node('EmptyImage'), 2: node('ImageScale', { image: ['1', 0] }), 3: node('EmptyImage') } });
  const show = () => call('get_workflow', { workflowId: workflow.id, connectionView: { targetNodeId: '2', inputName: 'image' } });
  const { connectionView: unsupported } = await show();
  assert.equal(unsupported.target.declaration, 'unknown_socket');
  assert.deepEqual(unsupported.items, []);
  catalog.ImageScale.is_input_list = false;
  const { connectionView: fixed } = await show();
  assert.equal(fixed.target.declaration, 'concrete');
  assert.deepEqual(fixed.items.map(x => x.nodeId), ['1', '3']);
  assert.equal(device.posts.length, 0);
});

test('paired conditioning maps actual sampler roles, not wrapper inputs or inactive branches', { timeout: 15000 }, async t => {
  const graph = {
    1: node('CLIPTextEncode', { text: 'disconnected first' }),
    2: node('CLIPTextEncode', { text: 'actual negative' }),
    3: node('CLIPTextEncode', { text: 'actual positive' }),
    4: node('LTXVConditioning', { positive: ['1', 0], negative: ['1', 0] }),
    5: node('WanImageToVideo', { positive: ['2', 0], negative: ['3', 0] }),
    6: node('LTXVConditioning', { positive: ['5', 0], negative: ['5', 1] }),
    7: node('KSampler', { positive: ['6', 1], negative: ['6', 0] }),
  };
  assert.deepEqual([...promptRoles(graph)].map(([id, roles]) => [id, [...roles]]).sort(),
    [['2', ['negative']], ['3', ['positive']]]);
  const scoped = inspectWorkflow(graph).parameters.filter(p => p.input === 'text');
  assert.deepEqual(scoped.map(p => [p.nodeId, p.kind]), [['1', 'prompt'], ['2', 'negative'], ['3', 'positive']]);

  const call = await openMcp(t);
  const { workflow } = await call('import_workflow', {
    workflowJson: graph, name: 'Paired conditioning evidence', autoValidate: false });
  const { parameterPage } = await call('get_workflow', { workflowId: workflow.id, parameterView: { search: 'prompt' } });
  assert.equal(parameterPage.items.find(p => p.key === 'negative_prompt').nodeId, '2');
  assert.equal(parameterPage.items.find(p => p.key === 'positive_prompt').nodeId, '3');
  assert.ok(!JSON.stringify(parameterPage).includes('actual positive'));
});
