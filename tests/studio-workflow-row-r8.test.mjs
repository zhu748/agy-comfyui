import test from 'node:test';
import assert from 'node:assert/strict';
import {studioWorkflowRow} from '../src/mcp/studio-workflow-summary.ts';
const base={id:'wf_test',name:'Small',category:'Demo',tags:[],sourceFormat:'api',nodeCount:5,verified:true,updatedAt:'2026-01-01T00:00:00.000Z',params:[],loadArea:[],skillFiles:[]};
test('large native Studio list row reads zero parameter payloads or skill trees before deferring details',()=>{
  let reads=0,skillReads=0;
  const params=Array.from({length:2000},()=>({get defaultValue(){reads++;throw Error('should never touch');}}));
  const row=studioWorkflowRow({...base,params},()=>{skillReads++;return ['SKILL.md'];});
  assert.equal(row.lazyDetails,true);
  assert.equal(row.editorPaging,true);assert.equal(row.parameterCount,2000);assert.equal(row.loadAreaCount,0);
  assert.deepEqual([reads,skillReads],[0,0]);assert.ok(Buffer.byteLength(JSON.stringify(row))<500);
});
test('small native rows keep their editor data but an oversized field or unreadable pack cannot break the list',()=>{
  const one={...base,params:[{key:'width',defaultValue:128}]};
  assert.deepEqual(studioWorkflowRow(one,()=>['SKILL.md']),{...one,skillFiles:['SKILL.md']});
  let reads=0;const censored=studioWorkflowRow({...one,notes:'x'.repeat(100000)},()=>{reads++;return [];});
  assert.equal(censored.lazyDetails,true);assert.equal(reads,0);assert.equal('notes'in censored,false);
  assert.equal(studioWorkflowRow(one,()=>{throw Error('cannot enumerate')} ).lazyDetails,true);
});
