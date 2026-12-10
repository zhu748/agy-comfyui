// A ZIP's own checksum list proves consistency, not that it is the intended
// product. Compare both layouts to the independent build inputs on disk.
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import layout from '../package-layout.json' with {type:'json'};
import {gitPackagePaths} from '../package-snapshot.mjs';

const origin = 'dist/build-origin.json';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export async function verifyPayloadSnapshot(root, install, source, shape=layout) {
  const indexed = await gitPackagePaths(root);
  const shared = new Set(), all = new Set();
  const dirs = new Set(['.']);
  async function requireDirectory(rel) {
    if (dirs.has(rel)) return;
    await requireDirectory(path.posix.dirname(rel));
    if (!(await fs.lstat(path.join(root,rel))).isDirectory())
      throw Error('Release input parent is not an ordinary directory: '+rel);
    dirs.add(rel);
  }
  async function collect(rel, target) {
    if (rel === origin || target.has(rel)) return; // synthetic provenance is not an input file
    await requireDirectory(path.posix.dirname(rel));
    const stat = await fs.lstat(path.join(root, rel));
    if (stat.isDirectory()) {
      dirs.add(rel);
      for (const name of await fs.readdir(path.join(root, rel))) await collect(rel+'/'+name,target);
    } else if (stat.isFile()) target.add(rel);
    else throw Error('Unsupported release input: '+JSON.stringify(rel));
  }
  async function expected(roots, target) {
    if (!indexed) {
      // A raw upstream tarball has no Git index or release manifest.
      for (const rel of roots) await collect(rel,target);
      return;
    }
    for (const rel of roots) {
      if (!indexed.has(rel)) throw Error('Missing declared release input: '+JSON.stringify(rel));
      for (const [name,kind] of indexed)
        if (kind==='file' && name!==origin && (name===rel || name.startsWith(rel+'/'))) target.add(name);
    }
  }
  await expected(shape.common, shared);
  for (const name of shared) all.add(name);
  await expected(shape.sourceOnly, all);
  const own = (entries,k) => Object.hasOwn(entries,k);
  if (own(install,origin)!==own(source,origin)) throw Error('Build provenance differs between release ZIPs.');
  for (const [label,entries,wanted] of [['install',install,shared],['source',source,all]]) {
    for (const name of wanted) if (!own(entries,name)) throw Error(label+' ZIP missing build input: '+name);
    for (const name of Object.keys(entries))
      if (!wanted.has(name) && name!=='SHA256SUMS.txt' && name!==origin)
        throw Error(label+' ZIP contains an undeclared file: '+name);
  }
  // Shared archive bytes are compared by the caller. Read each input only
  // once; do not silently approve last week's ZIPs with the same version.
  for (const name of all) {
    const file=path.join(root,name);
    await requireDirectory(path.posix.dirname(name));
    const stat=await fs.lstat(file);
    if (!stat.isFile() || stat.size!==source[name].byteLength || digest(await fs.readFile(file))!==digest(source[name]))
      throw Error('Source ZIP differs from current build input: '+name);
  }
}
