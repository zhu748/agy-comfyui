import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {fixture, jsonResult, manifest, repo, run, serveArchive, write} from './managed-update-fixture.mjs';

const configure=process.env.AGY_TEST_CONFIGURE || path.join(repo,'dist/scoped/configure.mjs');
const git=async(dir,...args)=>(await run('git',['-c','commit.gpgsign=false','-c','core.autocrlf=false','-c','user.name=Test','-c','user.email=test@example.invalid','-C',dir,...args])).stdout.trim();
async function repos(t){
  const f=await fixture(t),root=path.join(f.root,'plugin'),outer=path.join(f.root,'outer');
  for(const [dir,name] of [[root,'plugin-only'],[outer,'outer-only']]){
    await write(dir,'plugin.json',manifest);await write(dir,name,name);
    await git(dir,'init','-b','main');await git(dir,'add','.');await git(dir,'commit','-m',name);
  }
  const head=await git(root,'rev-parse','HEAD');
  Object.assign(f.env,{PATH:process.env.PATH,AGY_COMFYUI_PLUGIN_ROOT:root,AGY_COMFYUI_DATA_DIR:path.join(f.root,'outside'),
    GIT_DIR:path.join(outer,'.git'),GIT_WORK_TREE:outer,GIT_INDEX_FILE:path.join(outer,'.git','index')});
  return {f,root,outer,head};
}
test('configure reads its named checkout, even inside another Git command, and refuses a dirty update',async t=>{
  const {f,root,outer,head}=await repos(t), foreignHead=await git(outer,'rev-parse','HEAD');
  await serveArchive(t,Buffer.alloc(0),f.env);
  await git(root,'config','status.showUntrackedFiles','no');await write(root,'local-note','preserve');
  const cmd=(...args)=>run(process.execPath,[configure,...args],f.opts);
  const check=await jsonResult(cmd('--check-update'));
  assert.equal(check.localCommitSha,head);assert.equal(check.dirty,true);
  await assert.rejects(cmd('--update','--expected-commit',check.remoteCommitSha),e=>/未提交/.test(e.stderr));
  assert.equal(await git(root,'rev-parse','HEAD'),head);assert.equal(await git(outer,'rev-parse','HEAD'),foreignHead);
  assert.equal(await fs.readFile(path.join(root,'local-note'),'utf8'),'preserve');
  for(const dir of [root,outer]) await assert.rejects(fs.access(path.join(dir,'.git','FETCH_HEAD')),{code:'ENOENT'});
});
test('release membership and provenance follow the actual checkout index, including in a linked worktree',async t=>{
  const {f,root,head}=await repos(t);const linked=path.join(f.root,'release worktree');
  await git(root,'worktree','add','-b','release-test',linked,'HEAD');
  await git(linked,'config','status.showUntrackedFiles','no');await write(linked,'local-note','not in release');
  const script="import {gitPackagePaths} from "+JSON.stringify(new URL('../scripts/package-snapshot.mjs',import.meta.url).href)+
    ";import {checkoutOrigin} from "+JSON.stringify(new URL('../scripts/verify/build-origin.mjs',import.meta.url).href)+
    ";const root=process.argv[1];console.log(JSON.stringify({files:[...(await gitPackagePaths(root)).keys()].sort(),origin:await checkoutOrigin(root,'0.0.1')}))";
  const got=await jsonResult(run(process.execPath,['--input-type=module','-e',script,linked],f.opts));
  assert.deepEqual(got.files,['plugin-only','plugin.json']);assert.deepEqual(got.origin,{branch:'release-test',commit:head,version:'0.0.1',dirty:true});
});
test('a repository configured to use a different worktree is not the plugin checkout',async t=>{
  const {f,root,outer}=await repos(t);
  await git(root,'config','core.worktree',outer);
  const requests=await serveArchive(t,Buffer.alloc(0),f.env);
  for(const args of [['--check-update'],['--update']])
    await assert.rejects(run(process.execPath,[configure,...args],f.opts),e=>/Git checkout root/.test(e.stderr));
  assert.deepEqual(requests,[]);
});
