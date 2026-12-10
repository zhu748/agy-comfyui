// Linux/POSIX check of the actual returned manual commands, not a host agent call.
// Requires the native official AGY CLI; uses only a disposable profile and loopback update source.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { fixture, jsonResult, manager, published, receipt, repo, run, serveArchive, sha, update, write } from '../managed-update-fixture.mjs';

test('staged candidate validates, then the original guarded updater installs the pinned revision', async t=>{
  const cli=process.env.AGY_TEST_CLI;
  assert.ok(cli && path.isAbsolute(cli) && process.platform!=='win32','set AGY_TEST_CLI to the official Linux executable');
  const f=await fixture(t), bundle=path.join(f.root,'candidate'), bytes={};
  for(const rel of published) {
    bytes[rel]=await fs.readFile(path.join(repo,rel));
    await write(bundle,rel,bytes[rel]);
  }
  const manage=(...args)=>run(process.execPath,[path.join(bundle,manager),...args],f.opts);
  const listed=()=>jsonResult(run(cli,['plugin','list','--json'],f.opts));
  f.env.AGY_CLI=cli;
  assert.deepEqual(await listed(),[]);
  await manage('install','--with-sidecar');
  try{
    const orig=await fs.readFile(path.join(f.plugin,receipt));
    Object.assign(f.env,{AGY_CLI:path.join(f.bin,'missing'),AGY_COMFYUI_PLUGIN_ROOT:f.plugin,
      AGY_COMFYUI_DATA_DIR:path.join(f.root,"operator's update data")});
    await serveArchive(t,zipSync(bytes),f.env);
    const staged=await update(f.opts);
    assert.equal(staged.method,'staged_manual');
    assert.equal(staged.updated,false);
    assert.deepEqual(await fs.readFile(path.join(f.plugin,receipt)),orig);
    const [validation,guarded]=staged.manualCommands;
    // Use the commands exactly as presented to a POSIX operator, including a path containing an apostrophe.
    f.env.AGY_CLI=cli;
    const args=['-c'];
    const checked=await run('/bin/sh',[...args,validation],f.opts);
    assert.match(checked.stdout,/official validation passed/);
    assert.deepEqual(await fs.readFile(path.join(f.plugin,receipt)),orig);
    const applied=await jsonResult(run('/bin/sh',[...args,guarded],f.opts));
    assert.equal(applied.method,'agy_managed_reinstall');
    assert.equal(applied.newSha,sha);
    const after=await jsonResult(manage('inspect'));
    assert.equal(after.hostRegistration,'recognized');
    assert.equal(after.pluginEnabled,true);
    assert.equal(after.sidecarDefinition,true);
    assert.equal(JSON.parse(await fs.readFile(path.join(f.plugin,'dist/build-origin.json'),'utf8')).commit,sha);
    assert.equal((await listed()).length,1);
  }finally{f.env.AGY_CLI=cli;await manage('uninstall');}
  assert.deepEqual(await listed(),[]);
});
