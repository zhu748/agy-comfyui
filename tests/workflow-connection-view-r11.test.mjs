import assert from 'node:assert/strict';
import test from 'node:test';
import { WORKFLOW_CONNECTION_LIMITS as limits, workflowConnectionView } from '../src/workflows/connection-view.ts';

const node = (class_type, inputs = {}) => ({ class_type, inputs, _meta: { title: 'PRIVATE TITLE' } });
const schema = (input = {}, output = ['IMAGE'], extension = {}) =>
  ({ input: { required: input }, output, output_is_list: output.map(() => false), python_module: 'nodes', ...extension });
const currentGraph = {
  '1': node('EmptyImage', { width: 128, height: 96 }),
  '2': node('ImageScale', { image: ['1', 0], width: 256, private_comment: 'SECRET INPUT VALUE' }),
  '3': node('ImageScale', { image: ['2', 0] }),
  '4': node('ImageScale', { image: ['3', 0] }),
  '5': node('EmptyImage'),
  '6': node('VAEDecode'),
  '7': node('ImageScaleBy', { image: ['8', 0] }),
  '8': node('ImageCrop', { image: ['7', 0] }),
  '9': node('ImageBatch', { image1: ['7', 0] }),
  '10': node('UnreviewedCustom'),
  '11': node('ImageCompositeMasked'),
  '12': node('ImageUpscaleWithModel'),
  '13': node('ImageFromBatch'),
  '14': node('GetVideoComponents'),
};
const catalog = {
  EmptyImage: schema({ width: ['INT', { default: 128 }] }),
  ImageScale: schema({ image: ['IMAGE'], width: ['INT', { default: 256 }], crop: [['disabled', 'center']] }),
  VAEDecode: schema({}, ['IMAGE'], { output_is_list: [true] }),
  ImageScaleBy: schema({ image: ['IMAGE'] }),
  ImageCrop: schema({ image: ['IMAGE'] }),
  ImageBatch: schema({ image1: ['IMAGE'] }),
  UnreviewedCustom: schema(),
  ImageCompositeMasked: schema({}, ['IMAGE'], { api_node: true }),
  ImageUpscaleWithModel: schema({}, ['IMAGE'], { python_module: 'custom_nodes.same_name' }),
  ImageFromBatch: schema({}, ['IMAGE,MASK']),
  GetVideoComponents: schema({}, ['IMAGE'], { output_is_list: undefined }),
};

test('exact graph source suggestions exclude self, descendants, cyclic dependencies, list/unknown and unreviewed nodes', () => {
  const request = { targetNodeId: '2', inputName: 'image' };
  const result = workflowConnectionView(currentGraph, catalog, request);
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'sources');
  assert.equal(result.existingCycle, true);
  assert.deepEqual(result.target, {
    inputName: 'image', current: { state: 'linked', sourceNodeId: '1', sourceSlot: 0 },
    required: true, declaration: 'concrete', declaredType: 'IMAGE',
  });
  assert.deepEqual(result.items, [{ nodeId: '1', slot: 0, type: 'IMAGE' }, { nodeId: '5', slot: 0, type: 'IMAGE' }]);
  assert.equal(result.unclassifiedSources, 4);
  assert.equal(result.unclassifiedSlots, 2);
  for (const value of ['PRIVATE TITLE', 'SECRET INPUT VALUE', 'UnreviewedCustom', 'custom_nodes']) assert.ok(!JSON.stringify(result).includes(value));
});

test('port discovery does not expose literals and will not suggest wildcard, combo, list or ordinary widget wiring', () => {
  const graph = {
    '1': node('EmptyImage'),
    '2': node('ImageScale', { image: ['1', 0], width: 1920, crop: 'SECRET MODE', unused: null, ignored_object: { hidden: 'SECRET OBJECT' } }),
  };
  const live = { ...catalog, ImageScale: schema({
    image: ['IMAGE'], width: ['INT'], crop: ['COMBO', { options: ['SECRET OPTION'] }], wildcard: ['*'],
    apply: ['IMAGE', { input_is_list: true }], lazy: ['IMAGE', { lazy: true }],
  }) };
  const ports = workflowConnectionView(graph, live, { targetNodeId: '2' });
  assert.equal(ports.kind, 'inputs');
  assert.equal(ports.total, 8);
  const byName = Object.fromEntries(ports.items.map(p => [p.inputName, p]));
  assert.deepEqual(byName.width.current, { state: 'literal' });
  assert.equal(byName.width.declaration, 'literal_only');
  assert.deepEqual(byName.ignored_object.current, { state: 'unknown' });
  assert.equal(byName.unused.declaration, 'not_declared');
  for (const name of ['crop', 'wildcard', 'apply', 'lazy']) {
    assert.equal(byName[name].declaration, 'unknown_socket');
    assert.deepEqual(workflowConnectionView(graph, live, { targetNodeId: '2', inputName: name }).items, []);
  }
  for (const value of ['SECRET', '1920']) assert.ok(!JSON.stringify({ ...ports, revision: '' }).includes(value));
  const offline = workflowConnectionView(graph, {}, { targetNodeId: '2', inputName: 'image' });
  assert.equal(offline.catalogState, 'unavailable');
  assert.equal(offline.target.current.state, 'linked');
  assert.equal(offline.target.declaration, 'unknown_catalog');
  assert.deepEqual(offline.items, []);
});

test('paging binds the relevant graph/slot evidence and caller scope, not unrelated literals or pages', () => {
  const request = { targetNodeId: '2', inputName: 'image', limit: 1, revisionScope: 'stable template and device' };
  const first = workflowConnectionView(currentGraph, catalog, request);
  const second = workflowConnectionView(currentGraph, catalog, { ...request, offset: first.nextOffset, expectedRevision: first.revision });
  assert.equal(first.nextOffset, 1);
  assert.deepEqual(second.items, [{ nodeId: '5', slot: 0, type: 'IMAGE' }]);
  assert.equal(second.revision, first.revision);
  assert.equal(second.nextOffset, undefined);
  const changedLiteral = { ...currentGraph, '2': node('ImageScale', { ...currentGraph['2'].inputs, private_comment: 'NEW SECRET' }) };
  assert.equal(workflowConnectionView(changedLiteral, catalog, request).revision, first.revision);
  const changedCatalog = { ...catalog, EmptyImage: schema({}, ['MASK']) };
  assert.equal(workflowConnectionView(currentGraph, changedCatalog, { ...request, offset: 1, expectedRevision: first.revision }).code, 'STALE_REVISION');
  assert.equal(workflowConnectionView(currentGraph, catalog, { ...request, revisionScope: 'other endpoint', expectedRevision: first.revision }).code, 'STALE_REVISION');
});

test('malformed or oversized graphs fail closed for topology, and outputs remain bounded', () => {
  const bad = { ...currentGraph, '2': node('ImageScale', { image: ['absent', 0] }) };
  const request = { targetNodeId: '2', inputName: 'image' };
  const malformed = workflowConnectionView(bad, catalog, request);
  assert.equal(malformed.graphState, 'malformed');
  assert.equal(malformed.incomplete, true);
  assert.equal(malformed.target.current.state, 'invalid_link');
  assert.deepEqual(malformed.items, []);
  const tooMany = { ...currentGraph, ...Object.fromEntries(Array.from({ length: limits.nodes }, (_, i) => ['n' + i, node('EmptyImage')])) };
  const oversized = workflowConnectionView(tooMany, catalog, request);
  assert.equal(oversized.graphState, 'scan_limited');
  assert.deepEqual(oversized.items, []);

  const candidates = {
    '2': node('ImageScale', {}),
    ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => ['n' + i, node('EmptyImage')])),
  };
  const lots = { ...catalog, EmptyImage: schema({}, Array.from({ length: limits.outputSlots + 3 }, () => 'IMAGE')) };
  const page = workflowConnectionView(candidates, lots, request);
  assert.equal(page.incomplete, true);
  assert.equal(page.total, limits.candidates);
  assert.equal(page.items.length, limits.page);
  assert.equal(page.nextOffset, limits.page);
  assert.equal(workflowConnectionView(currentGraph, catalog, { ...request, targetNodeId: 'none' }).code, 'TARGET_NOT_FOUND');
  assert.equal(workflowConnectionView(currentGraph, catalog, { ...request, inputName: '../no' }).code, 'INVALID_TARGET');
});
