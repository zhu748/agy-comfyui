// Rebuild the shipped notice locally from npm-ci-installed packages. No network.
import { readFile, writeFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
const here=path.dirname(fileURLToPath(import.meta.url));
const root=path.resolve(here,'../..');
const lock=JSON.parse(await readFile(path.join(root,'package-lock.json'),'utf8'));
const entries=Object.entries(lock.packages).filter(([rel,info])=>rel && (!info.dev || rel==='node_modules/esbuild')).sort(([a],[b])=>a<b?-1:a>b?1:0);
const noticeName=/^(?:licen[cs]e|notice[s]?|copying|copyright)(?:[-._].*)?$/i;
const groups=new Map(); const packages=new Set();
for (const [rel, entry] of entries) {
  if (!/^(?:node_modules\/(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9_-][A-Za-z0-9._-]*)(?:\/node_modules\/(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/.test(rel)) throw Error('Unexpected npm lock path: '+rel);
  if (entry.link) throw Error('Manual attribution required for linked dependency: '+rel);
  const dir=path.join(root,rel);
  const info=JSON.parse(await readFile(path.join(dir,'package.json'),'utf8'));
  if(entry.version!==info.version) throw Error('Installed version not in lockfile: '+rel);
  const label=info.name+'@'+info.version; packages.add(label);
  const files=(await readdir(dir,{withFileTypes:true})).filter(f=>f.isFile() && noticeName.test(f.name)).map(f=>f.name).sort();
  if (!files.length) throw Error('Missing full license/notice: '+label);
  for(const f of files) {
    if ((await stat(path.join(dir,f))).size > 1024*1024) throw Error('Oversized license, verify manually: '+label);
    const raw=await readFile(path.join(dir,f),'utf8'); // retain original text and line endings
    const digest=createHash('sha256').update(raw).digest('hex');
    if (!groups.has(digest)) groups.set(digest,{source:raw, labels:new Set()});
    groups.get(digest).labels.add(label+' ('+f+')');
  }
}
const intro=(await readFile(path.join(here,'notice-intro.md'),'utf8')).trimEnd();
const chunks=[intro,'\n\n```text\nnode docs/upstream/collect-licenses.mjs\n```\n',
  '\n本次 '+packages.size+' 个不同的包/版本，'+groups.size+' 份不同声明。\n'];
let i=0;
for(const {source,labels} of groups.values()) {
  const n=++i;
  chunks.push('\n### '+n+'. '+[...labels].join(' · ')+'\n\n~~~~text\n'+source+(source.endsWith('\n')?'':'\n')+'~~~~\n');
}
const notice=path.join(root,'THIRD_PARTY_NOTICES.md');
const output=chunks.join('');
if(process.argv.includes('--check')){
  if (await readFile(notice,'utf8')!==output) throw Error('Stale third-party notices; run collect-licenses.mjs');
} else {
  await writeFile(notice,output);
}
console.log('THIRD_PARTY_NOTICES.md: '+packages.size+' packages, '+groups.size+' unique notices');
