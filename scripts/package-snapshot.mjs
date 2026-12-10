import {assertCheckoutRoot,checkoutEnv} from './git-checkout-env.mjs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { parseReleaseChecksums } from './windows/release-paths.mjs';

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
  let index;
  try { index = await lstat(path.join(root,'.git')); }
  catch(e) { if(e.code!=='ENOENT') throw e; }
  let names;
  if (index) {
    const options={env:checkoutEnv(),encoding:'utf8'};
    assertCheckoutRoot(root,execFileSync('git',['-C',root,'rev-parse','--show-toplevel'],options).trim());
    names=execFileSync('git',['-C',root,'ls-files','--cached','-z'],options).split('\0').filter(Boolean);
  } else {
    // An extracted source release has no index but *does* have a path list.
    // Do not include personal files added beside its build inputs. This list
    // limits path membership; edited known files may still be rebuilt.
    const sums=path.join(root,'SHA256SUMS.txt');
    let stat;
    try { stat=await lstat(sums); }
    catch(e) { if(e.code==='ENOENT') return; throw e; } // raw upstream source without any inventory
    if(!stat.isFile() || stat.size>16*1024*1024) throw Error('Invalid release checksum inventory.');
    names=parseReleaseChecksums(await readFile(sums,'utf8')).keys();
  }
  const paths=new Map();
  for(const name of names){
    paths.set(name,'file');
    let at=name.indexOf('/');
    while(at!==-1) { paths.set(name.slice(0,at),'directory'); at=name.indexOf('/',at+1); }
  }
  return paths;
}
export async function gatherPackageEntries(root,relative,snapshot,allowed) {
  await collect(root,relative,snapshot,allowed);
  // A walk sees unexpected files, but cannot see a locally deleted file or
  // subtree. Check the selected root against the independent index before
  // writing either ZIP. Already captured common entries remain one snapshot.
  if(allowed) for(const [name,kind] of allowed)
    if(kind==="file" && (name===relative || name.startsWith(relative+"/")) && !snapshot.has(name))
      throw Error("Missing release input: "+JSON.stringify(name)+". Restore the complete source or stage an intentional removal in Git.");
}
async function collect(root,relative,snapshot,allowed) {
  if(allowed && !allowed.has(relative))
    throw Error('Untracked release input: '+JSON.stringify(relative)+'. Move local files out of package roots; use a Git checkout and stage new release files intentionally.');
  if (snapshot.has(relative)) return;
  const full=path.join(root,relative), st=await lstat(full);
  if (st.isSymbolicLink()) throw Error('Refusing symlink '+relative);
  if (allowed && (st.isDirectory() ? 'directory' : 'file') !== allowed.get(relative))
    throw Error('Release input changed file type: '+JSON.stringify(relative));
  if (st.isDirectory()) {
    for (const e of await readdir(full)) await collect(root,relative+'/'+e,snapshot,allowed);
  } else if (st.isFile()) snapshot.set(relative,preparePackageEntry(await readFile(full)));
  else throw Error("Unsupported release entry: "+JSON.stringify(relative));
}
