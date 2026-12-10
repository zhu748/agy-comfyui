import assert from 'node:assert/strict';
import test from 'node:test';
import {
  workflowEditorChoices, workflowEditorParameterPage, workflowEditorValue, workflowParameterPage,
  WORKFLOW_EDITOR_LIMITS as limits,
} from '../src/workflows/parameter-page.ts';
import { enrichWorkflowParamsLive } from '../src/workflows/params.ts';

const parameter = (key, changes = {}) => ({
  key, nodeId: '17', inputName: 'seed', nodeType: 'KSampler', kind: 'seed', valueType: 'integer',
  currentValue: 7, defaultValue: 4, label: 'PRIVATE-STORED-LABEL', labelZh: 'PRIVATE-STORED-LABEL', ...changes,
});

test('trusted editor page reads only selected actual values and live declaration metadata', () => {
  const visitedGraph = [], visitedCatalog = [];
  const countTouches = (record, into) => new Proxy(record, { get(target, key, receiver) {
    into.push(key);
    return Reflect.get(target, key, receiver);
  } });
  const params = Array.from({ length: 300 }, (_, i) => parameter('seed-' + i, { nodeId: String(i), nodeType: 'Sampler' + i }));
  const graph = countTouches(Object.fromEntries(params.map((p, i) => [p.nodeId, { inputs: { seed: String(18446744073709551000n + BigInt(i)) } }])), visitedGraph);
  const catalog = countTouches(Object.fromEntries(params.map(p => [p.nodeType, { input: { required: { seed: ['INT', { min: 0, max: '18446744073709551615' }] } } }])), visitedCatalog);
  const page = workflowEditorParameterPage(params, { offset: 120, limit: 999, kind: 'seed', includeChoices: true }, catalog, graph);
  assert.equal(page.total, 300);
  assert.equal(page.items.length, limits.rows);
  assert.equal(page.nextOffset, 120 + limits.rows);
  assert.deepEqual(visitedGraph, Array.from({ length: limits.rows }, (_, i) => String(i + 120)));
  assert.deepEqual([...new Set(visitedCatalog)], visitedGraph.map(id => 'Sampler' + id));
  assert.ok(visitedCatalog.length <= limits.rows * 2);
  assert.deepEqual(page.items[0], {
    key: 'seed-120', nodeId: '120', inputName: 'seed', nodeType: 'Sampler120', editable: true,
    label: 'Seed', labelZh: '随机种子', currentValue: '18446744073709551120', defaultValue: 4, min: 0,
    kind: 'seed', valueType: 'integer', choiceSource: 'live',
  });
  assert.deepEqual(workflowEditorParameterPage(params, { exactKeys: ['seed-120', 'seed-15'] }, undefined, graph)
    .items.map(row => row.key), ['seed-15', 'seed-120']);
});

test('large app values are fetched exactly or marked omitted; normal parameter view remains redacted', () => {
  const text = 'private\n' + '山'.repeat(2700);
  const marker = 'DEFAULT-TEXT-MARKER';
  const params = [parameter('positive_prompt', {
    kind: 'positive_prompt', valueType: 'string', inputName: 'text', nodeType: 'CLIPTextEncode',
    currentValue: 'stale', defaultValue: marker, choices: ['PROMPT-OPTION-SECRET'],
  })];
  const graph = { 17: { inputs: { text } } };
  const editor = workflowEditorParameterPage(params, {}, undefined, graph);
  assert.equal(editor.items[0].defaultValue, marker);
  assert.equal(editor.items[0].currentValue, undefined);
  assert.deepEqual(editor.items[0].omittedValues, ['currentValue']);
  assert.deepEqual(workflowEditorValue(params, 'positive_prompt', graph), {
    key: 'positive_prompt', editable: true, currentValue: text, defaultValue: marker,
  });
  const enormous = { 17: { inputs: { text: 'x'.repeat(limits.valueBytes + 1) } } };
  assert.deepEqual(workflowEditorValue(params, 'positive_prompt', enormous), {
    key: 'positive_prompt', editable: true, defaultValue: marker, omittedValues: ['currentValue'],
  });
  const linked = { 17: { inputs: { text: ['8', 0] } } };
  assert.equal(workflowEditorParameterPage(params, {}, undefined, linked).items[0].editable, false);
  assert.equal(workflowEditorValue(params, 'positive_prompt', linked), undefined);
  assert.equal(workflowEditorChoices(params, 'positive_prompt', {}, undefined, linked), undefined);
  assert.equal(workflowEditorValue(params, 'partial-key', graph), undefined);
  const redacted = JSON.stringify(workflowParameterPage(params, { includeChoices: true }));
  for (const value of [marker, 'PRIVATE-STORED-LABEL', 'PROMPT-OPTION-SECRET', 'stale']) assert.ok(!redacted.includes(value));
  assert.deepEqual(workflowEditorChoices(params, 'positive_prompt'), {
    key: 'positive_prompt', total: 1, offset: 0, limit: 16, items: [], omittedCount: 0, source: 'saved', choiceValuesOmitted: 'prompt',
  });
});

test('exact choice pages read only their window, even after the 500th choice', () => {
  const indices = [];
  const options = new Proxy(Array.from({ length: 700 }, (_, i) => 'option-' + i), { get(target, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) indices.push(Number(key));
    return Reflect.get(target, key, receiver);
  } });
  const params = [parameter('model', { kind: 'model', valueType: 'string', inputName: 'file' })];
  const catalog = { KSampler: { input: { optional: { file: ['COMBO', { options }] } } } };
  const page = workflowEditorParameterPage(params, {}, catalog);
  assert.equal(page.items[0].choiceCount, 700);
  assert.deepEqual(indices, []);
  const exact = workflowEditorChoices(params, 'model', { offset: 610, limit: 2 }, catalog);
  assert.deepEqual(exact, { key: 'model', total: 700, offset: 610, limit: 2, nextOffset: 612,
    items: ['option-610', 'option-611'], omittedCount: 0, source: 'live' });
  assert.deepEqual(indices, [610, 611]);
});

test('legacy enum enrichment reads only 500 items; dynamic selectors also honor their execution bound', () => {
  const makeOptions = (dynamic, count = 5000) => {
    const seen = [];
    const options = new Proxy(Array.from({ length: count }, (_, i) => dynamic ? { key: String(i) } : String(i)), {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) seen.push(Number(key));
        return Reflect.get(target, key, receiver);
      },
    });
    return { options, seen };
  };
  for (const type of ['LEGACY', 'COMBO']) {
    const { options, seen } = makeOptions(false);
    const spec = type === 'LEGACY' ? [options] : [type, { options }];
    const parameters = [parameter('model', { inputName: 'file' })];
    const catalog = { KSampler: { input: { required: { file: spec } } } };
    const [enriched] = enrichWorkflowParamsLive(parameters, catalog);
    assert.equal(enriched.choices.length, 500);
    assert.equal(enriched.choices.at(-1), '499');
    assert.deepEqual(seen, Array.from({ length: 500 }, (_, i) => i));
  }
  for (const count of [2048, 2049]) {
    const { options, seen } = makeOptions(true, count);
    const parameters = [parameter('model', { inputName: 'file' })];
    const spec = ['COMFY_DYNAMICCOMBO_V3', { options }];
    const catalog = { KSampler: { input: { required: { file: spec } } } };
    const [enriched] = enrichWorkflowParamsLive(parameters, catalog);
    if (count === 2048) {
      assert.equal(enriched.choices.length, 500);
      // A duplicate can be anywhere in the bounded schema, even after index 499.
      assert.deepEqual(seen, Array.from({ length: count }, (_, i) => i));
    } else {
      assert.equal(enriched.choices, undefined);
      assert.deepEqual(seen, []);
    }
  }
});
