import assert from 'node:assert/strict';
import test from 'node:test';
import { workflowParameterPage, WORKFLOW_PARAMETER_PAGE_LIMITS as limits } from '../src/workflows/parameter-page.ts';

const marker = 'PRIVATE-PROMPT-OR-TITLE-NOT-FOR-CATALOG';
const parameter = (key, values = {}) => ({
  key, nodeId: '17', inputName: 'seed', nodeType: 'KSampler', kind: 'seed', valueType: 'integer',
  label: marker, labelZh: marker, nodeTitle: marker, description: marker, defaultValue: marker, currentValue: marker,
  ...values,
});

test('workflow parameter pages retain canonical ordering and accurate totals and cursors', () => {
  const params = Array.from({ length: 80 }, (_, i) => parameter('key-' + i, i % 2
    ? { kind: 'steps', inputName: 'steps' } : {}));
  const first = workflowParameterPage(params, { search: '  随机种子 ', limit: 3 });
  assert.equal(first.total, 40);
  assert.equal(first.nextOffset, 3);
  assert.deepEqual(first.items.map(row => row.key), ['key-0', 'key-2', 'key-4']);
  const second = workflowParameterPage(params, { search: 'SEED', offset: first.nextOffset, limit: 3 });
  assert.deepEqual(second.items.map(row => row.key), ['key-6', 'key-8', 'key-10']);
  assert.equal(second.nextOffset, 6);
  assert.deepEqual(workflowParameterPage(params, { search: 'seed', offset: 39 }).items.map(row => row.key), ['key-78']);
  const before = workflowParameterPage(params, { offset: 90, limit: 1000 });
  assert.deepEqual(before, { total: 80, offset: 90, limit: 32, items: [] });
  assert.equal(workflowParameterPage(params, { search: 'ksampler' }).total, 80);
  assert.equal(workflowParameterPage(params, { search: marker }).total, 0);
  assert.equal(JSON.stringify(first).includes(marker), false);
  assert.throws(() => workflowParameterPage(params, { search: 'x'.repeat(limits.searchLength + 1) }), RangeError);
});

test('enum choices are opt-in and omissions advance raw item offsets without returning guessed values', () => {
  const options = ['starter', 'ö'.repeat(limits.choiceBytes), 'other', 'quoted"name', ''];
  const params = [parameter('checkpoint', { kind: 'model', valueType: 'string', choices: options }),
    parameter('positive_prompt', { kind: 'positive_prompt', valueType: 'string', choices: [marker] }),
    parameter('empty', { choices: [] })];
  const baseline = workflowParameterPage(params);
  assert.ok(!baseline.items.some(row => 'choicePage' in row));
  assert.deepEqual(baseline.items.map(row => row.choiceCount), [5, 1, 0]);
  const first = workflowParameterPage(params, { includeChoices: true, choiceLimit: 2 });
  assert.deepEqual(first.items[0].choicePage, { offset: 0, limit: 2, items: ['starter'], omittedCount: 1, nextOffset: 2 });
  assert.deepEqual(first.items[2].choicePage, { offset: 0, limit: 2, items: [], omittedCount: 0 });
  assert.equal(first.items[1].choiceValuesOmitted, 'prompt');
  assert.equal(first.items[1].choicePage, undefined);
  assert.ok(!JSON.stringify(first).includes(marker));
  const second = workflowParameterPage(params, { includeChoices: true, choiceOffset: first.items[0].choicePage.nextOffset, choiceLimit: 2 });
  assert.deepEqual(second.items[0].choicePage, { offset: 2, limit: 2, items: ['other', 'quoted"name'], omittedCount: 0, nextOffset: 4 });
  const third = workflowParameterPage(params, { includeChoices: true, choiceOffset: 4, choiceLimit: 2 });
  assert.deepEqual(third.items[0].choicePage, { offset: 4, limit: 2, items: [''], omittedCount: 0 });
  assert.deepEqual(options, ['starter', 'ö'.repeat(limits.choiceBytes), 'other', 'quoted"name', '']);
});

test('unrepresentable node and input identifiers are omitted rather than returned as fake override keys', () => {
  const longKey = 'param_' + '超'.repeat(limits.identifierBytes);
  const inputName = 'input\nname';
  const exactNodeId = 'node:a_b';
  const result = workflowParameterPage([parameter(longKey, { inputName, nodeId: exactNodeId })]);
  assert.deepEqual(result.items, [{
    kind: 'seed', valueType: 'integer', semanticLabel: 'Seed', semanticLabelZh: '随机种子',
    nodeId: exactNodeId, nodeType: 'KSampler', omittedIdentifiers: ['key', 'inputName'],
  }]);
  assert.ok(!JSON.stringify(result).includes(longKey.slice(0, 20)));
});

test('maximal pages remain bounded even when each identifier and choice is near its encoded byte budget', () => {
  const id = 'x'.repeat(limits.identifierBytes - 5);
  const literal = '\\'.repeat((limits.choiceBytes - 2) / 2);
  const parameters = Array.from({ length: 80 }, (_, i) => parameter(id + i, {
    nodeType: id, nodeId: id, inputName: id, choices: Array.from({ length: 13 }, () => literal),
  }));
  const page = workflowParameterPage(parameters, { limit: 1000, includeChoices: true, choiceLimit: 1000 });
  assert.equal(page.items.length, limits.limit);
  assert.equal(page.items[0].choicePage.items.length, limits.choiceLimit);
  assert.equal(page.nextOffset, limits.limit);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 150 * 1024);
});

test('live enums can page past 500 and only visit values in the requested window', () => {
  const read = [];
  const values = new Proxy(Array.from({ length: 600 }, (_, i) => 'live-model-' + i), {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) read.push(Number(key));
      return Reflect.get(target, key, receiver);
    },
  });
  const params = [
    parameter('model', { kind: 'model', valueType: 'string', inputName: 'ckpt_name', choices: ['old-model'] }),
    parameter('sampler', { kind: 'sampler', valueType: 'string', inputName: 'sampler_name' }),
    parameter('steps', { kind: 'steps', inputName: 'steps', choices: ['obsolete-steps'] }),
    parameter('retired', { inputName: 'retired', choices: ['saved-only'] }),
    parameter('unknown', { inputName: 'unknown' }),
    parameter('positive_prompt', { inputName: 'text', kind: 'positive_prompt', valueType: 'string' }),
    parameter('format', { inputName: 'format', kind: 'string', valueType: 'string' }),
  ];
  const catalog = { KSampler: { input: {
    required: {
      ckpt_name: ['COMBO', { options: values }],
      sampler_name: [['euler', 'heun']],
      steps: ['INT', { min: 1, max: 100 }],
      text: ['COMBO', { options: [marker] }],
    },
    optional: {
      format: ['COMFY_DYNAMICCOMBO_V3', { options: [{ key: 'mp4' }, { key: 'webm' }] }],
    },
  } } };

  const countOnly = workflowParameterPage(params, { search: 'model' }, catalog);
  assert.deepEqual(read, []);
  assert.equal(countOnly.items[0].choiceCount, 600);
  assert.equal(countOnly.items[0].choiceSource, 'live');

  const partial = workflowParameterPage(params, { search: 'model', includeChoices: true, choiceOffset: 596, choiceLimit: 3 }, catalog);
  assert.deepEqual(read, [596, 597, 598]);
  assert.deepEqual(partial.items[0].choicePage, {
    offset: 596, limit: 3, items: ['live-model-596', 'live-model-597', 'live-model-598'], omittedCount: 0, nextOffset: 599,
  });

  const rest = workflowParameterPage(params, { offset: 1, includeChoices: true }, catalog);
  assert.deepEqual(read, [596, 597, 598]);
  assert.equal(rest.items[0].choiceSource, 'live');
  assert.deepEqual(rest.items[0].choicePage.items, ['euler', 'heun']);
  assert.equal(rest.items[1].choiceSource, 'live');
  assert.equal(rest.items[1].choiceCount, undefined);
  assert.equal(rest.items[1].choicePage, undefined);
  assert.equal(rest.items[2].choiceSource, 'saved');
  assert.deepEqual(rest.items[2].choicePage.items, ['saved-only']);
  assert.equal(rest.items[3].choiceSource, 'unavailable');
  assert.equal(rest.items[4].choiceSource, 'live');
  assert.equal(rest.items[4].choiceValuesOmitted, 'prompt');
  assert.deepEqual(rest.items[5].choicePage.items, ['mp4', 'webm']);
  assert.ok(!JSON.stringify(rest).includes(marker));
});
