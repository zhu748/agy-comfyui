import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { executable, publishedTool } from '../integrated-map.mjs';
import { mock } from '../engine/mock.mjs';

const bundle = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../../../', import.meta.url));

test('text-only scoped MCP clients can follow complete bounded model pages without losing the next offset', { timeout: 10000 }, async t => {
  // Long but individually representable paths; JSON escaping also spends bytes.
  // Server order is intentionally not lexical. The one oversized row must not stall later pages.
  const rows = Array.from({ length: 140 }, (_, i) =>
    'sets\\collections/' + String(i).padStart(3, '0') + '-' + 'A'.repeat(213) + (i % 5 ? '' : '界') + '.safetensors');
  rows.reverse();
  const giant = 'unrepresentable/' + '界'.repeat(3000);
  rows.splice(70, 0, giant);
  const m = await mock({ checkpoints: rows });
  const home = await mkdtemp(path.join(tmpdir(), 'agy-scoped-model-text-'));
  const c = new Client({ name: 'fresh21-model-text', version: '1' });
  t.after(async () => {
    await c.close().catch(() => {});
    await m.stop();
    await rm(home, { recursive: true, force: true });
  });
  await c.connect(new StdioClientTransport({
    command: process.execPath,
    args: [executable(bundle, 'server')],
    env: { ...process.env, HOME: home, USERPROFILE: home, AGY_COMFY_HOME: path.join(home, 'legacy'),
      AGY_COMFYUI_DATA_DIR: path.join(home, 'native'), AGY_COMFYUI_PREFLIGHT: '1', AGY_COMFYUI_NO_POINTER: '1',
      AGY_COMFYUI_NATIVE_HOST: '' },
    stderr: 'pipe',
  }));
  const invoke = async (name, args = {}) => {
    const r = await c.callTool({ name: publishedTool(name), arguments: args });
    assert.notEqual(r.isError, true, r.content[0]?.text);
    const text = r.content.find(x => x.type === 'text').text;
    assert.ok(Buffer.byteLength(text) <= 20 * 1024);
    return { seen: JSON.parse(text), structured: r.structuredContent };
  };
  const { seen: { sessionKey } } = await invoke('open_session');
  await invoke('connect', { sessionKey, url: m.base });
  let offset = 0, omitted = 0, pages = 0;
  const found = [];
  for (; offset !== undefined && pages < 10; pages++) {
    const { seen, structured } = await invoke('list_models', { sessionKey, folder: 'checkpoints', offset, limit: 140 });
    assert.ok(Array.isArray(seen.models), 'plain MCP text must carry model rows, not only a structuredContent hint');
    assert.equal(seen.nextOffset, structured.nextOffset, 'both forms contain the same continuation');
    assert.deepEqual(seen, structured);
    assert.equal(seen.offset, offset);
    assert.equal(seen.total, rows.length);
    assert.ok(seen.models.length);
    assert.equal(seen.nextOffset ?? rows.length, offset + seen.models.length + (seen.omittedCount ?? 0));
    found.push(...seen.models);
    omitted += seen.omittedCount ?? 0;
    offset = seen.nextOffset;
  }
  assert.equal(offset, undefined);
  assert.ok(pages > 1);
  assert.equal(omitted, 1);
  assert.deepEqual(found, rows.filter(x => x !== giant));
});
