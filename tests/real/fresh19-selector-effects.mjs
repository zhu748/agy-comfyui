import assert from 'node:assert/strict';

// The same saved template is checked in parallel as MP3, as a valid FLAC
// switch, and as a deliberately invalid FLAC request with explicit MP3 quality.
export async function selectorEffectsCpu({ call, read, endpoint, imageScript }) {
  const live = (await (await read('/api/object_info/SaveAudioAdvanced')).json()).SaveAudioAdvanced;
  const format = live.input.required.format;
  assert.equal(format[0], 'COMFY_DYNAMICCOMBO_V3');
  assert.ok(format[1].options.find(o => o.key === 'mp3').inputs.required.quality);
  assert.equal(format[1].options.find(o => o.key === 'flac').inputs?.required?.quality, undefined);
  const workflowJson = {
    1: { class_type: 'EmptyAudio', inputs: { duration: 0.2, sample_rate: 16000, channels: 1 } },
    2: { class_type: 'SaveAudioAdvanced', inputs: {
      audio: ['1', 0], filename_prefix: 'fresh19/flac-switch', format: 'mp3', 'format.quality': '320k',
    } },
  };
  const { workflow } = await call('import_workflow', { name: 'Fresh19 MP3 source', workflowJson, autoValidate: false });
  const expected = { workflowId: workflow.id, expectedWorkflowUpdatedAt: workflow.updatedAt, expectedComfyUrl: endpoint, outputNodes: ['2'] };
  const params = { audio_format: 'flac' };
  const before = Object.keys(await (await read('/api/history')).json()).sort();
  const [same, good, bad] = await Promise.all([
    call('validate_workflow', { ...expected, includePlan: true }),
    call('validate_workflow', { ...expected, params, includePlan: true }),
    call('validate_workflow', { ...expected, params: { ...params, audio_quality: 'V0' }, includePlan: true }),
  ]);
  assert.equal(same.valid, true, JSON.stringify(same));
  assert.equal(good.valid, true, JSON.stringify(good));
  assert.equal(good.liveValidated, true);
  assert.deepEqual(good.executionPlan.parameterEffects, {
    changedInputCount: 2, changedNodeCount: 1, changedNodeIds: ['2'], removedInactiveInputCount: 1,
    retainedChangedInputCount: 2, excludedChangedInputCount: 0,
  });
  assert.equal(bad.valid, false);
  assert.deepEqual(Object.keys(await (await read('/api/history')).json()).sort(), before);

  const { job } = await call('run_workflow', { ...expected, params, mode: 'async' });
  const ready = await call('wait_job', { jobId: job.id, timeoutSec: 30 });
  assert.equal(ready.job.status, 'completed', JSON.stringify(ready));
  const history = await (await read('/api/history')).json();
  assert.deepEqual(Object.keys(history).sort(), [...before, job.promptId].sort());
  const row = history[job.promptId];
  assert.equal(row.prompt[2][2].inputs.format, 'flac');
  assert.equal(Object.hasOwn(row.prompt[2][2].inputs, 'format.quality'), false);
  const assets = Object.values(row.outputs[2]).flat().filter(f => f?.filename?.endsWith('.flac'));
  assert.equal(assets.length, 1);
  const { filename, subfolder, type } = assets[0];
  const bytes = Buffer.from(await (await read('/api/view?' + new URLSearchParams({ filename, subfolder, type }))).arrayBuffer());
  imageScript("import av,io,sys; c=av.open(io.BytesIO(sys.stdin.buffer.read())); s=c.streams.audio[0]; assert s.codec_context.name=='flac' and s.codec_context.sample_rate==16000 and s.codec_context.channels==1; a=list(c.decode(audio=0)); assert sum(f.samples for f in a)==3200; assert not any(f.to_ndarray().any() for f in a)", bytes);
  assert.equal((await call('validate_workflow', { ...expected })).valid, true, 'run must not rewrite the MP3 template');
  console.log('PASS stock CPU MP3→FLAC selector edit: plan counted one retired scalar, explicit inactive quality rejected without history writes, exact submitted FLAC payload recorded and 3,200 silent mono samples decoded at 16 kHz.');
}
