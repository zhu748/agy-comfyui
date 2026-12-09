import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TEXT_OUTPUT_LIMITS, captureTextOutput, listTextOutputNodes, readTextOutputChunk, textOutputCatalogRevision,
} from '../src/shared/text-output.ts';

test('retention only captures exact plain text or line arrays, including empty and multiline results', () => {
  assert.deepEqual(captureTextOutput(['one', '', '两行\nthree']), {
    text: 'one\n\n两行\nthree', completeness: 'complete', sourceUnits: 'one\n\n两行\nthree'.length,
  });
  assert.deepEqual(captureTextOutput(''), { text: '', completeness: 'complete', sourceUnits: 0 });
  for (const value of [{ text: 'not plain input' }, 13, false, null, ['first', { value: 'not plain' }], ['first', 2]]) {
    assert.equal(captureTextOutput(value), undefined);
  }
});

test('large line arrays stop at the retained prefix without inspecting discarded candidates', () => {
  const max = TEXT_OUTPUT_LIMITS.maxUnits;
  const accessed = [];
  const input = new Proxy([ 'a'.repeat(max - 3), '🐈界末', 'discarded', 'never read' ], {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) accessed.push(Number(key));
      return Reflect.get(target, key, receiver);
    },
  });
  assert.deepEqual(captureTextOutput(input), { text: 'a'.repeat(max - 3) + '\n🐈', completeness: 'truncated' });
  assert.deepEqual(accessed, [0, 1]);
  const split = 'a'.repeat(max - 1) + '🐈end';
  assert.deepEqual(captureTextOutput(split), { text: 'a'.repeat(max - 1), completeness: 'truncated', sourceUnits: split.length });
  assert.deepEqual(captureTextOutput('safe\ud83d', { sourceTruncated: true }), { text: 'safe', completeness: 'truncated' });
});

test('catalog caps retained nodes, never claims legacy text complete, and excludes arbitrary titles, dates and content', () => {
  const entries = Array.from({ length: 24 }, (_, i) => ({
    nodeId: String(i + 1), text: 'Private generated text',
    nodeTitle: 'Private title', author: 'Private author', updatedAt: '2026-12-09T00:00:00.000Z',
  }));
  const visible = listTextOutputNodes('job-a', entries);
  assert.equal(visible.length, TEXT_OUTPUT_LIMITS.maxNodes);
  assert.ok(visible.every(node => node.completeness === 'unknown_legacy' && node.storedUnits === entries[0].text.length));
  assert.ok(!JSON.stringify(visible).includes('Private'));
  assert.deepEqual(readTextOutputChunk('job-a', entries, '21'), { ok: false, code: 'NOT_FOUND' });
  assert.equal(listTextOutputNodes('job-a', [{ nodeId: '1', text: 'a'.repeat(8191) + '\ud83d' }])[0].storedUnits, 8191);
  const legacyRecut = listTextOutputNodes('job-a', [{ nodeId: '1', text: 'a'.repeat(8191) + '🤖suffix' }])[0];
  assert.equal(legacyRecut.storedUnits, 8191);
  assert.equal(legacyRecut.completeness, 'truncated');
  assert.equal(legacyRecut.sourceUnits, undefined);
  assert.equal(listTextOutputNodes('job-a', [{ nodeId: '1', text: 'x', completeness: 'complete', sourceUnits: 2 }])[0].completeness, 'truncated');
});

test('chunk continuation does not split a code point or falsely imply entire upstream result', () => {
  const prefix = 'a'.repeat(TEXT_OUTPUT_LIMITS.chunkUnits - 1) + '😀好尾';
  const rows = [{ nodeId: '7:4', text: prefix, completeness: 'truncated', sourceUnits: 5000 }];
  const first = readTextOutputChunk('job-b', rows, '7:4');
  assert.equal(first.ok, true);
  assert.equal(first.offset, 0);
  assert.equal(first.text.length, TEXT_OUTPUT_LIMITS.chunkUnits - 1);
  assert.equal(first.nextOffset, first.text.length);
  assert.equal(first.completeness, 'truncated');
  const bad = readTextOutputChunk('job-b', rows, '7:4', { offset: first.nextOffset + 1, expectedRevision: first.revision });
  assert.deepEqual(bad, { ok: false, code: 'INVALID_OFFSET', revision: first.revision, storedUnits: prefix.length, validOffset: first.nextOffset });
  const second = readTextOutputChunk('job-b', rows, '7:4', { offset: first.nextOffset, expectedRevision: first.revision });
  assert.equal(second.ok, true);
  assert.equal(first.text + second.text, prefix);
  assert.equal(second.nextOffset, undefined);
  assert.equal(second.completeness, 'truncated');
  assert.equal(second.sourceUnits, 5000);
  const minimum = readTextOutputChunk('job-b', rows, '7:4', { offset: first.nextOffset, limit: 1 });
  assert.equal(minimum.text, '😀');
  const dotted = 'subgraph:' + 'n.'.repeat(100);
  assert.equal(readTextOutputChunk('job-b', [{ nodeId: dotted, text: 'scope result' }], dotted).text, 'scope result');
});

test('revisions are stable with harmless polling metadata but bind to job, node, text and loss evidence', () => {
  const first = [{ nodeId: '4', text: 'saved text', completeness: 'complete', updatedAt: 'then' }];
  const later = [{ ...first[0], updatedAt: 'later' }];
  const [node] = listTextOutputNodes('job-a', first);
  assert.equal(listTextOutputNodes('job-a', later)[0].revision, node.revision);
  for (const [jobId, entry] of [
    ['job-b', first[0]],
    ['job-a', { ...first[0], nodeId: '5' }],
    ['job-a', { ...first[0], text: 'edited text' }],
    ['job-a', { ...first[0], completeness: 'truncated' }],
    ['job-a', { ...first[0], sourceUnits: 401 }],
  ]) assert.notEqual(listTextOutputNodes(jobId, [entry])[0].revision, node.revision);
  assert.equal(readTextOutputChunk('job-a', [{ ...first[0], text: 'edited text' }], '4', { expectedRevision: node.revision }).code, 'STALE_REVISION');
  assert.equal(textOutputCatalogRevision('job-a', [node], true), textOutputCatalogRevision('job-a', listTextOutputNodes('job-a', later), true));
  assert.notEqual(textOutputCatalogRevision('job-a', [node], true), textOutputCatalogRevision('job-a', [node], false));
});

test('snapshot disagreement changes metadata and revision without replacing the retained text', () => {
  const entries = [{ nodeId: '4', text: 'kept excerpt', completeness: 'complete' }];
  const [prior] = listTextOutputNodes('job-c', entries);
  const disputed = [{ ...entries[0], conflictingSnapshot: true }];
  const [current] = listTextOutputNodes('job-c', disputed);
  assert.equal(prior.conflictingSnapshot, undefined);
  assert.equal(current.conflictingSnapshot, true);
  assert.notEqual(current.revision, prior.revision);
  assert.equal(readTextOutputChunk('job-c', disputed, '4', { expectedRevision: prior.revision }).code, 'STALE_REVISION');
  const read = readTextOutputChunk('job-c', disputed, '4', { expectedRevision: current.revision });
  assert.equal(read.ok, true);
  assert.equal(read.text, entries[0].text);
  assert.equal(read.conflictingSnapshot, true);
});
