import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeCatalogPage,newestFirst} from '../.test-dist/mcp/catalog-page.js';
test('mixed archival pagination preserves order, tie breaks, counts, and pagination boundaries without scanning earlier pages', async()=>{
 const rows=Array.from({length:587},(_,i)=>({id:'key-'+i,createdAt:new Date(1000*Math.ceil(i/5)).toISOString()})), expected=rows.toSorted(newestFirst);
 const native=rows.filter((_,i)=>i%3),old=rows.filter((_,i)=>i%3===0).sort(newestFirst);let reads=0,maxRows=0;
 const reader=async(o,n)=>{reads++;maxRows=Math.max(maxRows,n);return {total:old.length,revision:3,rows:old.slice(o,o+n)};};
 for(const off of [0,1,2,17,32,63,123,201,319,485,580,587,600]){
   reads=0;const page=await mergeCatalogPage(native,reader,off,12);
   assert.deepEqual(page.rows,expected.slice(off,off+12));assert.equal(page.total,587);assert.ok(reads<=12);
 }assert.ok(maxRows<=12);
});

test('a single encoder bound to both conditioning sockets applies the requested prompt and refuses conflicting updates',async()=>{
  const {configuredPrompt}=await import('../.test-dist/mcp/tools.js'),{extractWorkflowParams}=await import('../.test-dist/workflows/params.js');
  const graph={2:{class_type:'CLIPTextEncode',inputs:{text:'original'}},3:{class_type:'KSampler',inputs:{positive:['2',0],negative:['2',0]}}},specs=extractWorkflowParams(graph).params;
  const actual=configuredPrompt(graph,specs,{positive_prompt:'new shared input'});assert.equal(actual.prompt['2'].inputs.text,'new shared input');
  assert.throws(()=>configuredPrompt(graph,specs,{positive_prompt:'one',negative_prompt:'another'}));assert.equal(graph['2'].inputs.text,'original');
});
