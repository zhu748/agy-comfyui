import test from 'node:test';
import assert from 'node:assert/strict';
import { mock } from './scoped/engine/mock.mjs';
import { convertWorkflowToApi } from '../src/workflows/convert.ts';
import { exerciseSubgraphDefaults, makeCanvas } from './real/fresh27-workflow-subgraph-defaults.mjs';

const catalog={
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],output_node:false,python_module:'comfy_extras.nodes_images'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};
test('empty legacy proxy serialization does not override the definition; nonempty/virtual cases still fail closed',()=>{
  const canvas=makeCanvas(), before=structuredClone(canvas);
  const withProxy=convertWorkflowToApi(canvas,catalog).apiPrompt;
  assert.deepEqual(withProxy,convertWorkflowToApi(makeCanvas({proxy:false}),catalog).apiPrompt);
  assert.deepEqual(canvas,before);
  canvas.nodes[0].widgets_values=[45];
  assert.throws(()=>convertWorkflowToApi(canvas,catalog),/legacy proxy widgets/);
  canvas.nodes[0].widgets_values=[];
  canvas.definitions.subgraphs[0].nodes[1].type='PrimitiveNode';
  assert.throws(()=>convertWorkflowToApi(canvas,catalog),/legacy proxy widgets/);
});

test('two cables can fan out from one instance socket but two instance sockets cannot alias one definition output',()=>{
  const graph=makeCanvas({proxy:false});
  const original=convertWorkflowToApi(graph).apiPrompt;
  assert.notDeepEqual(original['6'].inputs.images,original['7'].inputs.images);
  assert.throws(()=>convertWorkflowToApi(makeCanvas({proxy:false,duplicate:true})),/same definition port/);
  graph.links[1][2]=0;
  graph.nodes[0].outputs[0].links=[5,6];
  graph.nodes[0].outputs[1].links=null;
  const fanout=convertWorkflowToApi(graph).apiPrompt;
  assert.deepEqual(fanout['6'].inputs.images,fanout['7'].inputs.images);
  // A name match and an unnamed positional fallback must also not alias.
  graph.links[1][2]=1;
  graph.nodes[0].outputs[0]={type:'IMAGE',links:[5]};
  graph.nodes[0].outputs[1]={name:'left',type:'IMAGE',links:[6]};
  assert.throws(()=>convertWorkflowToApi(graph),/same definition port/);
});

test('native MCP checks the canvas before any device submission', {timeout:30000}, async t=>{
  const device=await mock({objectInfo:catalog});
  t.after(()=>device.stop());
  await exerciseSubgraphDefaults(device.base);
  assert.equal(device.wirePrompts.length,0);
});
