import assert from 'node:assert/strict';
import test from 'node:test';
import { buildWorkflowEdgeDraft, isWorkflowEdgeDraftId, isWorkflowEdgeDraftName } from '../src/workflows/edge-draft.ts';
import { prepareWorkflowEdgeVariant, workflowConnectionView } from '../src/workflows/connection-view.ts';
import { listOutputNodes } from '../src/workflows/outputs.ts';
import { wirePromptSeeds } from '../src/workflows/seed.ts';

const marker = 'PRIVATE SOURCE METADATA';
const sourceOnly = {
  _meta: { title: marker, author: marker },
  mediaReceipts: [{ source: marker }], annotations: [marker], widgets_values: [marker], policy: marker,
};
const node = (class_type, inputs = {}) => ({ class_type, inputs, ...sourceOnly });
const schema = (input = {}, output = ['IMAGE'], output_node = false) =>
  ({ input: { required: input }, output, output_is_list: output.map(() => false), python_module: 'nodes', output_node });
const catalog = {
  LoadImage: schema({ image: [['local/still.png']] }, ['IMAGE', 'MASK']),
  EmptyImage: schema({ width: ['INT'] }),
  ImageScale: schema({ image: ['IMAGE'] }),
  KSampler: schema({ seed: ['INT'], positive: ['CONDITIONING'] }, ['LATENT']),
  CLIPTextEncode: schema({ text: ['STRING'] }, ['CONDITIONING']),
  SaveImage: schema({ images: ['IMAGE'], filename_prefix: ['STRING'] }, [], true),
};

test('R12 proposed edge becomes a clean independent unverified API record with exact executable values', () => {
  const graph = {
    '1': node('LoadImage', { image: 'local/still.png' }),
    '2': node('EmptyImage', { width: 640 }),
    '3': node('ImageScale', { image: ['1', 0] }),
    '4': node('KSampler', { seed: '18446744073709551615', positive: ['5', 0] }),
    '5': node('CLIPTextEncode', { text: 'executable prompt literal' }),
    '6': node('SaveImage', { images: ['3', 0], filename_prefix: 'draft' }),
  };
  const request = { targetNodeId: '3', inputName: 'image', revisionScope: 'one saved snapshot' };
  const view = workflowConnectionView(graph, catalog, request);
  const proposal = prepareWorkflowEdgeVariant(graph, catalog, { ...request, sourceNodeId: '2', sourceSlot: 0, expectedRevision: view.revision });
  assert.equal(proposal.ok, true);
  const destination = { id: '试验-Draft_32', name: '单边改线草稿' };
  const draft = buildWorkflowEdgeDraft(proposal.proposedGraph, destination);
  assert.equal(draft.id, destination.id);
  assert.equal(draft.name, destination.name);
  assert.equal(draft.sourceFormat, 'api');
  assert.equal(draft.verified, false);
  assert.equal(draft.category, 'img2img');
  assert.deepEqual(draft.tags, ['img2img', 'api']);
  assert.equal(draft.createdAt, draft.updatedAt);
  for (const key of ['notes', 'skillId', 'trust', 'overrides', 'mediaReceipts']) assert.ok(!Object.hasOwn(draft, key));

  const expected = Object.fromEntries(Object.entries(proposal.proposedGraph).map(([id, { class_type, inputs }]) => [id, { class_type, inputs }]));
  assert.deepEqual(draft.apiPrompt, expected);
  assert.deepEqual(draft.rawWorkflow, expected);
  assert.deepEqual(graph['3'].inputs.image, ['1', 0]);
  assert.deepEqual(draft.apiPrompt['3'].inputs.image, ['2', 0]);
  assert.ok(!JSON.stringify(draft).includes(marker));

  const seed = draft.params.find(p => p.key === 'seed');
  assert.equal(seed.currentValue, '18446744073709551615');
  assert.equal(seed.defaultValue, '18446744073709551615');
  assert.match(JSON.stringify(wirePromptSeeds(draft.apiPrompt, catalog)), /"seed":18446744073709551615(?=[,}])/);
  assert.equal(draft.params.find(p => p.nodeId === '5' && p.inputName === 'text').currentValue, 'executable prompt literal');
  assert.ok(!draft.params.some(p => p.key === 'positive_prompt')); // #5 is detached from the saved output.
  assert.ok(draft.params.every(p => !p.nodeTitle && !p.choices));
  assert.deepEqual(draft.loadArea.map(slot => [slot.slotId, slot.filename]), [['image_1', 'local/still.png']]);
  assert.deepEqual(listOutputNodes(draft.apiPrompt, catalog), [{ id: '6', title: 'SaveImage' }]);

  draft.apiPrompt['3'].inputs.image[0] = '3';
  assert.deepEqual(draft.rawWorkflow['3'].inputs.image, ['2', 0]);
  assert.deepEqual(proposal.proposedGraph['3'].inputs.image, ['2', 0]);
});

test('metadata is not even read and the builder never re-converts checked input data', () => {
  const source = { class_type: 'EmptyImage', inputs: { width: 256, seed: '18446744073709551613', format: 'mp4', 'format.codec': 'h264' } };
  Object.defineProperty(source, '_meta', { enumerable: true, get() { throw Error('source metadata was read'); } });
  const draft = buildWorkflowEdgeDraft({ n: source }, { id: 'plain', name: 'Plain draft' });
  assert.deepEqual(draft.apiPrompt.n, { class_type: source.class_type, inputs: source.inputs });
  assert.notEqual(draft.apiPrompt.n.inputs, source.inputs);
});

test('malformed API graphs and unsafe destination identities are rejected without silent renaming', () => {
  const graph = { n: node('EmptyImage') };
  for (const id of ['../draft', 'alpha.beta', ' CON', 'CON', 'COM¹', '__proto__', 'A'.repeat(65)]) {
    assert.equal(isWorkflowEdgeDraftId(id), false);
    assert.throws(() => buildWorkflowEdgeDraft(graph, { id, name: 'Explicit draft' }), /Invalid exact/);
  }
  for (const name of ['', ' leading', 'line\nfeed', 'RTL\u202Eoverride', 'x'.repeat(161)]) {
    assert.equal(isWorkflowEdgeDraftName(name), false);
    assert.throws(() => buildWorkflowEdgeDraft(graph, { id: 'valid', name }), /Invalid exact/);
  }
  assert.throws(() => buildWorkflowEdgeDraft({ nodes: [{ id: 1, type: 'EmptyImage' }] }, { id: 'valid', name: 'Valid' }), /Invalid node/);
  assert.throws(() => buildWorkflowEdgeDraft({ n: node('KSampler', { seed: 2 ** 55 }) }, { id: 'valid', name: 'Valid' }), /精确/);
});
