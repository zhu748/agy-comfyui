import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareWorkflowEdgeVariant, workflowConnectionView, WORKFLOW_CONNECTION_LIMITS as limits } from '../src/workflows/connection-view.ts';

const node = (class_type, inputs = {}) => ({ class_type, inputs, _meta: { title: 'PRIVATE TITLE AND AUTHOR NOTE' } });
const schema = (input = {}, output = ['IMAGE']) => ({ input: { required: input }, output, output_is_list: output.map(() => false), python_module: 'nodes' });
const catalog = { EmptyImage: schema(), ImageScale: schema({ image: ['IMAGE'] }), KSampler: schema({}, ['LATENT']) };
const request = { targetNodeId: 'target', inputName: 'image', revisionScope: 'exact template and device selection' };
const fixture = () => ({
  original: node('EmptyImage', { color: 37 }),
  target: node('ImageScale', { image: ['original', 0], width: 512, subtitle: 'PRIVATE PROMPT' }),
  source: node('EmptyImage', { color: 99 }),
  child: node('ImageScale', { image: ['target', 0] }),
  incompatible: node('KSampler'),
});
const freezeGraph = graph => {
  for (const value of Object.values(graph)) {
    for (const input of Object.values(value.inputs)) if (Array.isArray(input)) Object.freeze(input);
    Object.freeze(value.inputs); Object.freeze(value);
  }
  return Object.freeze(graph);
};
const token = (graph, info = catalog) => workflowConnectionView(graph, info, request).revision;
const prepare = (graph, info = catalog, changes = {}) => prepareWorkflowEdgeVariant(graph, info, {
  ...request, sourceNodeId: 'source', sourceSlot: 0, expectedRevision: token(graph, info), ...changes,
});

test('an exact proposal returns a private independent single-edge copy and a value-free change summary', () => {
  const graph = freezeGraph(fixture());
  const variant = prepare(graph);
  assert.equal(variant.ok, true);
  assert.equal(variant.baselineHasCycle, false);
  assert.deepEqual(variant.edge, {
    targetNodeId: 'target', inputName: 'image', before: { state: 'linked', sourceNodeId: 'original', sourceSlot: 0 },
    after: { state: 'linked', sourceNodeId: 'source', sourceSlot: 0 }, declaredType: 'IMAGE', revision: token(graph),
  });
  assert.deepEqual(graph.target.inputs.image, ['original', 0]);
  const expected = structuredClone(graph);
  expected.target.inputs.image = ['source', 0];
  assert.deepEqual(variant.proposedGraph, expected);
  variant.proposedGraph.source.inputs.color = 20;
  assert.equal(graph.source.inputs.color, 99);
  for (const marker of ['PRIVATE', 'caption', '512', 'EmptyImage']) assert.ok(!JSON.stringify(variant.edge).includes(marker));
});

test('a candidate visible only on a later page is independently eligible under the same view revision', () => {
  const graph = {
    ...fixture(), ...Object.fromEntries(Array.from({ length: limits.page + 3 }, (_, i) => ['extra' + i, node('EmptyImage')])),
  };
  const first = workflowConnectionView(graph, catalog, request);
  assert.equal(first.items.some(row => row.nodeId === 'extra25'), false);
  const later = workflowConnectionView(graph, catalog, { ...request, offset: first.nextOffset, expectedRevision: first.revision });
  assert.ok(later.items.some(row => row.nodeId === 'extra25'));
  const preview = prepare(graph, catalog, { expectedRevision: later.revision, sourceNodeId: 'extra25' });
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.proposedGraph.target.inputs.image, ['extra25', 0]);
});

test('stale evidence, missing live catalogue, unsafe sources and no-op edges do not prepare a graph', () => {
  const graph = fixture();
  const base = token(graph);
  for (const [args, code] of [
    [{ sourceNodeId: 'target' }, 'CANDIDATE_UNVERIFIED'],
    [{ sourceNodeId: 'child' }, 'CANDIDATE_UNVERIFIED'],
    [{ sourceNodeId: 'incompatible' }, 'CANDIDATE_UNVERIFIED'],
    [{ sourceNodeId: 'missing' }, 'CANDIDATE_UNVERIFIED'],
    [{ sourceSlot: 1 }, 'CANDIDATE_UNVERIFIED'],
    [{ sourceSlot: -1 }, 'INVALID_REQUEST'],
    [{ sourceNodeId: 'original' }, 'EDGE_UNCHANGED'],
    [{ expectedRevision: '0'.repeat(64) }, 'STALE_REVISION'],
    [{ revisionScope: 'different device selection' }, 'STALE_REVISION'],
  ]) assert.deepEqual(prepare(graph, catalog, args), { ok: false, code });
  assert.deepEqual(prepare(graph, {}, { expectedRevision: base }), { ok: false, code: 'CATALOG_UNAVAILABLE' });
  const incompatible = { ...catalog, EmptyImage: schema({}, ['MASK']) };
  assert.deepEqual(prepare(graph, incompatible, { expectedRevision: base }), { ok: false, code: 'STALE_REVISION' });
});

test('independent structural recheck blocks a newly overflowing graph or an existing unrelated cycle', () => {
  const graph = fixture();
  graph.target.inputs = Object.fromEntries(Array.from({ length: limits.portsPerNode }, (_, i) => ['widget_' + i, i]));
  assert.equal(workflowConnectionView(graph, catalog, request).graphState, 'analyzed');
  assert.deepEqual(prepare(graph), { ok: false, code: 'VARIANT_UNSUPPORTED' });
  const cyclic = {
    ...fixture(), a: node('ImageScale', { image: ['b', 0] }), b: node('ImageScale', { image: ['a', 0] }),
  };
  const view = workflowConnectionView(cyclic, catalog, request);
  assert.equal(view.existingCycle, true);
  assert.ok(view.items.some(row => row.nodeId === 'source'));
  assert.deepEqual(prepare(cyclic), { ok: false, code: 'VARIANT_UNSUPPORTED' });
  const malformed = { ...fixture(), extra: node('ImageScale', { image: ['absent', 0] }) };
  assert.deepEqual(prepare(malformed), { ok: false, code: 'GRAPH_UNSUPPORTED' });
});

test('one safe replacement can repair a cycle involving the target without changing the original', () => {
  const graph = {
    ...fixture(),
    target: node('ImageScale', { image: ['child', 0] }),
  };
  const before = workflowConnectionView(graph, catalog, request);
  assert.equal(before.existingCycle, true);
  const preview = prepare(graph, catalog, { expectedRevision: before.revision });
  assert.equal(preview.ok, true);
  assert.equal(preview.baselineHasCycle, true);
  assert.deepEqual(graph.target.inputs.image, ['child', 0]);
  assert.equal(workflowConnectionView(preview.proposedGraph, catalog, request).existingCycle, undefined);
});
