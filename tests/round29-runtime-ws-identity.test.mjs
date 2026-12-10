import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import test from 'node:test';
import { ComfyWsMonitor } from '../src/comfyui/ws-monitor.ts';
import { mock, PNG, preview, until } from './scoped/engine/mock.mjs';

async function fixture(t) {
  const device = await mock();
  const monitor = new ComfyWsMonitor({ httpUrl: device.base });
  t.after(async () => { monitor.stop(); await device.stop(); });
  // Drain the initial status frame before changing device state in the test.
  const initial = once(monitor, 'status');
  await monitor.ready();
  await initial;
  const peer = await until(() => device.sockets.get(monitor.getClientId()));
  const send = (type, data) => peer.send(JSON.stringify({ type, data }));
  const status = async count => {
    const mark = once(monitor, 'status');
    send('status', { status: { exec_info: { queue_remaining: count } } });
    await mark;
  };
  const seen = [];
  monitor.on('preview', ({ promptId }) => seen.push(['preview', promptId]));
  monitor.on('text_output', ({ promptId }) => seen.push(['text', promptId]));
  const anonymous = () => {
    const image = Buffer.from([0, 0, 0, 1, 0, 0, 0, 2]); // Type 1 legacy PNG.
    peer.send(Buffer.concat([image, PNG]));
    const text = Buffer.from([0, 0, 0, 3, 0, 0, 0, 1]); // Type 3 legacy text, node ID length = 1.
    peer.send(Buffer.concat([text, Buffer.from('7sample')]));
  };
  return { monitor, peer, send, status, seen, anonymous };
}

test('an authoritative empty queue closes legacy attribution and overtakes a delayed HTTP identity snapshot', { timeout: 8000 }, async t => {
  const { monitor, peer, send, status, seen, anonymous } = await fixture(t);
  send('execution_start', { prompt_id: 'old' });
  anonymous();
  await status(1);
  assert.deepEqual(seen.splice(0), [['preview', 'old'], ['text', 'old']]);

  let finish;
  const delayed = monitor.refreshRunningIds(() => new Promise(resolve => { finish = resolve; }));
  await status(0);
  finish(['old']);
  await delayed;
  anonymous();
  await status(1);
  assert.deepEqual(seen.splice(0), [], 'idle status must not leave or resurrect an anonymous owner');

  send('execution_start', { prompt_id: 'new' });
  anonymous();
  peer.send(preview('explicit'));
  await status(1);
  assert.deepEqual(seen, [['preview', 'new'], ['text', 'new'], ['preview', 'explicit']]);
});

test('an exact progress event constrains later anonymous output when executions overlap', { timeout: 8000 }, async t => {
  const { send, status, seen, anonymous } = await fixture(t);
  send('execution_start', { prompt_id: 'first' });
  send('progress', { prompt_id: 'second', node: '7', value: 1, max: 2 });
  anonymous();
  await status(2);
  assert.deepEqual(seen.splice(0), [], 'exact progress for a different prompt makes legacy attribution ambiguous');

  send('execution_success', { prompt_id: 'first' });
  anonymous();
  await status(1);
  assert.deepEqual(seen, [['preview', 'second'], ['text', 'second']]);
});

test('only a consistent, active progress_state proves another running prompt', { timeout: 8000 }, async t => {
  const { send, status, seen, anonymous } = await fixture(t);
  await status(0);
  send('execution_start', { prompt_id: 'first' });
  send('progress_state', { prompt_id: 'finished', nodes: { 7: { state: 'finished', value: 1, max: 1 } } });
  send('progress_state', { prompt_id: 'invalid', nodes: { 7: { node_id: '8', state: 'running', value: 0, max: 1 } } });
  anonymous();
  await status(1);
  assert.deepEqual(seen.splice(0), [['preview', 'first'], ['text', 'first']]);

  send('progress_state', { prompt_id: 'another', nodes: { 7: { node_id: '7', prompt_id: 'another', state: 'running', value: 0, max: 1 } } });
  anonymous();
  await status(2);
  assert.deepEqual(seen, []);
});
