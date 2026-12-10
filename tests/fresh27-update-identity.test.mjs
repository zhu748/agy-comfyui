import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {fixture, jsonResult, manifest, receipt, repo, run, serveArchive, sha, write} from './managed-update-fixture.mjs';
const configure=process.env.AGY_TEST_CONFIGURE || path.join(repo,'dist/scoped/configure.mjs');
test('a Git backup inside an AGY managed install does not become its update origin',async t=>{
  const f=await fixture(t), data=path.join(f.root,'outside');
  await write(f.plugin,'plugin.json',manifest);
  await write(f.plugin,receipt,'{"id":"agy-comfyui","sidecarDefinition":false}');
  const git=(...args)=>run('git',['-c','commit.gpgsign=false','-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-C',f.plugin,...args]);
  await git('init','-b','main');await git('add','.');await git('commit','-m','Back up local installation');
  const original=(await git('rev-parse','HEAD')).stdout.trim();
  const requests=await serveArchive(t,Buffer.alloc(0),f.env,original);
  Object.assign(f.env,{AGY_COMFYUI_PLUGIN_ROOT:f.plugin,AGY_COMFYUI_DATA_DIR:data});
  const cmd=(...args)=>run(process.execPath,[configure,...args],f.opts);
  const checked=await jsonResult(cmd('--check-update'));
  assert.equal(checked.installMode,'managed');assert.notEqual(checked.localCommitSha,original);
  assert.ok(!checked.manualCommands.some(c=>c.includes('--update')));
  const before=requests.length;
  await assert.rejects(cmd('--update','--expected-commit',original),e=>e.code===1 && /Git.*收据|收据.*Git/.test(e.stderr));
  assert.equal(requests.length,before);assert.equal((await git('rev-parse','HEAD')).stdout.trim(),original);
  assert.equal((await git('status','--porcelain')).stdout,'');
});
test('check and apply reject another plugin or an unreadable identity before remote lookup or cache creation',async t=>{
  const f=await fixture(t), other=path.join(f.root,'another-plugin'),data=path.join(f.root,'outside');
  const requests=await serveArchive(t,Buffer.alloc(0),f.env);
  Object.assign(f.env,{AGY_COMFYUI_PLUGIN_ROOT:other,AGY_COMFYUI_DATA_DIR:data});
  for(const meta of [{name:'another-plugin',version:'0.0.1'},{name:'agy-comfyui',version:'unknown'}]){
    await write(other,'plugin.json',JSON.stringify(meta));
    for(const flags of [['--check-update'],['--update','--expected-commit',sha]])
      await assert.rejects(run(process.execPath,[configure,...flags],f.opts),e=>e.code===1 && /plugin\.json/.test(e.stderr));
  }
  assert.deepEqual(requests,[]);await assert.rejects(fs.access(data),{code:'ENOENT'});
});
