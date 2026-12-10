import assert from 'node:assert/strict';

// Runs only against an explicitly supplied local stock ComfyUI CPU instance.
export async function mixedSelectorsCpu({ call, read, endpoint, imageScript }) {
  const workflowJson = {
    1: { class_type: 'EmptyImage', inputs: { width: 32, height: 32, batch_size: 2, color: 0x284668 } },
    2: { class_type: 'CreateVideo', inputs: { images: ['1', 0], fps: 3 } },
    3: { class_type: 'SaveVideo', inputs: {
      'format.codec.encoding.crf': 19,
      'format.codec': { value: 'h264', values: { encoding: { value: 're-encode', values: { crf: 35 } } } },
      video: ['2', 0], filename_prefix: 'fresh18/mixed-codec', format: 'mp4',
    } },
  };
  const before = Object.keys(await (await read('/api/history')).json()).sort();
  const wrong = structuredClone(workflowJson);
  wrong[3].inputs.format = 'mov';
  const [good, bad] = await Promise.all([
    call('validate_workflow', { workflowJson, checkRemoteServer: true, expectedComfyUrl: endpoint }),
    call('validate_workflow', { workflowJson: wrong, checkRemoteServer: true, expectedComfyUrl: endpoint }),
  ]);
  assert.equal(good.valid, true, JSON.stringify(good));
  assert.equal(good.liveValidated, true);
  assert.equal(bad.valid, false);
  assert.match(JSON.stringify(bad.issues), /format\.codec: unknown or ambiguous/);
  assert.deepEqual(Object.keys(await (await read('/api/history')).json()).sort(), before);
  const { job } = await call('run_workflow', { workflowJson, expectedComfyUrl: endpoint, mode: 'async' });
  const ready = await call('wait_job', { jobId: job.id, timeoutSec: 30 });
  assert.equal(ready.job.status, 'completed', JSON.stringify(ready));
  const history = await (await read('/api/history')).json();
  assert.deepEqual(Object.keys(history).sort(), [...before, job.promptId].sort());
  const row = history[job.promptId];
  const wire = row.prompt[2][3].inputs;
  assert.equal(wire['format.codec.encoding.crf'], 19);
  assert.equal(wire['format.codec.encoding'], 're-encode');
  assert.equal(wire['format.codec'], 'h264');
  assert.equal(wire.format, 'mp4');
  assert.deepEqual(Object.keys(row.outputs), ['3']);
  const result = Object.values(row.outputs[3]).flat().filter(r => r?.filename?.endsWith('.mp4'));
  assert.equal(result.length, 1);
  const { filename, subfolder, type } = result[0];
  const video = Buffer.from(await (await read('/api/view?' + new URLSearchParams({ filename, subfolder, type }))).arrayBuffer());
  imageScript("import av,io,sys; data=sys.stdin.buffer.read(); c=av.open(io.BytesIO(data)); stream=c.streams.video[0]; frames=list(c.decode(video=0)); assert stream.codec_context.name=='h264' and stream.average_rate==3; assert len(frames)==2 and all(f.width==f.height==32 for f in frames)", video);
  console.log('PASS stock CPU H.264 MP4: mixed dynamic selectors; exact explicit CRF 19 reaches /prompt, alternate mov branch is rejected with no history addition, two 32x32 frames at 3fps decode with PyAV.');
}
