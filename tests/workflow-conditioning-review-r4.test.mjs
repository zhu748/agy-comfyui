import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectWorkflow } from '../src/scoped/library/graph.ts';
import { applyWorkflowParams, extractWorkflowParams } from '../src/workflows/params.ts';

for (const class_type of ['ControlNetApply', 'StyleModelApply', 'ReferenceLatent']) {
  test(`${class_type} preserves prompt role from its conditioning input rather than encoder order or title`, () => {
    const graph = {
      '1': { class_type: 'CLIPTextEncode', inputs: { text: 'unused experiment' } },
      '2': { class_type: 'CLIPTextEncode', _meta: { title: 'Negative (stale label)' }, inputs: { text: 'subject' } },
      '3': { class_type, inputs: { conditioning: ['2', 0] } },
      '4': { class_type: 'CLIPTextEncode', _meta: { title: 'Positive (stale label)' }, inputs: { text: 'artifacts' } },
      '5': { class_type, inputs: { conditioning: ['4', 0] } },
      '6': { class_type: 'KSampler', inputs: { positive: ['3', 0], negative: ['5', 0] } },
    };
    const { params } = extractWorkflowParams(graph);
    const { prompt } = applyWorkflowParams(graph, params, { prompt: 'new subject', negative_prompt: 'new exclusions' });
    assert.equal(prompt[1].inputs.text, 'unused experiment');
    assert.equal(prompt[2].inputs.text, 'new subject');
    assert.equal(prompt[4].inputs.text, 'new exclusions');
    const kinds = Object.fromEntries(inspectWorkflow(graph).parameters.map(p => [p.key, p.kind]));
    assert.deepEqual(kinds, { '1.text': 'prompt', '2.text': 'positive', '4.text': 'negative' });
  });
}
