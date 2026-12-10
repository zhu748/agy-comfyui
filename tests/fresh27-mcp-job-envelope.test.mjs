import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StudioContexts } from '../src/merged/context.ts';
import { PluginStore } from '../src/store/store.ts';
import { PNG, descriptor, mock } from './scoped/engine/mock.mjs';

test('terminal read, foreground wait and exact-key recovery keep their receipts within the host result budget', {timeout: 15000}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-fresh27-job-envelope-'));
  const native = join(root, 'native'), legacy = join(root, 'legacy');
  const _meta = { 'agy-comfyui/view-capability': '7'.repeat(32) };
  const { contextId } = await new StudioContexts(legacy).resolve({ _meta });
  const device = await mock({objectInfo:{
    EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
    SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
  }});
  const client = new Client({ name: 'fresh27-job-envelope', version: '1' });
  t.after(async () => {
    await client.close();
    await device.stop();
    await rm(root, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(import.meta.dirname, '../dist/mcp-server.mjs')],
    env: { ...process.env, HOME: root, USERPROFILE: root, AGY_COMFY_HOME: legacy,
      AGY_COMFYUI_DATA_DIR: native, AGY_COMFYUI_NATIVE_HOST:'1', AGY_COMFYUI_PREFLIGHT:'1' },
    stderr: 'pipe',
  }));
  const call = (name, args, meta=_meta) => client.callTool({ name: 'comfyui_' + name, arguments: args, _meta: meta }, undefined, { timeout: 9000 });
  const body = r => {
    assert.ok(!r.isError, r.content[0]?.text);
    return r.structuredContent ?? JSON.parse(r.content[0].text);
  };
  const wireBytes = r => Buffer.byteLength(JSON.stringify(r));
  body(await call('connect', { url: device.base, autoDetect: false }));
  const graph = JSON.parse(await readFile(new URL('../examples/01-local-smoke.api.json',import.meta.url),'utf8'));
  const {workflow} = body(await call('import_workflow',{name:'MCP result budget',workflowJson:graph,autoValidate:false}));
  const idempotencyKey = 'original-foreground-call';
  const args = {workflowId:workflow.id,idempotencyKey,mode:'async'};
  const {job:{id:jobId,promptId,createdAt}} = body(await call('run_workflow',args));
  const peer = new PluginStore(native);
  assert.equal(peer.getJob(jobId).studioScope,contextId);
  const imageDir = join(peer.paths.outputsDir, jobId);
  await mkdir(imageDir, { recursive: true });
  const outputs = ['first', 'second'].map(id => {
    const filename = id + '.png';
    return { id, nodeId: '2', ...descriptor(filename), localPath: join(imageDir, filename),
      createdAt, kind: 'image', mimeType: 'image/png' };
  });
  const image = Buffer.concat([PNG, Buffer.alloc(240*1024)]);
  for (const row of outputs) await writeFile(row.localPath, image);
  // These are legitimate 8K UTF-16 retained chunks. The protocol measures
  // serialized UTF-8, where every control code becomes a six-byte escape.
  const value = '\x01'.repeat(8192);
  const textOutputs = Array.from({length: 20}, (_, i) =>
    ({ nodeId: String(i), text: value, source: 'executed_ws', updatedAt: createdAt, completeness: 'complete' }));
  assert.equal(peer.saveJob({ ...peer.getJob(jobId), status:'completed', completedAt:createdAt, outputs, textOutputs }),true);
  for (const row of outputs) peer.saveAsset({ ...row, jobId, promptId, studioScope: contextId, workflowName: 'large terminal result' });

  const detail = await call('get_job', {jobId});
  const wait = await call('wait_job', {jobId, timeoutSec: 1});
  const recovered = await call('find_submission', {idempotencyKey});
  const replay = await call('run_workflow', args);
  const canceled = await call('cancel_job', {jobId});
  const measurements = [detail,wait,recovered,replay,canceled].map(wireBytes);
  t.diagnostic(`Wire bytes (detail / wait / recovery / replay / cancel receipt): ${measurements.join(' / ')}`);
  assert.ok(measurements.every(size => size <= 900*1024), 'each result must leave room in the 1 MiB host envelope');
  for (const result of [detail, wait, recovered, replay, canceled]) {
    const d = body(result);
    assert.equal(d.job.id, jobId);
    assert.equal(d.job.status, 'completed');
    assert.equal(d.jobDetailsTruncated, true);
    assert.equal(d.job.textOutputCount, 20);
    assert.equal(d.job.outputCount, 2);
    assert.equal(d.textViewTool, 'comfyui_get_job');
    assert.equal(d.outputsTool, 'comfyui_get_outputs');
  }
  assert.match(body(detail).retrySourceRevision,/^[a-f0-9]{64}$/);
  assert.equal(body(wait).timedOut, false);
  assert.equal(wait.content.filter(x => x.type === 'image').length, 2);
  assert.deepEqual(body(recovered).jobIds, [jobId]);
  assert.equal(body(recovered).submitted, true);
  assert.equal(body(replay).replayed,true);
  assert.equal(body(replay).jobs[0].id,jobId);
  assert.equal(body(canceled).receipt.requestStatus,'not_needed');
  const catalog = body(await call('get_job', {jobId, textView: {kind:'catalog'}})).textView;
  assert.equal(catalog.total, 20);
  const chunk = body(await call('get_job', {jobId, textView:{kind:'chunk', nodeId:'19', limit:160}})).textView;
  assert.equal(chunk.text, value.slice(0,160));
  const assets = body(await call('get_outputs', {jobId, includeImageBlocks: false}));
  assert.deepEqual(assets.outputs.map(x => x.outputId).sort(), ['first','second']);
  assert.equal((await call('get_job', {jobId}, {'agy-comfyui/view-capability':'8'.repeat(32)})).isError,true);
  assert.equal(device.posts.length, 1, 'observing the receipt never resubmits');
});
