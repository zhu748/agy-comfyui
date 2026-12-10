import assert from 'node:assert/strict';

// Live success coverage only. Partial/stale history is injected exclusively
// by the controlled HTTP and WS regression in fresh17-runtime-exact-media.
export async function multiOutputCpu({ call, read, endpoint, imageScript }) {
  const color = 0x345678;
  const width = 32, height = 40;
  const graph = {
    1: { class_type: 'EmptyImage', inputs: { width, height, batch_size: 2, color } },
    2: { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: 'selected/multi-output' } },
  };
  const before = Object.keys(await (await read('/api/history')).json()).sort();
  const { job } = await call('run_workflow', {
    workflowJson: graph, expectedComfyUrl: endpoint, mode: 'async', idempotencyKey: 'fresh17-cpu-two-images',
  });
  assert.equal((await call('wait_job', { jobId: job.id, timeoutSec: 30 })).job.status, 'completed');
  const history = await (await read('/api/history')).json();
  assert.deepEqual(Object.keys(history).sort(), [...before, job.promptId].sort());
  const row = history[job.promptId];
  assert.equal(row.prompt[3].agy_job_id, job.id);
  assert.equal(row.prompt[2]['1'].inputs.batch_size, 2);
  assert.deepEqual(Object.keys(row.outputs), ['2']);
  const refs = row.outputs['2'].images;
  assert.equal(refs.length, 2);
  assert.notEqual(refs[0].filename, refs[1].filename);
  const expected = new Map();
  for (const { filename, subfolder, type } of refs) {
    assert.equal(type, 'output');
    const png = Buffer.from(await (await read('/api/view?' + new URLSearchParams({ filename, subfolder, type }))).arrayBuffer());
    const pixels = imageScript("from PIL import Image; import io,sys; im=Image.open(io.BytesIO(sys.stdin.buffer.read())); assert im.size==(32,40) and im.mode=='RGB'; sys.stdout.buffer.write(im.tobytes())", png);
    assert.deepEqual(pixels, Buffer.alloc(width * height * 3, Buffer.from([0x34, 0x56, 0x78])));
    expected.set(filename, png);
  }
  return async assertArchived => {
    const { outputs } = await call('get_outputs', { jobId: job.id, includeImageBlocks: false });
    assert.equal(outputs.length, 2);
    assert.deepEqual(outputs.map(o => o.filename).sort(), [...expected.keys()].sort());
    for (const output of outputs) {
      assert.equal(output.jobId, job.id);
      await assertArchived(output, expected.get(output.filename));
    }
    console.log('PASS stock CPU batch_size=2: one SaveImage node, two exact output files; both offline MCP archives equal device bytes and each has 1,280 expected RGB pixels.');
  };
}
