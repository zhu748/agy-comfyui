import test from 'node:test';
import assert from 'node:assert/strict';
import { mock } from './scoped/engine/mock.mjs';
import { convertWorkflowToApi } from '../src/workflows/convert.ts';
import { validateWorkflow } from '../src/scoped/library/graph.ts';
import { isKnownCoreOutput,isKnownCoreMediaOutput } from '../src/workflows/outputs.ts';
import { canvasWithPreview, exercisePreviewText, previewModule } from './real/fresh28-workflow-preview-text.mjs';

const catalog={
  PrimitiveString:{input:{required:{value:['STRING']}},output:['STRING'],output_node:false,python_module:'comfy_extras.nodes_primitive'},
  PreviewAny:{input:{required:{source:['*',{}]}},output:['STRING'],output_node:true,python_module:previewModule},
};

test('PreviewAny consumes only stock null placeholders and remains a non-media output',()=>{
  const canvas=canvasWithPreview(), snapshot=structuredClone(canvas);
  const graph=convertWorkflowToApi(canvas,catalog).apiPrompt;
  assert.deepEqual(graph['2'].inputs,{source:['1',0]});
  assert.deepEqual(convertWorkflowToApi(canvas).apiPrompt,graph);
  assert.deepEqual(canvas,snapshot);
  assert.equal(isKnownCoreOutput('PreviewAny'),true);
  assert.equal(isKnownCoreMediaOutput('PreviewAny'),false);
  assert.throws(()=>convertWorkflowToApi(canvasWithPreview([null,null,null,null]),catalog),/serialized widget/);
  assert.throws(()=>convertWorkflowToApi(canvasWithPreview([null,'forged value']),catalog),/serialized widget/);
  assert.throws(()=>convertWorkflowToApi(canvas,{...catalog,PreviewAny:{...catalog.PreviewAny,python_module:'custom_nodes.preview'}}),/serialized widget/);
  assert.equal(validateWorkflow(graph,catalog).valid,true);
  const custom={...catalog,PreviewAny:{...catalog.PreviewAny,python_module:'custom_nodes.preview'}};
  assert.equal(validateWorkflow(graph,{...catalog,PreviewAny:{...catalog.PreviewAny,python_module:undefined}}).valid,false);
  assert.equal(validateWorkflow(graph,custom).valid,false);
  assert.equal(validateWorkflow(graph,custom,{trustedClasses:['PreviewAny']}).valid,true,'explicit local grants are unchanged');
  assert.equal(validateWorkflow(graph,{...custom,PreviewAny:{...custom.PreviewAny,api_node:true}},
    {trustedClasses:['PreviewAny']}).valid,false,'not even a local grant can admit cloud nodes');
});

test('native MCP imports and preflights stock PreviewAny without submitting', {timeout:30000}, async t=>{
  const device=await mock({objectInfo:catalog});
  t.after(()=>device.stop());
  await exercisePreviewText(device.base);
  assert.equal(device.wirePrompts.length,0);
});
