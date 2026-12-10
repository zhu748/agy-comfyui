import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import { ComfyWsMonitor } from '../src/comfyui/ws-monitor.ts';
import { JobEngine, OutputRangeUnsupported } from '../src/scoped/engine/index.ts';
import { graph, mock, PNG, until } from './scoped/engine/mock.mjs';

function frame(code, data, metaOrType) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(code);
  const meta = code === 4 ? Buffer.from(JSON.stringify(metaOrType)) : Buffer.alloc(0);
  header.writeUInt32BE(code === 4 ? meta.length : metaOrType, 4);
  return Buffer.concat([header, meta, data]);
}

test('native preview monitor validates explicit frame identity, media signatures, and legacy ambiguity', async t => {
  const device = await mock();
  const monitor = new ComfyWsMonitor({ httpUrl: device.base });
  t.after(async () => {
    monitor.stop();
    await device.stop();
  });
  await monitor.ready();
  const socket = await until(() => device.sockets.get(monitor.getClientId()));
  const seen = [];
  monitor.on('preview', p => seen.push(p));
  const event = (type, data) => socket.send(JSON.stringify({ type, data }));
  const barrier = async () => {
    const received = once(monitor, 'status');
    event('status', { exec_info: { queue_remaining: 1 } });
    await received;
  };
  event('execution_start', { prompt_id: 'known' });
  socket.send(frame(4, PNG, { image_type: 'image/png' }));
  socket.send(frame(4, PNG, { prompt_id: null, image_type: 'image/png' }));
  socket.send(frame(4, PNG, { prompt_id: 'bad identity', image_type: 'image/png' }));
  socket.send(frame(4, PNG, { prompt_id: 'known', image_type: 'unknown/png' }));
  socket.send(frame(4, PNG, { prompt_id: 'known', image_type: 'image/jpeg' }));
  socket.send(frame(4, PNG, { prompt_id: 'known', image_type: 'image/png', note: 'x'.repeat(65536) }));
  socket.send(frame(4, Buffer.from('not a PNG'), { prompt_id: 'known', image_type: 'image/png' }));
  socket.send(frame(1, PNG, 17));
  socket.send(frame(1, PNG, 1));
  await barrier();
  assert.equal(seen.length, 0, 'invalid metadata is not a legacy frame; wrong bytes are not a preview');

  socket.send(frame(1, PNG, 2));
  event('execution_start', { prompt_id: 'another' });
  socket.send(frame(1, PNG, 2));
  socket.send(frame(4, PNG, { prompt_id: 'another', image_type: 'image/png', display_node_id: '4:1', node_id: '4' }));
  await barrier();
  assert.deepEqual(seen.map(({ promptId, nodeId, mimeType }) => ({ promptId, nodeId, mimeType })), [
    { promptId: 'known', nodeId: undefined, mimeType: 'image/png' },
    { promptId: 'another', nodeId: '4:1', mimeType: 'image/png' },
  ]);
  assert.deepEqual(seen[1].data, PNG);
});

test('scoped engine does not return login/error documents or dishonest byte ranges as job media', async t => {
  const document = Buffer.from('<html>sign in again</html>');
  let mode = 'normal', rangeEncoding;
  const device = await mock({
    onView(req, res) {
      if (mode === 'normal') return false;
      if (mode === 'html200') {
        res.writeHead(200, { 'content-type': 'Text/Html; charset=utf-8' });
        res.end(document);
      } else if (mode === 'json206') {
        res.writeHead(206, { 'content-type': 'application/problem+json', 'content-range': 'bytes 0-3/69' });
        res.end('{}  ');
      } else if (mode === 'short-range') {
        res.writeHead(206, { 'content-range': 'bytes 0-1/69' });
        res.end(PNG.subarray(0, 2));
      } else if (mode === 'encoded-range') {
        rangeEncoding = req.headers['accept-encoding'];
        res.writeHead(206, { 'content-range': 'bytes 0-3/69', 'content-encoding': 'gzip' });
        res.end(gzipSync(PNG.subarray(0, 4)));
      } else if (mode === 'partial-as-full') {
        res.writeHead(206, { 'content-range': 'bytes 0-3/69' });
        res.end(PNG.subarray(0, 4));
      } else if (mode === 'empty') {
        res.writeHead(200);
        res.end();
      } else if (mode === 'no-range') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(PNG);
      }
      return true;
    },
  });
  const root = await mkdtemp(join(tmpdir(), 'agy-r18-output-'));
  const engine = await JobEngine.open({ baseUrl: device.base, dataDir: root });
  t.after(async () => {
    await engine.close();
    await device.stop();
    await rm(root, { recursive: true, force: true });
  });
  await engine.connect();
  const job = await engine.run({ scope: 'test', workflow: graph });
  device.finish(job.promptId);
  const finished = await engine.wait('test', job.id, { timeoutMs: 3000 });
  assert.equal(finished.status, 'succeeded');
  const get = () => engine.readOutput('test', job.id, finished.outputs[0].id);
  const range = (start = 0, end = 3) => engine.readOutputRange('test', job.id, finished.outputs[0].id, { start, end });

  mode = 'html200';
  await assert.rejects(get, /document instead of media/);
  await assert.rejects(range, e => !(e instanceof OutputRangeUnsupported) && /document instead of media/.test(e.message));
  mode = 'json206';
  await assert.rejects(range, /document instead of media/);
  mode = 'short-range';
  await assert.rejects(range, /requested safe byte range/);
  mode = 'encoded-range';
  await assert.rejects(range, /requested safe byte range/);
  assert.match(rangeEncoding, /^identity(?:,\s*identity)*$/);
  mode = 'partial-as-full';
  await assert.rejects(get, /complete media response/);
  mode = 'empty';
  await assert.rejects(get, /empty media response/);
  mode = 'no-range';
  await assert.rejects(range, OutputRangeUnsupported);
  assert.deepEqual((await get()).bytes, PNG);
  mode = 'normal';
  assert.deepEqual((await range()).bytes, PNG.subarray(0, 4));
  assert.deepEqual((await range(PNG.length - 2, PNG.length + 10)).bytes, PNG.subarray(-2));
  assert.equal(device.posts.length, 1);
});
