import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createComfyMcpRuntime } from '../src/mcp/server.ts';
import { StudioContexts } from '../src/merged/context.ts';
import { PluginStore } from '../src/store/store.ts';
import { PNG } from './scoped/engine/mock.mjs';

test('oversized same-job preview does not displace bounded MCP watch progress', { timeout: 12000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-fresh26-preview-budget-'));
  const legacy = join(root, 'legacy'), previous = process.env.AGY_COMFY_HOME;
  process.env.AGY_COMFY_HOME = legacy;
  const _meta = { 'agy-comfyui/view-capability': '2'.repeat(32) };
  const { contextId } = await new StudioContexts(legacy).resolve({ _meta });
  const runtime = createComfyMcpRuntime({ dataDir: join(root, 'native') });
  const peer = new PluginStore(runtime.store.paths.dataDir);
  const client = new Client({ name: 'fresh26-preview-budget', version: '1' });
  const [cw, sw] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await runtime.shutdown();
    if (previous === undefined) delete process.env.AGY_COMFY_HOME;
    else process.env.AGY_COMFY_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  await runtime.server.connect(sw);
  await client.connect(cw);
  const call = async (name, args) => {
    const r = await client.callTool({ name: 'comfyui_' + name, arguments: args, _meta }, undefined, { timeout: 5000 });
    assert.ok(!r.isError, r.content[0]?.text);
    return { r, data: r.structuredContent ?? JSON.parse(r.content[0].text) };
  };
  const jobId = 'preview-job-r26', promptId = 'preview-prompt-r26', createdAt = new Date().toISOString();
  const frame = bytes => ({
    mimeType: 'image/png', promptId, nodeId: '1', updatedAt: new Date().toISOString(),
    dataUrl: 'data:image/png;base64,' + bytes.toString('base64'),
  });
  peer.reserveNewJob({
    id: jobId, promptId, createdAt, workflowName: 'preview fixture',
    studioScope: contextId, comfyUrl: runtime.client.getBaseUrl(), mode: 'async', status: 'running', outputs: [],
    preview: frame(PNG), progress: { label: 'sampling', isDeterminate: true, percent: 20, step: 4, maxSteps: 20 },
  });
  const watch = afterRevision => call('watch_job', { jobId, waitMs: 0, includePreview: true, afterRevision });
  const before = (await watch()).data;
  assert.equal(before.job.preview.dataUrl, frame(PNG).dataUrl);
  assert.equal(before.job.id, jobId);
  assert.equal(before.previewUnavailable, undefined);

  // WebSocket admission allows up to 1 MiB of raw preview bytes. This one
  // exceeds the result envelope only *after* base64 and JSON serialization.
  const oversized = Buffer.concat([PNG, Buffer.alloc(800 * 1024)]);
  const updated = frame(oversized);
  assert.equal(peer.saveJob({ ...peer.getJob(jobId), preview: updated }), true);
  const { r, data } = await watch(before.revision);
  assert.ok(Buffer.byteLength(JSON.stringify(r)) < 1024 * 1024, 'wire oversize must not kill the progress poll');
  assert.equal(data.job.id, jobId);
  assert.equal(data.job.status, 'running');
  assert.equal(data.job.progress.step, 4);
  assert.equal(data.changed, true);
  assert.equal(data.job.preview, undefined);
  assert.equal(data.job.hasPreview, true);
  assert.equal(data.job.previewRevision, updated.updatedAt);
  assert.equal(data.previewUnavailable, true);
  assert.equal(data.previewTool, 'comfyui_get_preview');
  const { data: first } = await call('get_preview', { jobId, limit: 200 * 1024 });
  assert.equal(first.total, oversized.length);
  assert.equal(first.nextOffset, 200 * 1024);
  const { data: next } = await call('get_preview', { jobId, frameId: first.frameId, offset: first.nextOffset, limit: 20 });
  assert.deepEqual(Buffer.from(next.data, 'base64'), oversized.subarray(first.nextOffset, first.nextOffset + 20));

  const job = peer.getJob(jobId);
  assert.equal(peer.saveJob({ ...job, textOutputs: Array.from({length: 20}, (_, i) => ({
    nodeId: String(i), text: '\x01'.repeat(8192), source: 'executed_ws', updatedAt: createdAt,
  })) }), true);
  const largeText = await watch(data.revision);
  assert.ok(Buffer.byteLength(JSON.stringify(largeText.r)) < 1024 * 1024);
  assert.equal(largeText.data.job.id, jobId);
  assert.equal(largeText.data.job.status, 'running');
  assert.equal(largeText.data.jobDetailsTruncated, true);
  assert.equal(largeText.data.job.textOutputCount, 20);
  const { data: catalog } = await call('get_job', { jobId, textView: { kind: 'catalog' } });
  assert.equal(catalog.textView.total, 20, 'bounding a watch never changes retained text');
});
