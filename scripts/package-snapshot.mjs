import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { assertReleasePath } from './windows/release-paths.mjs';

const table = Array.from({ length: 256 }, (_, x) => {
  for (let i = 0; i < 8; i++) x = x & 1 ? 0xedb88320 ^ (x >>> 1) : x >>> 1;
  return x >>> 0;
});

export function preparePackageEntry(bytes) {
  let crc = 0xffffffff;
  for (const v of bytes) crc = table[(crc ^ v) & 255] ^ (crc >>> 8);
  return {size:bytes.length, hash:createHash('sha256').update(bytes).digest('hex'),
    c:(crc ^ 0xffffffff) >>> 0, blob:deflateRawSync(bytes,{level:9})};
}

// Called only with the packager's own fixed paths. Keep the first common-file
// snapshot so the source release embeds exactly the runtime bytes verified.
// In a Git checkout, a recursive package root such as docs/reviews or tests
// can also contain a developer's transcripts, local fixtures or scratch files.
// Reject unknown entries *before reading their contents*. Do not silently omit
// a new module: staging it is the explicit decision to ship that path.
export async function gitPackagePaths(root) {
  try { await lstat(path.join(root,'.git')); }
  catch(e) { if(e.code==='ENOENT') return; throw e; } // e.g. a clean extracted source archive
  const paths=new Set();
  for(const name of execFileSync('git',['-C',root,'ls-files','--cached','-z'],{encoding:'utf8'}).split('\0')){
    if(!name) continue;
    let prefix='';
    for(const part of name.split('/')) { prefix=prefix?prefix+'/'+part:part;paths.add(prefix); }
  }
  return paths;
}
export async function gatherPackageEntries(root,relative,snapshot,allowed) {
  if(allowed && !allowed.has(relative))
    throw Error('Untracked release input: '+JSON.stringify(relative)+'. Move it out of the package roots, or stage it if it is intended for release.');
  if (snapshot.has(relative)) return;
  const full=path.join(root,relative), st=await lstat(full);
  if (st.isSymbolicLink()) throw Error('Refusing symlink '+relative);
  if (st.isDirectory()) {
    for (const e of await readdir(full)) await gatherPackageEntries(root,relative+'/'+e,snapshot,allowed);
  } else if (st.isFile()) snapshot.set(relative,preparePackageEntry(await readFile(full)));
  else throw Error("Unsupported release entry: "+JSON.stringify(relative));
}
