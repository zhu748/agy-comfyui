// Only the repository rooted here can attest this build's checkout. In
// particular, do not borrow the HEAD of a parent around an extracted ZIP.
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {assertCheckoutRoot,checkoutEnv,limitedCheckoutIndex,limitedIndexAdvice} from '../git-checkout-env.mjs';

export async function checkoutOrigin(root,version) {
  try { await fs.lstat(path.join(root,'.git')); }
  catch(e) { if(e.code==='ENOENT') return; throw e; }
  const git=(...args)=>execFileSync('git',['-C',root,...args],{env:checkoutEnv(),encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  assertCheckoutRoot(root,git('rev-parse','--show-toplevel'));
  if (limitedCheckoutIndex(root)) throw Error(limitedIndexAdvice);
  const commit=git('rev-parse','--verify','HEAD^{commit}');
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw Error('Cannot confirm release checkout commit.');
  return {version,commit,branch:git('rev-parse','--abbrev-ref','HEAD'),dirty:!!git('status','--porcelain','--untracked-files=normal')};
}

export async function verifyBuildOrigin(root, version, archives) {
  const expected=await checkoutOrigin(root,version);
  for(const entries of archives){
    const key='dist/build-origin.json';
    assert.equal(Object.hasOwn(entries,key),expected!==undefined,'Build provenance presence does not match the current checkout.');
    if(expected) assert.deepEqual(JSON.parse(Buffer.from(entries[key]).toString('utf8')),expected,
      'Release ZIP build provenance does not match the current checkout. Rebuild before shipping.');
  }
}
