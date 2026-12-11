import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PluginStore } from '../src/store/store.ts';
import { getNativeMedia, getNativeOutputs, forgetNativeAsset } from '../src/merged/receipts.ts';

process.env.AGY_COMFYUI_NO_POINTER='1';
const make=(t)=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agy-store-audit-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return new PluginStore(dir);};
const base={id:'job_sample',clientId:'local',studioScope:'owner',createdAt:new Date(0).toISOString(),
 workflowName:'old',mode:'async',promptId:'deviceid',status:'running',outputs:[],promptGraph:{heavy:'old graph'},
 progress:{percent:0,label:'running',isDeterminate:true}};
test('pruning preserves the owner and file of indexed media without retaining full graphs in job lists',async t=>{
 const store=make(t);store.saveJob({...base});const file=path.join(store.paths.outputsDir,base.id,'a.png');
 fs.mkdirSync(path.dirname(file));fs.writeFileSync(file,'ABCDE');
 const item={id:'asset_job_sample_1',kind:'image',filename:'a.png',type:'output',subfolder:'',localPath:file};
 store.finishJob({...base,status:'completed',outputs:[item]},[{...item,jobId:base.id,promptId:base.promptId,studioScope:base.studioScope}]);
 store.pruneOldJobs(0);
 const reopened=new PluginStore(store.paths.dataDir);
 assert.equal(reopened.listJobs().length,0);
 assert.equal(reopened.getJob(base.id).promptGraph,undefined);
 assert.equal((await getNativeOutputs(reopened,base.id,'owner')).outputs[0].id,item.id);
 const first=await getNativeMedia(reopened,base.id,'owner',{outputId:item.id,limit:1});
 assert.equal(first.nextOffset,1);
 const r=await getNativeMedia(reopened,base.id,'owner',{outputId:item.id,offset:first.nextOffset,limit:2,mediaRevision:first.mediaRevision});
 assert.equal(Buffer.from(r.data,'base64').toString(),'BC');
 await assert.rejects(getNativeMedia(reopened,base.id,'other',{outputId:item.id}),/权限/);
 await forgetNativeAsset(reopened,base.id,'owner',{outputId:item.id,confirm:true});
 reopened.pruneOldJobs(0);
 assert.equal(reopened.getJob(base.id),undefined);
 assert.deepEqual(reopened.listPendingWakeups(),[]);
 assert.equal(fs.readFileSync(file,'utf8'),'ABCDE');
});
test('workflow edits are checked against the latest writer; equal time does not defeat the compare', t=>{
 const a=make(t), b=new PluginStore(a.paths.dataDir), initial={id:'one',name:'Same',updatedAt:'2026-01-01T00:00:00.000Z',rawWorkflow:{},apiPrompt:{}};
 a.upsertWorkflow(initial);a.upsertWorkflow({...initial,id:'two'});
 assert.throws(()=>a.getWorkflow('Same'),/多个匹配/);
 b.load();const fromA=a.getWorkflow('one',true),fromB=b.getWorkflow('one',true),revision=fromA.updatedAt;
 fromA.name='A';assert.equal(a.getWorkflow('one').name,'Same');
 a.upsertWorkflow(fromA,{overwrite:true,expectedUpdatedAt:revision});
 fromB.name='B';assert.throws(()=>b.upsertWorkflow(fromB,{overwrite:true,expectedUpdatedAt:revision}),/更新或删除/);
 b.load();const beforeDelete=b.getWorkflow('one',true);
 a.deleteWorkflow('one');
 assert.throws(()=>b.upsertWorkflow(beforeDelete,{overwrite:true,expectedUpdatedAt:beforeDelete.updatedAt}),/更新或删除/);
 assert.equal(a.getWorkflow('two').id,'two');
});
test('legacy workflows without a parameter index expose saved crop and paste coordinates on read', t=>{
 const store=make(t);
 store.upsertWorkflow({id:'region',name:'Region',updatedAt:'2026-01-01T00:00:00.000Z',rawWorkflow:{},apiPrompt:{
  '2':{class_type:'ImageCrop',inputs:{x:17,y:0}},
  '12':{class_type:'ImageCompositeMasked',inputs:{x:9,y:26}},
 }});
 const file=store.paths.storeFile, before=fs.readFileSync(file,'utf8');
 const reopened=new PluginStore(store.paths.dataDir);
 assert.deepEqual(reopened.getWorkflow('region').params.map(({key,defaultValue})=>[key,defaultValue]),
  [['2.x',17],['2.y',0],['12.x',9],['12.y',26]]);
 assert.equal(fs.readFileSync(file,'utf8'),before);
});
test('malformed store dictionaries are preserved instead of accepting writes that JSON would discard', t=>{
 const a=make(t),file=a.paths.storeFile,s=JSON.parse(fs.readFileSync(file,'utf8'));
 const raw=JSON.stringify({...s,jobs:[]});fs.writeFileSync(file,raw);
 assert.throws(()=>new PluginStore(a.paths.dataDir),/incomplete/);
 assert.equal(fs.readFileSync(file,'utf8'),raw);
});
