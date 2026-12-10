import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createComfyMcpRuntime } from '../src/mcp/server.ts';
import { StudioContexts } from '../src/merged/context.ts';
import { PluginStore } from '../src/store/store.ts';
import { PNG, descriptor, mock, until } from './scoped/engine/mock.mjs';

test('foreground MCP wait omits archived output forgotten while a later image is being read', {timeout: 12000}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-fresh26-foreground-'));
  const legacy = join(root, 'legacy');
  const before = process.env.AGY_COMFY_HOME;
  process.env.AGY_COMFY_HOME = legacy;
  const _meta = { 'agy-comfyui/view-capability': '1'.repeat(32) };
  const { contextId } = await new StudioContexts(legacy).resolve({ _meta });
  const runtime = createComfyMcpRuntime({ dataDir: join(root, 'native') });
  const peer = new PluginStore(runtime.store.paths.dataDir);
  const device = await mock();
  const client = new Client({ name: 'fresh26-foreground', version: '1' });
  const [cw, sw] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await runtime.shutdown();
    await device.stop();
    if (before === undefined) delete process.env.AGY_COMFY_HOME;
    else process.env.AGY_COMFY_HOME = before;
    await rm(root, { recursive: true, force: true });
  });
  await runtime.server.connect(sw);
  await client.connect(cw);
  const call = (name, args) => client.callTool({ name: 'comfyui_' + name, arguments: args, _meta }, undefined, { timeout: 9000 });
  const connected = await call('connect', { url: device.base, autoDetect: false });
  assert.ok(!connected.isError, connected.content[0]?.text);
  await until(() => runtime.ws.getStatus().connected);
  const jobId = 'foreground-r26', promptId = 'foreground-r26-prompt', createdAt = new Date().toISOString();
  const imageDir = join(peer.paths.outputsDir, jobId);
  await mkdir(imageDir, { recursive: true });
  const images = ['first', 'second'].map(id => {
    const filename = id + '.png';
    return { id, nodeId: '2', ...descriptor(filename), localPath: join(imageDir, filename),
      createdAt, kind: 'image', mimeType: 'image/png' };
  });
  // Distinct data identifies each block; this fixture tests dispatch, not the decoder.
  const second = Buffer.concat([PNG, Buffer.from([0])]);
  await writeFile(images[0].localPath, PNG);
  await writeFile(images[1].localPath, second);
  peer.reserveNewJob({
    id: jobId, promptId, createdAt, completedAt: createdAt, workflowName: 'foreground fixture',
    studioScope: contextId, comfyUrl: runtime.client.getBaseUrl(), mode: 'sync', status: 'completed',
    progress: { label: 'completed', isDeterminate: true, percent: 100 }, outputs: images,
  });
  for (const row of images) peer.saveAsset({ ...row, jobId, promptId, studioScope: contextId, workflowName: 'foreground fixture' });
  const wait = () => call('wait_job', { jobId, timeoutSec: 1 });
  const imageBytes = r => r.content.filter(b => b.type === 'image').map(b => Buffer.from(b.data, 'base64'));
  const positive = await wait();
  assert.ok(!positive.isError, positive.content[0]?.text);
  assert.deepEqual(imageBytes(positive), [PNG, second]);

  const reached = Promise.withResolvers(), release = Promise.withResolvers();
  const open = fs.promises.open;
  const hold = t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    if (args[0] === images[1].localPath) {
      reached.resolve();
      await release.promise;
    }
    return handle;
  });
  const pending = wait();
  void pending.catch(() => {});
  try {
    await Promise.race([reached.promise, pending.then(() => { throw Error('Wait never tried the second file'); })]);
    const forgotten = await call('forget_asset', { jobId, outputId: images[0].id, confirm: true });
    assert.equal(forgotten.structuredContent?.forgotten, true, forgotten.content[0]?.text);
  } finally {
    hold.mock.restore();
    release.resolve();
  }
  const result = await pending;
  assert.ok(!result.isError, result.content[0]?.text);
  const { job, timedOut } = JSON.parse(result.content[0].text);
  assert.equal(job.id, jobId);
  assert.equal(job.status, 'completed');
  assert.equal(timedOut, false);
  assert.deepEqual({ outputIds: job.outputs.map(x => x.id), blocks: imageBytes(result).map(b => b.toString('base64')) },
    { outputIds: ['second'], blocks: [second.toString('base64')] });
  const echoed = await call('get_job', { jobId });
  assert.deepEqual(JSON.parse(echoed.content[0].text).job.outputs.map(x => x.id), ['second']);
  assert.deepEqual(await readFile(images[0].localPath), PNG, 'forget is index-only');
  assert.equal(device.posts.length, 0, 'wait and forget must not submit work');
});
