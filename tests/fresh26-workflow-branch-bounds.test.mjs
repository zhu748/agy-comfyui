import test from 'node:test';
import assert from 'node:assert/strict';
import { mock } from './scoped/engine/mock.mjs';
import { exerciseBranchBounds } from './real/fresh26-workflow-branch-bounds.mjs';

function combo(options) { return ['COMFY_DYNAMICCOMBO_V3',{options}]; }
const enc = max=>combo([{key:'auto'},{key:'re-encode',inputs:{required:{crf:['FLOAT',{min:0,max}]}}}]);
const codec = combo([{key:'av1',inputs:{optional:{encoding:enc(63)}}},{key:'h264',inputs:{optional:{encoding:enc(51)}}}]);
const format = combo([{key:'mp4',inputs:{required:{codec}}}]);
const catalog={
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],output_node:false,python_module:'comfy_extras.nodes_images'},
  CreateVideo:{input:{required:{images:['IMAGE'],fps:['FLOAT']}},output:['VIDEO'],output_node:false,python_module:'comfy_extras.nodes_video'},
  SaveVideo:{input:{required:{video:['VIDEO'],filename_prefix:['STRING'],format}},output:['VIDEO'],output_node:true,python_module:'comfy_extras.nodes_video'},
};

test('native MCP and Studio refuse to save carried and explicit values outside the selected branch contract', {timeout:30000}, async t=>{
  const device=await mock({objectInfo:catalog});
  t.after(()=>device.stop());
  await exerciseBranchBounds(device.base);
  assert.equal(device.wirePrompts.length,0);
});
