import test from 'node:test';
import assert from 'node:assert/strict';
import {waitForStudioChange} from '../.test-dist/merged/ui-events.js';
test('Studio long wait: subscribe before revision read, collapse duplicate native notifications; cancel guarded wait and detach',async()=>{
 let rev='1', cb, detached=0, guarded;
 const pending=waitForStudioChange({previousRevision:'1',watchMs:5000,
   readRevision:async()=>rev,onNativeChange:wake=>{cb=wake;return()=>{detached++;};},
   watchGuarded:s=>{guarded=s;return new Promise(resolve=>s.addEventListener('abort',resolve,{once:true}));}});
 rev='2';cb();cb();await pending;
 assert.equal(detached,1);assert.ok(guarded.aborted);
});
test('unchanged guarded wake does not spin or return early; abort always releases listener',async()=>{
 const ac=new AbortController();let detach=0,reads=0;
 const p=waitForStudioChange({previousRevision:'1',watchMs:5000,signal:ac.signal,
 readRevision:()=>{reads++;return '1';},onNativeChange:()=>()=>{detach++;},watchGuarded:async()=>({})});
 await new Promise(r=>setTimeout(r,40));assert.equal(detach,0);ac.abort();await p;
 assert.equal(detach,1);assert.ok(reads<=2);
});
