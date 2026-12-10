import assert from 'node:assert/strict';
import test from 'node:test';
import {projectNodeSchema,nodeChoicePage} from '../src/mcp/node-choice-page.ts';

test('choice budget shared across fields, preserves original and reports a too-large exact schema', () => {
  const list = Array.from({length:500}, (_,i)=>i);
  const required = Object.fromEntries(Array.from({length:6},(_,i)=>['f'+i,[list]]));
  const result = projectNodeSchema({input:{required}},500);
  assert.deepEqual(Object.values(result.schema.input.required).map(x=>x[0].length),[500,500,500,500,48,0]);
  assert.equal(result.metadata.choicesTruncated.f5,500);
  assert.equal(required.f5[0].length,500);
  assert.equal(projectNodeSchema({input:{required},description:'X'.repeat(140000)},1).code,'NODE_SCHEMA_TOO_LARGE');
});

test('choice pages never return nonliteral or oversized items; duplicate branch keys are ambiguous', () => {
  const fmt = ['COMFY_DYNAMICCOMBO_V3',{options:[{key:'dup'},{key:'dup'}]}];
  const def = {input:{required:{fmt, some:[[false,1,{},'X'.repeat(1025),'last']],empty:[[]]}}};
  const first=nodeChoicePage(def,{path:['some'],limit:4}).choicePage;
  assert.deepEqual(first.items,[false,1]); assert.equal(first.omittedCount,2); assert.equal(first.nextOffset,4);
  assert.deepEqual(nodeChoicePage(def,{path:['some'],offset:4}).choicePage.items,['last']);
  assert.equal(nodeChoicePage(def,{path:['empty']}).choicePage.matched,0);
  assert.equal(nodeChoicePage(def,{path:['fmt','dup','field']}).code,'AMBIGUOUS_CHOICE_PATH');
  assert.equal(nodeChoicePage(def,{path:['constructor']}).code,'CHOICE_LIST_UNAVAILABLE');
});
