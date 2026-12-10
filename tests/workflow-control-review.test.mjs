import assert from 'node:assert/strict';
import test from 'node:test';
import { validateWorkflow } from '../src/workflows/analyze.ts';
import { convertWorkflowToApi } from '../src/workflows/convert.ts';
import { applyWorkflowParams, enrichWorkflowParamsLive, extractWorkflowParams } from '../src/workflows/params.ts';
import { inspectWorkflow, normalizeWorkflow, workflowFormat } from '../src/scoped/library/graph.ts';

test('both workflow routes prefer a real API prompt over any canvas from a combined export', () => {
  const canvas = { nodes: [{ id: 1, type: 'PreviewImage' }], links: [] };
  const prompt = { '7': { class_type: 'PreviewImage', inputs: { images: ['3', 0] } } };
  for (const combined of [{ output: prompt, workflow: canvas }, { output: canvas, prompt }, { ...canvas, output: prompt }]) {
    assert.deepEqual(convertWorkflowToApi(combined), { format: 'api', apiPrompt: prompt });
    assert.equal(workflowFormat(combined), 'api');
    assert.deepEqual({ ...normalizeWorkflow(combined) }, prompt);
  }
  assert.equal(workflowFormat({ workflow: canvas }), 'ui');
  assert.throws(() => normalizeWorkflow({ workflow: canvas }), /API Format/);
});

test('offline canvas imports preserve EmptyImage, LoadVideo and LoadAudio widgets', () => {
  const canvas = {
    nodes: [
      { id: 1, type: 'EmptyImage', widgets_values: [80, 160, 2, 0x22aa22] },
      { id: 2, type: 'LoadVideo', widgets_values: ['input.mp4', 'upload control'] },
      { id: 3, type: 'LoadAudio', widgets_values: ['sound.wav', 'upload control'] },
      { id: 4, type: 'LoadVideo' },
    ],
    links: [],
  };
  const { apiPrompt } = convertWorkflowToApi(canvas);
  assert.deepEqual(apiPrompt[1].inputs, { width: 80, height: 160, batch_size: 2, color: 0x22aa22 });
  assert.deepEqual(apiPrompt[2].inputs, { file: 'input.mp4' });
  assert.deepEqual(apiPrompt[3].inputs, { audio: 'sound.wav' });
  const { params, loadArea } = extractWorkflowParams(apiPrompt);
  assert.deepEqual(loadArea.map(({ slotId, inputName, filename }) => [slotId, inputName, filename]), [
    ['video_1', 'file', 'input.mp4'], ['audio_1', 'audio', 'sound.wav'], ['video_2', 'file', undefined],
  ]);
  assert.deepEqual(applyWorkflowParams(apiPrompt, params, { video_2: 'replacement.mp4' }).prompt[4].inputs,
    { file: 'replacement.mp4' });
});

test('DualCFGGuider conditioning beats disconnected canvas text for native and scoped prompt controls', () => {
  const graph = {
    '1': { class_type: 'CLIPTextEncode', inputs: { text: 'unused' } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: 'subject' }, _meta: { title: 'Negative (incorrect)' } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: 'style' } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: 'artifacts' } },
    '5': { class_type: 'FluxGuidance', inputs: { conditioning: ['2', 0] } },
    '6': { class_type: 'DualCFGGuider', inputs: { cond1: ['5', 0], cond2: ['3', 0], negative: ['4', 0] } },
  };
  const { params } = extractWorkflowParams(graph);
  // Both cond1 and cond2 are active positive inputs. Do not choose one
  // because of its title, insertion order, or the old shorthand.
  assert.throws(() => applyWorkflowParams(graph, params, { prompt: 'replacement' }), /不唯一/);
  const { prompt } = applyWorkflowParams(graph, params, { '2.text': 'replacement' });
  assert.equal(prompt[1].inputs.text, 'unused');
  assert.equal(prompt[2].inputs.text, 'replacement');
  assert.equal(prompt[3].inputs.text, 'style');
  assert.equal(params.find(p => p.nodeId === '2').kind, 'positive_prompt');
  assert.equal(params.find(p => p.nodeId === '3').kind, 'positive_prompt');
  assert.equal(params.find(p => p.key === 'negative_prompt').nodeId, '4');
  const guarded = Object.fromEntries(inspectWorkflow(graph).parameters.map(p => [p.key, p.kind]));
  assert.deepEqual(guarded, { '1.text': 'prompt', '2.text': 'positive', '3.text': 'positive', '4.text': 'negative' });
});

test('duplicate node IDs are rejected before overwriting or flattening a canvas', () => {
  const duplicate = { nodes: [{ id: 1, type: 'EmptyImage' }, { id: '1', type: 'EmptyImage' }], links: [] };
  assert.throws(() => convertWorkflowToApi(duplicate), /Duplicate canvas node 1.*Export Workflow/);
  const nested = {
    nodes: [{ id: 2, type: 'Example' }], links: [],
    definitions: { subgraphs: [{ ...duplicate, id: 'Example' }] },
  };
  assert.throws(() => convertWorkflowToApi(nested), /Duplicate canvas node 1.*Export Workflow/);
});

test('agent parameter metadata refreshes numeric bounds and empty or dynamic combo choices', () => {
  const graph = {
    '1': { class_type: 'KSampler', inputs: { steps: 5, scheduler: 'normal' } },
    '2': { class_type: 'SaveVideo', inputs: { format: 'mp4' } },
  };
  const { params } = extractWorkflowParams(graph);
  const initial = enrichWorkflowParamsLive(params, { KSampler: { input: { required: {
    scheduler: [['normal']],
  } } } });
  assert.deepEqual(initial.find(p => p.key === 'scheduler').choices, ['normal']);
  const refreshed = enrichWorkflowParamsLive(initial, {
    KSampler: { input: { required: { steps: ['INT', { min: 1, max: 20, step: 2 }], scheduler: ['COMBO', { options: [] }] } } },
    SaveVideo: { input: { required: { format: ['COMFY_DYNAMICCOMBO_V3', { options: [{ key: 'mp4' }, { key: 'webm' }] }] } } },
  });
  const steps = refreshed.find(p => p.key === 'steps');
  assert.deepEqual([steps.min, steps.max, steps.step], [1, 20, 2]);
  assert.deepEqual(refreshed.find(p => p.key === 'scheduler').choices, []);
  assert.deepEqual(refreshed.find(p => p.key === 'video_format').choices, ['mp4', 'webm']);
});

test('native workflow validation checks catalog availability only once per graph', () => {
  const graph = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [String(i + 1), {
    class_type: i === 0 ? 'MissingNode' : 'EmptyImage', inputs: { width: 64, height: 64 },
  }]));
  let enumerations = 0;
  const catalog = Object.fromEntries(Array.from({ length: 1024 }, (_, i) => [`Other${i}`, {}]));
  catalog.EmptyImage = { output_node: false };
  const objectInfo = new Proxy(catalog, {
    ownKeys(target) {
      enumerations++;
      return Reflect.ownKeys(target);
    },
  });

  const result = validateWorkflow(graph, { objectInfo });
  assert.equal(enumerations, 1);
  assert.equal(result.nodeCount, 24);
  assert.deepEqual(result.missingNodes, ['MissingNode']);
  assert.deepEqual(validateWorkflow(graph, { objectInfo: {} }).missingNodes, []);
});
