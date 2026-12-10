import assert from 'node:assert/strict';
import test from 'node:test';
import { convertWorkflowToApi } from '../src/workflows/convert.ts';
import { exerciseRerouteDemand, mixedDemandCanvas } from './real/fresh29-workflow-reroute-demand.mjs';
import { mock } from './scoped/engine/mock.mjs';

test('a shared virtual cable retains each final consumer type independent of iteration order', () => {
  for (const reverse of [false, true]) {
    const canvas = mixedDemandCanvas();
    if (reverse) canvas.nodes.reverse();
    const { apiPrompt } = convertWorkflowToApi(canvas);
    assert.deepEqual(apiPrompt['5'].inputs.width, ['2', 0]);
    assert.deepEqual(apiPrompt['7'].inputs.value, ['1', 0]);
  }
});

test('packaged MCP import and readback preserve both typed routes of the canvas', { timeout: 15000 }, async t => {
  const device = await mock();
  t.after(async () => device.stop());
  await exerciseRerouteDemand(device.base);
  assert.deepEqual(device.posts, []);
});
