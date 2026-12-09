import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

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
export async function gatherPackageEntries(root,relative,snapshot) {
  if (snapshot.has(relative)) return;
  const full=path.join(root,relative), st=await lstat(full);
  if (st.isSymbolicLink()) throw Error('Refusing symlink '+relative);
  if (st.isDirectory()) {
    for (const e of await readdir(full)) await gatherPackageEntries(root,relative+'/'+e,snapshot);
  } else if (st.isFile()) snapshot.set(relative,preparePackageEntry(await readFile(full)));
}
