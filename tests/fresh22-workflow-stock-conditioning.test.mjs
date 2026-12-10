import assert from 'node:assert/strict';
import test from 'node:test';
import { extractWorkflowParams, applyWorkflowParams } from '../src/workflows/params.ts';
import { inspectWorkflow, validateWorkflow } from '../src/scoped/library/graph.ts';

const node = (class_type, inputs, title) => ({ class_type, inputs, ...(title ? { _meta: { title } } : {}) });
const cases = [
  ['CLIPTextEncodeSD3', ['clip_l', 'clip_g', 't5xxl']],
  ['CLIPTextEncodeHiDream', ['clip_l', 'clip_g', 't5xxl', 'llama']],
  ['CLIPTextEncodeHunyuanDiT', ['bert', 'mt5xl']],
  ['CLIPTextEncodeKandinsky5', ['clip_l', 'qwen25_7b']],
  ['CLIPTextEncodeLumina2', ['user_prompt']],
  ['CLIPTextEncodePixArtAlpha', ['text']],
];
const aliases = (role, field) => role + '_' + (field === 'text' ? 'prompt' : field);
const text = (names, prefix) => Object.fromEntries(names.map(name => [name, prefix + ' ' + name]));

test('stock text encoder fields are surfaced with wired roles rather than titles, in both graph control lanes', () => {
  for (const [cls, fields] of cases) {
    const graph = {
      1: node(cls, text(fields, 'positive'), 'Incorrect: Negative'),
      2: node(cls, text(fields, 'negative'), 'Incorrect: Positive'),
      3: node('KSampler', { positive: ['1', 0], negative: ['2', 0] }),
      4: node('VAEDecode', { samples: ['3', 0] }),
      5: node('SaveImage', { images: ['4', 0], filename_prefix: 'test' }),
      6: node(cls, text(fields, 'detached'), 'Detached positive'),
    };
    const { params } = extractWorkflowParams(graph);
    const inspected = inspectWorkflow(graph).parameters;
    for (const field of fields) {
      assert.equal(params.find(p => p.key === aliases('positive', field))?.nodeId, '1', cls + '.' + field);
      assert.equal(params.find(p => p.key === aliases('negative', field))?.nodeId, '2', cls + '.' + field);
      assert.equal(inspected.find(p => p.key === '1.' + field)?.kind, 'positive');
      assert.equal(inspected.find(p => p.key === '2.' + field)?.kind, 'negative');
      assert.equal(inspected.find(p => p.key === '6.' + field)?.kind, 'prompt');
    }
    assert.equal(validateWorkflow(graph).valid, true, cls + ' should be recognized for ordinary local validation');
    const field = fields.at(-1);
    const change = applyWorkflowParams(graph, params, { [aliases('positive', field)]: 'changed' });
    assert.deepEqual(change.prompt[1].inputs, { ...graph[1].inputs, [field]: 'changed' });
    assert.deepEqual(change.prompt[2], graph[2]);
    assert.deepEqual(change.prompt[6], graph[6]);
    if (fields.length > 1) assert.throws(() => applyWorkflowParams(graph, params, { prompt: 'ambiguous' }), /不唯一/);
    assert.deepEqual(graph[1].inputs, text(fields, 'positive'));
  }
});

test('stock field aliases refuse ambiguous active inputs; exact text edits never rewrite a cable', () => {
  const graph = {
    1: node('CLIPTextEncodeSD3', { clip_l: 'a', clip_g: ['2', 0], t5xxl: 'b' }),
    2: node('PrimitiveStringMultiline', { value: 'primitive' }),
    3: node('CLIPTextEncodeHiDream', { clip_l: 'c', clip_g: 'd', t5xxl: 'e', llama: 'f' }),
    4: node('ConditioningCombine', { conditioning_1: ['1', 0], conditioning_2: ['3', 0] }),
    5: node('KSampler', { positive: ['4', 0] }),
  };
  const { params } = extractWorkflowParams(graph);
  assert.ok(!params.some(p => p.nodeId === '1' && p.inputName === 'clip_g'));
  assert.ok(!params.some(p => p.key === 'positive_clip_l' || p.key === 'positive_t5xxl'));
  assert.throws(() => applyWorkflowParams(graph, params, { positive_clip_l: 'wrong' }), /不唯一/);
  assert.throws(() => applyWorkflowParams(graph, params, { positive_t5xxl: 'wrong' }), /不唯一/);
  assert.equal(applyWorkflowParams(graph, params, { positive_llama: 'right' }).prompt[3].inputs.llama, 'right');
  const edited = applyWorkflowParams(graph, params, { '2.value': 'right' }).prompt;
  assert.deepEqual(edited[1].inputs.clip_g, ['2', 0]);
  assert.equal(edited[2].inputs.value, 'right');
});
