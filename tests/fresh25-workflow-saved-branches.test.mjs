import test from 'node:test';
import assert from 'node:assert/strict';
import { mock } from './scoped/engine/mock.mjs';
import { exerciseSavedBranches } from './real/fresh25-workflow-saved-branches.mjs';
const quality = options => ['COMBO',{options}];
const format = ['COMFY_DYNAMICCOMBO_V3',{options:[
  {key:'flac',inputs:{required:{}}},
  {key:'mp3',inputs:{required:{quality:quality(['V0','128k','320k'])}}},
  {key:'opus',inputs:{required:{quality:quality(['64k','128k','320k'])}}},
]}];
const catalog={
  EmptyAudio:{input:{required:{duration:['FLOAT'],sample_rate:['INT'],channels:['INT']}},output:['AUDIO'],output_node:false,python_module:'comfy_extras.nodes_audio'},
  SaveAudioAdvanced:{input:{required:{audio:['AUDIO'],filename_prefix:['STRING'],format}},output:[],output_node:true,python_module:'comfy_extras.nodes_audio'},
};
test('MCP and Studio persist the same branch edit as their preview, never discard explicit conflicting input', {timeout:30000}, async t => {
  const device=await mock({objectInfo:catalog});
  t.after(()=>device.stop());
  await exerciseSavedBranches(device.base,{entry:process.env.AGY_SAVED_BRANCH_ENTRY});
  assert.equal(device.wirePrompts.length,0);
});

test('branch-default reconciliation refuses offline evidence, incompatible retained fields and missing required widgets', async () => {
  const { savedBranchEdits, reconcileSavedBranchDefaults } = await import('../src/workflows/saved-defaults.ts');
  const template = {2:{class_type:'SaveAudioAdvanced',inputs:{format:'mp3','format.quality':'V0'}}};
  const to = (format, inputChanges={}, keys=['format']) => {
    const next = structuredClone(template);
    Object.assign(next[2].inputs, {format,...inputChanges});
    return [next,savedBranchEdits(template,next,new Map([['2',new Set(keys)]]))];
  };
  const [offline, pending] = to('flac');
  assert.throws(()=>reconcileSavedBranchDefaults(pending,{}),{code:'WORKFLOW_BRANCH_CATALOG_UNAVAILABLE'});
  assert.equal(offline[2].inputs['format.quality'],'V0');
  const [opus, matching]=to('opus',{'format.quality':'128k'},['format','format.quality']);
  assert.equal(reconcileSavedBranchDefaults(matching,catalog).size,0);
  assert.equal(opus[2].inputs['format.quality'],'128k');
  const missing=structuredClone(catalog);
  missing.SaveAudioAdvanced.input.required.format[1].options[0].inputs.required.bitrate=['INT'];
  const [, required]=to('flac');
  assert.throws(()=>reconcileSavedBranchDefaults(required,missing),{code:'WORKFLOW_BRANCH_EDIT_REQUIRES_GRAPH'});
  const [, ordinary]=to('mp3',{'format.quality':'128k'},['format.quality']);
  assert.equal(ordinary.size,0,'ordinary scalar edits retain their offline behavior');
  const withCable=structuredClone(template);
  withCable[2].inputs['format.quality']=['4',0];
  const changed=structuredClone(withCable); changed[2].inputs.format='flac';
  const cableEdits=savedBranchEdits(withCable,changed,new Map([['2',new Set(['format'])]]));
  assert.throws(()=>reconcileSavedBranchDefaults(cableEdits,catalog),{code:'WORKFLOW_BRANCH_EDIT_REQUIRES_GRAPH'});
  assert.deepEqual(changed[2].inputs['format.quality'],['4',0]);
});
