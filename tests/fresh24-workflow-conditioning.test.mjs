import test from 'node:test';
import assert from 'node:assert/strict';
import { promptRoles } from '../src/workflows/conditioning.ts';
import { applyWorkflowParams, extractWorkflowParams } from '../src/workflows/params.ts';
import { inspectWorkflow } from '../src/scoped/library/graph.ts';
import { cases, crossedConditioning, node } from './fresh24-workflow-conditioning.fixture.mjs';

test('stock conditioning bridges impart the downstream role only through the selected output socket', () => {
  for (const [cls, route] of Object.entries(cases)) {
    const [slot] = Object.keys(route);
    const graph = crossedConditioning(cls,Number(slot));
    assert.deepEqual([...promptRoles(graph)], [['2',new Set(['positive'])]], cls);
    const {params} = extractWorkflowParams(graph);
    assert.equal(params.find(p => p.key === 'positive_prompt')?.nodeId,'2',cls);
    assert.equal(inspectWorkflow(graph).parameters.find(p => p.key === '2.text')?.kind,'positive',cls);
    const {prompt}=applyWorkflowParams(graph,params,{positive_prompt:'changed'},{promptRoleGraph:graph});
    assert.equal(prompt[2].inputs.text,'changed',cls);
    assert.equal(prompt[1].inputs.text,'unused literal',cls);
  }
});

test('a model output on a stock conditioning bridge is not prompt evidence', () => {
  const graph=crossedConditioning('LTXVReferenceAudio',0);
  graph[5]=node('KSampler',{model:['4',0]});
  assert.equal(promptRoles(graph).size,0);
  assert.throws(() => applyWorkflowParams(graph,extractWorkflowParams(graph).params,{positive_prompt:'not linked'},{promptRoleGraph:graph}),/所选输出/);
});

test('old friendly aliases on the wrong input refuse to redirect; node-qualified control remains available', () => {
  const graph=crossedConditioning('WanFunControlToVideo',1);
  const stale=extractWorkflowParams(graph).params.map(p => ({...p,key:p.nodeId === '1' ? 'positive_prompt' : 'node_2_text'}));
  assert.throws(() => applyWorkflowParams(graph,stale,{positive_prompt:'not redirected'},{promptRoleGraph:graph}),/保存的提示词别名/);
  assert.equal(applyWorkflowParams(graph,stale,{'2.text':'exact'}).prompt[2].inputs.text,'exact');
});
