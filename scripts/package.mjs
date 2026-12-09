// Reproducible, portable classic ZIP. No external ZIP program, network or Python needed.
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
const root = fileURLToPath(new URL('..', import.meta.url)),
  args = process.argv.slice(2);
if (args.length && !(args.length === 2 && args[0] === '--out'))
  throw Error('Usage: node scripts/package.mjs [--out directory]');
const dest = path.resolve(args[1] || path.join(root, 'release')),
  ver = JSON.parse(await readFile(path.join(root, 'plugin.json'), 'utf8')).version;
await mkdir(dest, { recursive: true });
// Generate the inventory from the exact binaries about to be shipped, not a hand-written capability list.
const inventory=execFileSync(process.execPath,[path.join(root,'scripts/verify/inventory.mjs'),root],{cwd:root,encoding:'utf8'});
JSON.parse(inventory);
await writeFile(path.join(root,'docs/MCP-INVENTORY.json'),inventory);
const common = ['plugin.json','mcp_config.json','hooks.json','sidecars','rules','skills','assets','dist','examples',
  'Install.ps1','Uninstall.ps1','scripts/install.ps1','scripts/install.cmd','scripts/uninstall.ps1','scripts/windows',
  'LICENSE','NOTICE','README.md','THIRD_PARTY_NOTICES.md','ARCHITECTURE.md','RESEARCH.md','TEST_REPORT.md','REVIEW.zh-CN.md','CHANGELOG.md','docs/host','docs/AUDIT.md','docs/SCOPED-LICENSE.txt','docs/CONTROL-MERGE.md','docs/INTEGRATION.md','docs/PARITY-0.2.1.md','docs/PRIOR-INVENTORY.json','docs/MCP-INVENTORY.json','docs/INTEGRATED-TOOLS.md','docs/MERGED-UI.md','docs/upstream/SCOPED-RESEARCH.md','docs/upstream/SHARED-RESEARCH.md'];
const source = [...common,'src','tests','scripts','package.json','package-lock.json','tsconfig.json','.gitignore','.gitattributes','.github','docs/upstream'];
async function gather(relative, list) {
  const full = path.join(root, relative);
  const { lstat } = await import('node:fs/promises');
  const st = await lstat(full);
  if (st.isSymbolicLink()) throw Error('Refusing symlink ' + relative);
  if (st.isDirectory()) {
    for (const e of await readdir(full)) await gather(relative + '/' + e, list);
  } else if (st.isFile()) list.set(relative, await readFile(full));
}
const sha = (b) => createHash('sha256').update(b).digest('hex');
const table = Array.from({ length: 256 }, (_, x) => {
  for (let i = 0; i < 8; i++) x = x & 1 ? 0xedb88320 ^ (x >>> 1) : x >>> 1;
  return x >>> 0;
});
function crc(b) {
  let x = 0xffffffff;
  for (const v of b) x = table[(x ^ v) & 255] ^ (x >>> 8);
  return (x ^ 0xffffffff) >>> 0;
}
async function pack(filename, paths) {
  const list = new Map();
  for (const p of paths) await gather(p, list);
  const before = [...list.keys()].sort();
  list.set('SHA256SUMS.txt', Buffer.from(before.map((k) => sha(list.get(k)) + '  ' + k).join('\n') + '\n'));
  const locals = [],
    central = [];
  let offset = 0;
  for (const key of [...list.keys()].sort()) {
    const data = list.get(key),
      n = Buffer.from(key),
      blob = deflateRawSync(data, { level: 9 });
    const c = crc(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x800, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(0x21, 12);
    lh.writeUInt32LE(c, 14);
    lh.writeUInt32LE(blob.length, 18);
    lh.writeUInt32LE(data.length, 22);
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
    ch.writeUInt32LE(data.length, 24);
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
await pack('agy-comfyui-' + ver + '.zip', common);
await pack('agy-comfyui-' + ver + '-source.zip', source);
