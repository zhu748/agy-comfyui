import test from 'node:test';
import assert from 'node:assert/strict';
import {callScoped} from '../src/mcp/scoped-calls.ts';
import {studioTextPreview} from '../src/mcp/job-text-preview.ts';

test('an older broker that ignores textView cannot turn a text-only lookup into a full-job disclosure',async()=>{
  const id='9dcaad66-b8e7-4132-a85e-b3ab22d87615',sessionKey='a'.repeat(32);
  let calls=0;const broker={call:async(method,args)=>{
    calls++;assert.equal(method,'get_job');assert.equal(args.jobId,id);
    return {job:{id,params:{old:'DO_NOT_FORWARD_WHOLE_JOB'},status:'succeeded'}};
  }};
  const ans=await callScoped(broker,'get_job',{sessionKey,jobId:id,textView:{kind:'catalog'}},{signal:new AbortController().signal});
  assert.equal(calls,1);assert.equal(ans.isError,true);assert.equal(ans.structuredContent.code,'JOB_TEXT_UNSUPPORTED');
  assert.ok(!JSON.stringify(ans).includes('DO_NOT_FORWARD_WHOLE_JOB'));
});
test('Studio overview clips independently of retained text and never leaves half an emoji at its boundary',()=>{
  const input='a'.repeat(239)+'🚲more';
  const entries=Array.from({length:9},(_,i)=>({nodeId:String(i+1),text:input,completeness:i?'truncated':'complete',conflictingSnapshot:true,updatedAt:'now'}));
  const out=studioTextPreview(entries);assert.equal(out.textOutputCount,9);assert.equal(out.textOutputs.length,3);
  assert.equal(out.textOutputs[0].text,'a'.repeat(239));assert.equal(out.textOutputs[0].storedUnits,input.length);
  assert.equal(out.textOutputs[0].completeness,'complete');assert.equal(out.textOutputs[0].conflictingSnapshot,true);assert.equal(out.textOutputs[0].previewOnly,true);
});
