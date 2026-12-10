import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { fixture, published, repo, serveArchive, update, write } from './managed-update-fixture.mjs';

const runtime = published.filter(k => !['package.json','src/mcp/server.ts','scripts/build.mjs'].includes(k));
const sourceFiles = ['src/mcp/server.ts','package.json','package-lock.json','tsconfig.json','.gitignore','.gitattributes',
  '.github/workflows/ci.yml','tests/updater.test.mjs','scripts/build.mjs','scripts/package.mjs','scripts/package-layout.json','docs/upstream/notice-intro.md'];
const hash = b => createHash('sha256').update(b).digest('hex');
const sums = entries => Object.entries(entries).map(([name, bytes])=>hash(bytes)+'  '+name+'\n').join('');
async function setup(t, kind, omit, changeLayout = false) {
  const f = await fixture(t), root = path.join(f.root,'portable'), entries = {};
  for (const name of [...runtime,...sourceFiles])
    entries[name] = await fs.readFile(path.join(repo,name));
  const original = Object.fromEntries(runtime.map(k=>[k,entries[k]]));
  if(kind !== 'runtime') for(const k of sourceFiles) original[k] = Buffer.from('old '+k);
  for(const [k,b] of Object.entries(original)) await write(root,k,b);
  if(kind !== 'raw') await write(root,'SHA256SUMS.txt',sums(original));
  await write(root,'node_modules/operator.txt','mine');
  if(omit) delete entries[omit];
  if(changeLayout){
    const next=JSON.parse(entries['scripts/package-layout.json']);
    next.common.push('scripts/new-required-runtime.mjs');
    entries['scripts/package-layout.json']=Buffer.from(JSON.stringify(next));
  }
  Object.assign(f.env, {AGY_COMFYUI_PLUGIN_ROOT:root,AGY_COMFYUI_DATA_DIR:path.join(f.root,'data')});
  await serveArchive(t,zipSync(entries),f.env);
  return {root, entries, original, apply:()=>update(f.opts), read:k=>fs.readFile(path.join(root,k))};
}
test('configure upgrades all inventoried source ZIP build inputs with dist and refuses local source changes first',async t=>{
  const {root,entries,original,apply,read}=await setup(t,'source');
  const src='src/mcp/server.ts';
  await write(root,src,'local edit');
  await assert.rejects(apply(),e=>e.code===1 && /本地改动/.test(e.stderr));
  assert.equal((await read(src)).toString(),'local edit');
  assert.equal((await read('SHA256SUMS.txt')).toString(),sums(original));
  await write(root,src,original[src]);
  assert.equal((await apply()).updated,true);
  const inventory=(await read('SHA256SUMS.txt')).toString().trimEnd().split('\n');
  for(const k of sourceFiles) {
    assert.deepEqual(await read(k),entries[k],k);
    assert.ok(inventory.includes(hash(entries[k])+'  '+k),k);
  }
  assert.equal((await read('node_modules/operator.txt')).toString(),'mine');
});
test('configure keeps the runtime ZIP free of build scripts and source-only docs',async t=>{
  const {apply,read}=await setup(t,'runtime');
  assert.equal((await apply()).updated,true);
  for(const k of sourceFiles) await assert.rejects(read(k),{code:'ENOENT'},k);
  assert.ok((await read('scripts/windows/manage.mjs')).length);
  assert.equal((await read('node_modules/operator.txt')).toString(),'mine');
});
test('configure refuses a partial source candidate or a raw source folder without an edit baseline',async t=>{
  for(const [kind, reason] of [['source',/缺少完整源码包条目/],['raw',/无法安全原地更新/]]) {
    const {apply,read,original}=await setup(t,kind,'package-lock.json');
    await assert.rejects(apply(),e=>e.code===1 && reason.test(e.stderr));
    assert.deepEqual(await read('src/mcp/server.ts'),original['src/mcp/server.ts']);
    await assert.rejects(read('dist/build-origin.json'),{code:'ENOENT'});
  }
});

test('configure does not silently discard a required component from a newer package layout',async t=>{
  for(const [omit, changed] of [[undefined,true],['scripts/package-layout.json',false]]){
    const {apply,read}=await setup(t,'runtime',omit,changed);
    await assert.rejects(apply(),e=>e.code===1 && /发行布局/.test(e.stderr));
    await assert.rejects(read('dist/build-origin.json'),{code:'ENOENT'});
  }
});
