import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {gatherPackageEntries,gitPackagePaths} from '../scripts/package-snapshot.mjs';

test('a Git release refuses untracked or ignored files even inside a tracked package tree',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'agy-zip-inputs-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const dir=path.join(root,'docs','reviews');
  await mkdir(dir,{recursive:true});
  const git=(...args)=>execFileSync('git',['-C',root,...args],{stdio:'ignore'});
  // Clean archives, which have no working tree, retain their offline build path.
  assert.equal(await gitPackagePaths(root),undefined);
  git('init','-q');await writeFile(path.join(root,'.gitignore'),'*.local\n');
  await writeFile(path.join(dir,'说明.md'),'tracked release report');git('add','.gitignore','docs');
  await writeFile(path.join(dir,'notes.local'),'private scratch fixture');
  await assert.rejects(gatherPackageEntries(root,'docs',new Map(),await gitPackagePaths(root)),/Untracked release input.*notes\.local/);
  await rm(path.join(dir,'notes.local'));
  await writeFile(path.join(dir,'new.md'),'new release report');
  await assert.rejects(gatherPackageEntries(root,'docs',new Map(),await gitPackagePaths(root)),/Untracked release input.*new\.md/);
  git('add','docs/reviews/new.md');
  const snapshot=new Map();await gatherPackageEntries(root,'docs',snapshot,await gitPackagePaths(root));
  assert.deepEqual([...snapshot.keys()].sort(),['docs/reviews/new.md','docs/reviews/说明.md']);
});
