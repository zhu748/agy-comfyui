import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {zipSync} from 'fflate';
import {fixture, jsonResult, manifest, published, repo, run, serveArchive, update, write} from './managed-update-fixture.mjs';

const configure=process.env.AGY_TEST_CONFIGURE || path.join(repo,'dist/scoped/configure.mjs');
const runtime=published.filter(k=>!['package.json','src/mcp/server.ts','scripts/build.mjs'].includes(k));
test('configure keeps a receiptless standard AGY profile out of the portable replacement path', async t=>{
  const f=await fixture(t), bytes={};
  for(const rel of runtime) bytes[rel]=await fs.readFile(path.join(repo,rel));
  await write(f.plugin,'plugin.json',manifest);
  await write(f.plugin,'dist/mcp-server.mjs','original runtime in host profile');
  await write(f.plugin,'dist/operator-note.txt','operator local file');
  const requests=await serveArchive(t,zipSync(bytes),f.env);
  Object.assign(f.env,{AGY_COMFYUI_PLUGIN_ROOT:f.plugin,AGY_COMFYUI_DATA_DIR:path.join(f.root,'data')});
  const checked=await jsonResult(run(process.execPath,[configure,'--check-update'],f.opts));
  const previous=requests.length;
  const result=await update(f.opts).catch(e=>e);
  assert.notEqual(result.updated,true,'a host-owned installation was replaced in place');
  assert.equal(checked.installMode,'host-profile');
  assert.equal(checked.updateAvailable,true,'remote availability remains a separate fact');
  assert.ok(!checked.manualCommands.some(cmd=>/--update\b|plugin uninstall/.test(cmd)));
  assert.equal(result.code,1);assert.match(result.stderr,/宿主.*收据/);
  assert.equal(requests.length,previous,'no update network activity for a known non-writable profile');
  assert.equal(await fs.readFile(path.join(f.plugin,'dist/mcp-server.mjs'),'utf8'),'original runtime in host profile');
  assert.equal(await fs.readFile(path.join(f.plugin,'dist/operator-note.txt'),'utf8'),'operator local file');
  await assert.rejects(fs.access(path.join(f.plugin,'dist/build-origin.json')),{code:'ENOENT'});
});

test('receiptless profile recovery does not consume a journal from an older portable updater', async t=>{
  const f=await fixture(t), txn=path.join(f.plugin,'.agy-comfyui-bundle-transaction-v1');
  await fs.mkdir(path.join(txn,'new'),{recursive:true});await fs.mkdir(path.join(txn,'old'));
  // During an interrupted rename, there need not be a manifest at the installation root.
  await write(txn,'old/plugin.json',manifest);await write(txn,'new/plugin.json',manifest);
  await write(txn,'journal.json',JSON.stringify({marker:'agy-comfyui:bundle-swap:1',committed:false,rows:[{name:'plugin.json',existed:true}]}));
  await serveArchive(t,zipSync({}),f.env);
  Object.assign(f.env,{AGY_COMFYUI_PLUGIN_ROOT:f.plugin,AGY_COMFYUI_DATA_DIR:path.join(f.root,'data')});
  await assert.rejects(update(f.opts),e=>e.code===1 && /宿主.*收据/.test(e.stderr));
  await fs.access(path.join(txn,'old/plugin.json'));await fs.access(path.join(txn,'new/plugin.json'));
  await assert.rejects(fs.access(path.join(f.plugin,'plugin.json')),{code:'ENOENT'});
});

test('managed profile leaves a stray portable journal intact for manual review', async t=>{
  const f=await fixture(t), txn=path.join(f.plugin,'.agy-comfyui-bundle-transaction-v1');
  await write(f.plugin,'plugin.json',manifest);await write(f.plugin,'agy-comfyui.install-receipt.json','{}');
  await fs.mkdir(path.join(txn,'new'),{recursive:true});await fs.mkdir(path.join(txn,'old'));
  await write(txn,'journal.json',JSON.stringify({marker:'agy-comfyui:bundle-swap:1',committed:true,rows:[]}));
  const requests=await serveArchive(t,zipSync({}),f.env);
  Object.assign(f.env,{AGY_COMFYUI_PLUGIN_ROOT:f.plugin,AGY_COMFYUI_DATA_DIR:path.join(f.root,'data')});
  await assert.rejects(update(f.opts),e=>e.code===1 && /宿主.*恢复记录/.test(e.stderr));
  assert.deepEqual(requests,[]);await fs.access(path.join(txn,'journal.json'));
});
