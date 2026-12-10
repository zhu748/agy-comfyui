import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareWorkflowEdgeVariant, workflowConnectionView } from '../src/workflows/connection-view.ts';
import { validateWorkflow } from '../src/scoped/library/graph.ts';

const leaf = (key, required = {}, optional = {}) => ({ key, inputs: { required, optional } });
const selector = (...options) => ['COMFY_DYNAMICCOMBO_V3', { options }];
const schema = (required, output = [], output_node = false) =>
  ({ input: { required }, output, output_is_list: output.map(() => false), output_node, python_module: 'comfy_extras.nodes_video' });
const node = (class_type, inputs) => ({ class_type, inputs });
const field = 'format.codec.encoding.crf';
const float = ['FLOAT', { min: 0, max: 51, default: 18 }];
const crf = leaf('re-encode', { crf: float }, { detail: ['INT', { forceInput: true }] });
const auto = leaf('auto', { inactive: ['FLOAT', { forceInput: true }] });
function info(encoding = selector(crf, auto)) {
  return {
    SaveVideo: schema({
      video: ['VIDEO'], filename_prefix: ['STRING'],
      format: selector(leaf('mp4', { codec: selector(leaf('h264', { encoding })) })),
    }, [], true),
    CreateVideo: schema({}, ['VIDEO']),
    PrimitiveFloat: schema({ value: ['FLOAT'] }, ['FLOAT']),
    PrimitiveInt: schema({ value: ['INT'] }, ['INT']),
  };
}
const graph = {
  '1': node('CreateVideo', {}),
  '2': node('PrimitiveFloat', { value: 18 }),
  '3': node('PrimitiveFloat', { value: 23 }),
  '4': node('SaveVideo', {
    video: ['1', 0], filename_prefix: 'tests/output', format: 'mp4',
    'format.codec': 'h264', 'format.codec.encoding': 're-encode', [field]: ['2', 0],
  }),
  '5': node('PrimitiveInt', { value: 7 }),
};
const target = { targetNodeId: '4', inputName: field };

test('live graph connection pages discover active dotted sockets and preview exactly one compatible edge', () => {
  const catalog = info();
  const ports = Object.fromEntries(workflowConnectionView(graph, catalog, { targetNodeId: '4' }).items.map(row => [row.inputName, row]));
  assert.equal(ports.format.declaration, 'unknown_socket', 'selectors are never treated as cable targets');
  assert.equal(ports['format.codec.encoding.inactive'], undefined, 'do not enumerate inactive branch sockets');
  assert.deepEqual(ports['format.codec.encoding.detail'], {
    inputName: 'format.codec.encoding.detail', current: { state: 'missing' }, declaration: 'concrete', declaredType: 'INT', required: false,
  });
  const first = workflowConnectionView(graph, catalog, { ...target, limit: 1 });
  assert.deepEqual(first.target, {
    inputName: field, current: { state: 'linked', sourceNodeId: '2', sourceSlot: 0 },
    required: true, declaration: 'concrete', declaredType: 'FLOAT',
  });
  assert.deepEqual(first.items.map(x => x.nodeId), ['2']);
  assert.deepEqual(workflowConnectionView(graph, catalog, {
    ...target, limit: 1, offset: first.nextOffset, expectedRevision: first.revision,
  }).items.map(x => x.nodeId), ['3']);
  const preview = prepareWorkflowEdgeVariant(graph, catalog, {
    ...target, sourceNodeId: '3', sourceSlot: 0, expectedRevision: first.revision,
  });
  assert.ok(preview.ok, JSON.stringify(preview));
  assert.deepEqual(preview.proposedGraph['4'].inputs, { ...graph['4'].inputs, [field]: ['3', 0] });
  assert.deepEqual(graph['4'].inputs[field], ['2', 0]);
  assert.equal(validateWorkflow(preview.proposedGraph, catalog).valid, true);
  assert.equal(workflowConnectionView(graph, info(selector(auto)), { ...target, expectedRevision: first.revision }).code, 'STALE_REVISION');
  assert.equal(workflowConnectionView(graph, info(selector(crf, crf, auto)), target).target.declaration, 'unknown_socket');
  const inactive = { ...graph, 4: node('SaveVideo', { ...graph['4'].inputs, 'format.codec.encoding': 'auto' }) };
  assert.equal(workflowConnectionView(inactive, catalog, target).target.declaration, 'not_declared');
  assert.deepEqual(workflowConnectionView(inactive, catalog, target).items, []);
  const linkedSelector = { ...graph, 4: node('SaveVideo', { ...graph['4'].inputs, 'format.codec.encoding': ['2', 0] }) };
  assert.equal(workflowConnectionView(linkedSelector, catalog, target).target.declaration, 'unknown_socket');
  assert.deepEqual(workflowConnectionView(linkedSelector, catalog, target).items, []);
});

test('bounded active branch enumeration reports truncation without listing inactive ports', () => {
  const catalog = info(selector(leaf('re-encode', Object.fromEntries(Array.from({ length: 300 },
    (_, i) => ['test_' + i, ['FLOAT', { forceInput: true }]]))), auto));
  const ports = workflowConnectionView(graph, catalog, { targetNodeId: '4' });
  assert.equal(ports.incomplete, true);
  assert.equal(ports.total, 256);
  assert.ok(!ports.items.some(p => p.inputName.endsWith('.inactive')));
});
