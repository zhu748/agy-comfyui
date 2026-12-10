import assert from 'node:assert/strict';
import test from 'node:test';
import { convertWorkflowToApi } from '../src/workflows/convert.ts';
import { audioCanvas, videoCanvas } from './real/fresh30-workflow-stock-export-widgets.mjs';

function withVideoWidgets(values, names=['filename_prefix','format','format.codec','format.codec.encoding','format.codec.encoding.crf']) {
  const graph=videoCanvas(), node=graph.nodes[2];
  node.widgets_values=values;
  node.widgets_values_named=Object.fromEntries(values.map((value,i)=>[names[i],value]));
  return graph;
}

test('offline named evidence retains the modern SaveVideo selector path instead of constructing the legacy root codec', () => {
  const { apiPrompt } = convertWorkflowToApi(videoCanvas());
  assert.deepEqual(apiPrompt['3'].inputs, {
    filename_prefix: 'fresh30/browser', format: 'mp4', 'format.codec': 'h264',
    'format.codec.encoding': 're-encode', 'format.codec.encoding.crf': 22, codec: 'auto', video: ['2', 0],
  });
  const simple = withVideoWidgets(['fresh30/nested', 'mp4', 'auto']);
  assert.deepEqual(convertWorkflowToApi(simple).apiPrompt['3'].inputs, {
    filename_prefix: 'fresh30/nested', format: 'mp4', 'format.codec': 'auto', video: ['2', 0],
  });
  delete simple.nodes[2].widgets_values_named;
  assert.equal(convertWorkflowToApi(simple).apiPrompt['3'].inputs.codec, 'auto', 'unlabelled legacy Three-widget form stays compatible');
});

test('offline SaveAudioAdvanced preserves only widgets from its known active format', () => {
  assert.deepEqual(convertWorkflowToApi(audioCanvas('mp3', '320k')).apiPrompt['2'].inputs,
    { filename_prefix: 'audio/ComfyUI', format: 'mp3', 'format.quality': '320k', audio: ['1', 0] });
  assert.deepEqual(convertWorkflowToApi(audioCanvas('flac')).apiPrompt['2'].inputs,
    { filename_prefix: 'audio/ComfyUI', format: 'flac', audio: ['1', 0] });
  for (const canvas of [audioCanvas('flac', '320k'), audioCanvas('opus'), audioCanvas('mp3','96k'), audioCanvas('unknown')])
    assert.throws(() => convertWorkflowToApi(canvas), /Export Workflow \(API\)/);
});

test('unknown, inactive, or contradictory named video widgets fail rather than switching codec silently', () => {
  const video = videoCanvas();
  video.nodes[2].widgets_values_named['format.codec'] = 'av1';
  assert.throws(() => convertWorkflowToApi(video), /Export Workflow \(API\)/);
  assert.throws(() => convertWorkflowToApi(withVideoWidgets(['fresh30/nested','mov','h264'])), /Export Workflow \(API\)/);
  assert.throws(() => convertWorkflowToApi(withVideoWidgets(['fresh30/nested','mp4','h264','re-encode'])), /Export Workflow \(API\)/);
  assert.throws(() => convertWorkflowToApi(withVideoWidgets(['fresh30/nested','mp4','h264','re-encode',52])), /Export Workflow \(API\)/);
});
