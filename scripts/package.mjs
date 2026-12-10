// Reproducible, portable classic ZIP. No external ZIP program, network or Python needed.
import { lstat, readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gatherPackageEntries, preparePackageEntry, gitPackagePaths } from './package-snapshot.mjs';
import { createHash } from 'node:crypto';
import { releasePathRegistry } from './windows/release-paths.mjs';
import { comfyHookBindingErrors, comfySidecarBindingErrors, comfySidecarManifest, comfySidecarRuntime, verifyRuntime } from './windows/verify-runtime.mjs';
import { execFileSync } from 'node:child_process';
const root = fileURLToPath(new URL('..', import.meta.url)),
  args = process.argv.slice(2);
if (args.length && !(args.length === 2 && args[0] === '--out'))
  throw Error('Usage: node scripts/package.mjs [--out directory]');
const dest = path.resolve(args[1] || path.join(root, 'release')),
  ver = JSON.parse(await readFile(path.join(root, 'plugin.json'), 'utf8')).version;
// A valid manifest can still advertise a stale tool or a dangling UI entry.
// Fail before creating ZIPs even when package is run without the verify task.
const hookErrors = comfyHookBindingErrors(JSON.parse(await readFile(path.join(root, "hooks.json"), "utf8")));
if (hookErrors.length) throw Error(hookErrors.join(" "));
const sidecarErrors = comfySidecarBindingErrors(JSON.parse(await readFile(path.join(root, comfySidecarManifest), "utf8")));
if (sidecarErrors.length) throw Error(sidecarErrors.join(" "));
if (!(await lstat(path.join(root, comfySidecarRuntime), { throwIfNoEntry: false }))?.isFile())
  throw Error("Missing ordinary Sidecar runtime file: " + comfySidecarRuntime);
await verifyRuntime(root, ver);
await mkdir(dest, { recursive: true });
// Generate the inventory from the exact binaries about to be shipped, not a hand-written capability list.
const inventory=execFileSync(process.execPath,[path.join(root,'scripts/verify/inventory.mjs'),root],{cwd:root,encoding:'utf8'});
JSON.parse(inventory);
await writeFile(path.join(root,'docs/MCP-INVENTORY.json'),inventory);
const common = ['plugin.json','mcp_config.json','hooks.json','sidecars','rules','skills','assets','dist','examples',
  'release-commits.json',
  'Install.ps1','Uninstall.ps1','scripts/install.ps1','scripts/install.cmd','scripts/uninstall.ps1','scripts/windows',
  'LICENSE','NOTICE','README.md','THIRD_PARTY_NOTICES.md','ARCHITECTURE.md','CHANGELOG.md',
  'docs/host','docs/reviews','docs/SCOPED-LICENSE.txt','docs/PRIOR-INVENTORY.json','docs/MCP-INVENTORY.json','docs/INTEGRATED-TOOLS.md','docs/MERGED-UI.md'];
const sourceOnly = ['src','tests','scripts','package.json','package-lock.json','tsconfig.json','.gitignore','.gitattributes','.github','docs/upstream'];
const sha = (b) => createHash('sha256').update(b).digest('hex');
async function pack(filename, snapshot) {
  const list = new Map(snapshot); // Each package's checksum manifest is distinct.
  const before = [...list.keys()].sort();
  list.set('SHA256SUMS.txt', preparePackageEntry(Buffer.from(before.map((k) => list.get(k).hash + '  ' + k).join('\n') + '\n')));
  const locals = [],
    central = [];
  let offset = 0;
  for (const key of [...list.keys()].sort()) {
    const {size,c,blob} = list.get(key), n = Buffer.from(key);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x800, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(0x21, 12);
    lh.writeUInt32LE(c, 14);
    lh.writeUInt32LE(blob.length, 18);
    lh.writeUInt32LE(size, 22);
    lh.writeUInt16LE(n.length, 26);
    locals.push(lh, n, blob);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(0x21, 14);
    ch.writeUInt32LE(c, 16);
    ch.writeUInt32LE(blob.length, 20);
    ch.writeUInt32LE(size, 24);
    ch.writeUInt16LE(n.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, n);
    offset += 30 + n.length + blob.length;
  }
  const directory = Buffer.concat(central),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(list.size, 8);
  end.writeUInt16LE(list.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  const zip = Buffer.concat([...locals, directory, end]);
  await writeFile(path.join(dest, filename), zip);
  console.log(sha(zip) + '  ' + filename + ' (' + list.size + ' files, ' + zip.length + ' bytes)');
}
// Read/hash/compress common entries once. Besides reducing work, this ensures
// both output archives install the same bytes if a local file changes mid-build.
const allowed=await gitPackagePaths(root), snapshot=new Map();
for (const p of common) await gatherPackageEntries(root,p,snapshot,allowed);
const originPath='dist/build-origin.json';
// A rebuilt ZIP records the checkout it was built from. Repacking an extracted
// source ZIP has no Git proof for its current contents.
snapshot.delete(originPath);
try {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], {encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  if (path.resolve(git('rev-parse','--show-toplevel')) === path.resolve(root)) {
    const commit = git('rev-parse','HEAD');
    const branch = git('rev-parse','--abbrev-ref','HEAD');
    const dirty = !!git('status','--porcelain');
    if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))
      snapshot.set(originPath,preparePackageEntry(Buffer.from(JSON.stringify({version:ver,commit,branch,dirty},null,2)+'\n')));
  }
} catch { /* Building from an extracted source package requires no Git. */ }
const sources=new Map(snapshot);
for (const p of sourceOnly) await gatherPackageEntries(root,p,sources,allowed);
for (const entries of [snapshot, sources]) {
  const register = releasePathRegistry();
  register('SHA256SUMS.txt');
  for (const name of entries.keys()) {
    if (name === 'SHA256SUMS.txt') throw Error('Reserved release checksum filename');
    register(name);
  }
}
// A rejected source-only entry must not replace last run's install ZIP.
await pack('agy-comfyui-' + ver + '.zip', snapshot);
await pack('agy-comfyui-' + ver + '-source.zip', sources);
