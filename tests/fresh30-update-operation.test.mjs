import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {fixture, jsonResult, manifest, repo, run, serveArchive, write} from './managed-update-fixture.mjs';

const configure=process.env.AGY_TEST_CONFIGURE || path.join(repo,'dist/scoped/configure.mjs');
const git=async(dir,...args)=>(await run('git',['-c','commit.gpgsign=false','-c','core.autocrlf=false',
  '-c','user.name=Fixture','-c','user.email=test@example.invalid','-C',dir,...args])).stdout.trim();

test('pinned configure update does not fast-forward a clean worktree while its user is bisecting',async t=>{
  const f=await fixture(t), origin=path.join(f.root,'upstream'), active=path.join(f.root,'checkout'), other=path.join(f.root,'other worktree');
  await write(origin,'plugin.json',manifest);
  for(const name of ['mcp_config.json','hooks.json','dist/mcp-server.mjs','dist/ui/studio.html','dist/ui/inline-card.html',
    'dist/hook.mjs','dist/sidecar.mjs','dist/scoped/configure.mjs','dist/scoped/hook.mjs','skills/comfyui-studio/SKILL.md'])
    await write(origin,name,'fixture\n');
  await git(origin,'init','-b','main');await git(origin,'add','.');await git(origin,'commit','-m','first');
  await git(f.root,'clone','-b','main',origin,active);
  await git(active,'worktree','add','-b','local-inspection',other,'HEAD');
  const initial=await git(active,'rev-parse','HEAD');
  await write(origin,'dist/mcp-server.mjs','next\n');await git(origin,'commit','-am','next');
  const wanted=await git(origin,'rev-parse','HEAD'), requests=await serveArchive(t,Buffer.alloc(0),f.env,wanted);
  const cmd=(dir,...args)=>run(process.execPath,[configure,...args],{...f.opts,
    env:{...f.env,PATH:process.env.PATH,AGY_COMFYUI_PLUGIN_ROOT:dir,AGY_COMFYUI_DATA_DIR:path.join(f.root,'outside')}});
  // Starting without endpoints is legitimate. The worktree remains on main
  // with an empty porcelain status although the user's bisection is active.
  await git(active,'bisect','start');
  assert.equal(await git(active,'status','--porcelain'),'');
  assert.equal(await git(active,'branch','--show-current'),'main');
  const apply=()=>cmd(active,'--update','--branch','main','--expected-commit',wanted);
  // Check the observable mutation first: on the previous build the requested
  // update actually fast-forwards main and leaves the bisect in progress.
  await assert.rejects(apply(),e=>e.code===1 && /bisect/.test(e.stderr));
  assert.deepEqual(requests,[]);assert.equal(await git(active,'rev-parse','HEAD'),initial);
  await assert.rejects(fs.access(path.join(active,'.git','FETCH_HEAD')),{code:'ENOENT'});
  const check=await jsonResult(cmd(active,'--check-update','--branch','main'));
  assert.equal(check.dirty,false);assert.equal(check.gitOperation,'bisect');
  assert.equal(check.updateAvailable,true);assert.ok(!check.manualCommands.some(x=>x.includes('--update')));
  assert.equal((await jsonResult(cmd(other,'--check-update','--branch','main'))).gitOperation,undefined);
  await git(active,'bisect','reset');
  assert.equal((await jsonResult(apply())).newSha,wanted);
  assert.equal(await git(active,'rev-parse','HEAD'),wanted);
});

test('uncommitted merge with no changed files is local to its linked worktree',async t=>{
  const f=await fixture(t), root=path.join(f.root,'base'), linked=path.join(f.root,'release worktree');
  await write(root,'plugin.json',manifest);await git(root,'init','-b','main');await git(root,'add','.');await git(root,'commit','-m','base');
  await git(root,'worktree','add','-b','review',linked,'HEAD');
  await git(root,'commit','--allow-empty','-m','new revision with the same tree');
  await git(linked,'merge','--no-ff','--no-commit','main');
  assert.equal(await git(linked,'status','--porcelain'),'');
  const tip=await git(root,'rev-parse','HEAD'), previous=await git(linked,'rev-parse','HEAD');
  const requests=await serveArchive(t,Buffer.alloc(0),f.env,tip);
  const cli=(dir,...args)=>run(process.execPath,[configure,...args],{...f.opts,
    env:{...f.env,PATH:process.env.PATH,AGY_COMFYUI_PLUGIN_ROOT:dir,AGY_COMFYUI_DATA_DIR:path.join(f.root,'outside')}});
  assert.equal((await jsonResult(cli(linked,'--check-update'))).gitOperation,'merge');
  assert.equal((await jsonResult(cli(root,'--check-update'))).gitOperation,undefined);
  requests.length=0;
  await assert.rejects(cli(linked,'--update','--branch','main','--expected-commit',tip),e=>e.code===1 && /merge/.test(e.stderr));
  assert.deepEqual(requests,[]);assert.equal(await git(linked,'rev-parse','HEAD'),previous);
  assert.equal(await git(linked,'rev-parse','MERGE_HEAD'),tip);
});
