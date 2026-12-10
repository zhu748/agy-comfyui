// Verify both produced files, not only the source checkout. The project's ZIPs
// are local build outputs; optional native host/device tests run separately.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {unzipSync} from 'fflate';
import {verifyBuildOrigin} from './build-origin.mjs';
import {verifyPayloadSnapshot} from './payload-snapshot.mjs';
import {verifyRuntime} from '../windows/verify-runtime.mjs';
import {releasePathRegistry} from '../windows/release-paths.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const version=JSON.parse(await fs.readFile(path.join(root,'plugin.json'),'utf8')).version;
const base=path.join(root,'release','agy-comfyui-'+version);
const sha=b=>createHash('sha256').update(b).digest('hex');
async function checked(file){
  const register=releasePathRegistry(),members=new Set();
  const entries=unzipSync(await fs.readFile(file),{filter:({name})=>{
    assert.ok(!name.endsWith('/')&&!members.has(name), 'unexpected or duplicate ZIP member');
    register(name); members.add(name); return true;
  }});
  assert.equal(Object.keys(entries).length,members.size,'ZIP members did not decode one-to-one');
  const lines=Buffer.from(entries['SHA256SUMS.txt']).toString('utf8').trimEnd().split('\n');
  const names=new Set();
  for(const line of lines){
    const match=/^([a-f0-9]{64})  (.+)$/.exec(line);
    assert.ok(match && match[2]!=='SHA256SUMS.txt' && Object.hasOwn(entries,match[2]) &&
      !names.has(match[2]), 'invalid checksum row');
    const [,h,name]=match;names.add(name);assert.equal(sha(entries[name]),h,name);
  }
  assert.deepEqual([...names].sort(),Object.keys(entries).filter(n=>n!=='SHA256SUMS.txt').sort());
  return entries;
}
const install=await checked(base+'.zip'),source=await checked(base+'-source.zip');
await verifyPayloadSnapshot(root,install,source);
await verifyBuildOrigin(root,version,[install,source]);
for(const [name,bytes] of Object.entries(install)){
  if(name==='SHA256SUMS.txt')continue;
  assert.ok(Object.hasOwn(source,name),name);
  assert.deepEqual(Buffer.from(source[name]),Buffer.from(bytes),name);
}
// A source-only package.json or adjacent source file can change Node resolution.
// Identical dist/* bytes are not proof the entrypoint starts in both layouts.
for(const [kind,entries] of [['install',install],['source',source]]){
  const dir=await fs.mkdtemp(path.join(tmpdir(),'agy-verify-'+kind+'-'));
  try {
    for(const [name,bytes] of Object.entries(entries)){
      const file=path.join(dir,name);
      await fs.mkdir(path.dirname(file),{recursive:true});
      await fs.writeFile(file,bytes,{flag:'wx',mode:0o600});
    }
    await verifyRuntime(dir,version);
    console.log('Verified isolated extracted '+kind+' ZIP MCP handshake:',version);
  }finally{await fs.rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:80});}
}
console.log('Verified both ZIP layouts, current build inputs, checksums and shared runtime file parity:',version);
