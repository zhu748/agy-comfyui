/** Run against a disposable stock CPU ComfyUI; no custom nodes execute. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
export function mixedDemandCanvas() {
  return {
    version: 1,
    nodes: [
      { id: 1, type: 'PrimitiveString', widgets_values: ['r29/typed'] },
      { id: 2, type: 'PrimitiveInt', widgets_values: [48, 'fixed'] },
      { id: 3, type: 'BypassedVirtualFixture', mode: 4,
        inputs: [{ name: 'prefix', type: 'STRING', link: 11 }, { name: 'width', type: 'INT', link: 12 }],
        outputs: [{ name: 'selector', type: '*', links: [13] }] },
      { id: 4, type: 'Reroute', inputs: [{ name: 'in', type: '*', link: 13 }],
        outputs: [{ name: 'out', type: '*', links: [14, 15] }] },
      { id: 5, type: 'EmptyImage', widgets_values: [16, 20, 1, 0x426f9e],
        inputs: [{ name: 'width', type: 'INT', link: 14 }],
        outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [16] }] },
      { id: 6, type: 'SaveImage', widgets_values: ['r29/typed'], inputs: [{ name: 'images', type: 'IMAGE', link: 16 }] },
      { id: 7, type: 'PrimitiveString', widgets_values: ['unlinked fallback'],
        inputs: [{ name: 'value', type: 'STRING', link: 15 }],
        outputs: [{ name: 'STRING', type: 'STRING', links: [17] }] },
      { id: 8, type: 'PreviewAny', inputs: [{ name: 'source', type: '*', link: 17 }] },
    ],
    links: [[11, 1, 0, 3, 0, 'STRING'], [12, 2, 0, 3, 1, 'INT'], [13, 3, 0, 4, 0, '*'],
      [14, 4, 0, 5, 0, 'INT'], [15, 4, 0, 7, 0, 'STRING'], [16, 5, 0, 6, 0, 'IMAGE'], [17, 7, 0, 8, 0, 'STRING']],
  };
}

export async function exerciseRerouteDemand(url, { real = false, bundle = root } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'agy-fresh29-reroute-demand-'));
  const client = new Client({ name: 'fresh29-reroute-demand', version: '1' });
  async function get(route) {
    const res = await fetch(new URL(route, url), { redirect: 'error', signal: AbortSignal.timeout(8000) });
    assert.equal(res.ok, true, route + ' returned ' + res.status);
    return res;
  }
  const json = async route => (await get(route)).json();
  try {
    const stats = real ? await json('/system_stats') : undefined;
    if (real) assert.ok(stats.devices.some(d => d.type === 'cpu'));
    const before = real ? Object.keys(await json('/history')).sort() : [];
    await client.connect(new StdioClientTransport({
      command: process.execPath, cwd: bundle, args: [join(bundle, 'dist/mcp-server.mjs')],
      env: { ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: join(home, 'native'),
        AGY_COMFYUI_DATA_DIR: join(home, 'scoped'), AGY_COMFYUI_NATIVE_HOST: '1',
        AGY_COMFYUI_NO_POINTER: '1', AGY_COMFYUI_PREFLIGHT: '1' },
    }));
    const call = async (name, args) => {
      const r = await client.callTool({ name: 'comfyui_' + name, arguments: args,
        _meta: { 'antigravity.google/root_conversation_id': 'fresh29-reroute-demand' } }, undefined, { timeout: 30000 });
      assert.equal(Boolean(r.isError), false, name + ': ' + r.content[0]?.text);
      return r.structuredContent ?? JSON.parse(r.content[0].text);
    };
    await call('connect', { url, autoDetect: false });
    const { workflow } = await call('import_workflow', { name: 'Reroute typed demand', workflowJson: mixedDemandCanvas(), autoValidate: real });
    const pin = { workflowId: workflow.id, expectedWorkflowUpdatedAt: workflow.updatedAt, expectedComfyUrl: url };
    const saved = await call('get_workflow', { workflowId: workflow.id, includePromptGraph: true });
    assert.deepEqual(saved.apiPrompt['5'].inputs.width, ['2', 0]);
    assert.deepEqual(saved.apiPrompt['7'].inputs.value, ['1', 0]);
    assert.deepEqual(Object.keys(saved.apiPrompt), ['1', '2', '5', '6', '7', '8']);
    if (!real) return;

    const preview = await call('validate_workflow', { ...pin, includePlan: true });
    assert.equal(preview.valid, true, JSON.stringify(preview));
    assert.deepEqual(Object.keys(await json('/history')).sort(), before, 'read-only checks never dispatch');
    const { job } = await call('run_workflow', { ...pin, mode: 'async', idempotencyKey: 'fresh29-reroute-demand' });
    const done = await call('wait_job', { jobId: job.id, timeoutSec: 20 });
    assert.equal(done.job.status, 'completed', JSON.stringify(done));
    const history = await json('/history');
    assert.deepEqual(Object.keys(history).sort(), [...before, job.promptId].sort());
    const entry = history[job.promptId];
    assert.deepEqual(entry.prompt[2]['5'].inputs.width, ['2', 0]);
    assert.deepEqual(entry.prompt[2]['7'].inputs.value, ['1', 0]);
    assert.deepEqual(entry.outputs['8'].text, ['r29/typed']);
    const [{ filename, subfolder, type }] = entry.outputs['6'].images;
    const png = Buffer.from(await (await get('/view?' + new URLSearchParams({ filename, subfolder, type }))).arrayBuffer());
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [48, 20]);
    console.log(JSON.stringify({ cpuComfyVersion: stats.system.comfyui_version,
      distinctSharedRoutes: true, historyJobsAdded: 1, pngSize: [48, 20], exactPreviewText: true }));
  } finally {
    await client.close().catch(() => {});
    await rm(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = new URL(process.argv[2]);
  assert.equal(url.href, 'http://127.0.0.1:' + url.port + '/');
  await exerciseRerouteDemand(url.origin, { real: true, bundle: resolve(process.argv[3] ?? root) });
}
