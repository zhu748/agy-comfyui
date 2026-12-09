import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import {recoverBundleSwap,swapBundleEntries} from '../src/config/bundle-update.ts';
import {snapshotManagedInstall,managedHandoff} from '../src/config/managed-backup.ts';
const fixture=t=>{const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'agy-update-recovery-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));return tmp;};
const read=p=>fs.readFileSync(p,'utf8');
test('failed bundle swap rolls the whole release back, including files newly introduced',t=>{
 const root=fixture(t),stage=fixture(t), names=['plugin.json','introduced','dist'],allowed=new Set(names);
 fs.mkdirSync(path.join(root,'dist'));fs.writeFileSync(path.join(root,'dist/file'),'old');
 fs.writeFileSync(path.join(root,'unrelated'),'mine');fs.writeFileSync(path.join(root,'plugin.json'),'old');
 fs.mkdirSync(path.join(stage,'dist'));fs.writeFileSync(path.join(stage,'dist/file'),'new');
 for(const n of names.slice(0,2)) fs.writeFileSync(path.join(stage,n),'new');
 const rename=fs.renameSync;
 const fault=t.mock.method(fs,'renameSync',(a,b)=>{
   if(a.endsWith(path.join('new','dist')) && b===path.join(root,'dist'))throw Error('simulated locked file');
   return rename(a,b);
 });
 assert.throws(()=>swapBundleEntries(root,stage,allowed,names),/locked/);
 assert.equal(read(path.join(root,'plugin.json')),'old');assert.equal(read(path.join(root,'dist/file')),'old');
 assert.ok(!fs.existsSync(path.join(root,'introduced')));assert.equal(read(path.join(root,'unrelated')),'mine');
 fault.mock.restore();
 swapBundleEntries(root,stage,allowed,names);assert.equal(read(path.join(root,'dist/file')),'new');
 assert.equal(read(path.join(root,'introduced')),'new');assert.equal(read(path.join(root,'unrelated')),'mine');
});
test('a prior interrupted swap is repaired, including an already-remounted old entry',t=>{
 const root=fixture(t),active=path.join(root,'.agy-comfyui-bundle-transaction-v1'), names=['plugin.json','dist'];
 fs.mkdirSync(path.join(active,'old'),{recursive:true});fs.mkdirSync(path.join(active,'new'));
 fs.writeFileSync(path.join(active,'journal.json'),JSON.stringify({marker:'agy-comfyui:bundle-swap:1',committed:false,
   rows:names.map(name=>({name,existed:true}))}));
 fs.writeFileSync(path.join(root,'plugin.json'),'newmanifest');fs.writeFileSync(path.join(active,'old','plugin.json'),'original');
 fs.writeFileSync(path.join(active,'new','dist'),'new package');fs.writeFileSync(path.join(root,'dist'),'old package');
 recoverBundleSwap(root,new Set(names));
 assert.equal(read(path.join(root,'plugin.json')),'original');assert.equal(read(path.join(root,'dist')),'old package');
 assert.ok(!fs.existsSync(active));
});
test('a failed managed install restores verified prior bytes when free, but never overwrites a conflict',t=>{
 const root=fixture(t),updates=fixture(t),p=path.join(root,'plugin.json');fs.writeFileSync(p,'old');
 fs.writeFileSync(path.join(root,'agy-comfyui.install-receipt.json'),JSON.stringify({id:'agy-comfyui',files:{
   'plugin.json':createHash('sha256').update('old').digest('hex')}}));
 const copy=snapshotManagedInstall(root,updates);
 assert.throws(()=>managedHandoff(copy,()=>{fs.unlinkSync(p);throw Error('failed reinstall');},
   ()=>!fs.existsSync(p),()=>fs.copyFileSync(path.join(copy,'plugin.json'),p)),/原版已/);
 assert.equal(read(p),'old');
 const keep=snapshotManagedInstall(root,updates);
 assert.throws(()=>managedHandoff(keep,()=>{throw Error('failed');},()=>false,()=>assert.fail('should not reinstall')),/已保留/);
 assert.equal(read(path.join(keep,'plugin.json')),'old');fs.writeFileSync(p,'changed');
 assert.throws(()=>snapshotManagedInstall(root,updates),/备份未通过/);
});
