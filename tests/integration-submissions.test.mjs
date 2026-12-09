import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,rm,readdir,readFile} from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
import {reserveSubmission,findSubmission} from '../src/merged/submissions.ts';
import {projectJob,projectFlow,parseAsset} from '../src/merged/projection.ts';
test('canonical Studio uses one exclusive reservation per user key across competing writers, reload and reordered parameters',async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'agy-submit-'));t.after(()=>rm(home,{recursive:true,force:true}));
 assert.equal(await findSubmission(home,'alpha','once'),null);
 const req={workflowId:'w1',params:{seed:8,steps:20,prompt:'a secret localized prompt'},};
 const rows=await Promise.all(Array.from({length:16},()=>reserveSubmission(home,'alpha','once',req,3)));
 assert.equal(rows.filter(r=>r.fresh).length,1);assert.ok(rows.every(r=>r.jobIds.join()===rows[0].jobIds.join()));assert.equal(new Set(rows[0].jobIds).size,3);
 assert.deepEqual(await findSubmission(home,'alpha','once'),{jobIds:rows[0].jobIds});assert.equal(await findSubmission(home,'other','once'),null);
 assert.equal((await reserveSubmission(home,'alpha','once',{params:{prompt:req.params.prompt,steps:20,seed:8},workflowId:'w1'},3)).fresh,false);
 await assert.rejects(reserveSubmission(home,'alpha','once',{workflowId:'w2'},3),/different/);
 const d=path.join(home,'submission-reservations-v1');const [file]=await readdir(d);assert.ok(!(await readFile(path.join(d,file),'utf8')).includes(req.params.prompt));
});
test('historical rows become ordinary Studio jobs and media IDs without leaking scope or fabricating whole-workflow progress',()=>{
 const id='c28fbf5d-9c07-4cde-8d7a-e28d802aae81',outputId='cf2d5ed19da5073c7371d0fe';
 const job=projectJob({id,label:'old',scope:'never show this',status:'running',step:18,totalSteps:28,nodeType:'KSampler',outputs:[{id:outputId,filename:'photo.png',kind:'image',mime:'image/png'}]});
 assert.equal(job.progress.percent,null);assert.equal(job.progress.isDeterminate,false);assert.match(job.progress.label,/18\/28/);assert.equal(job.scope,undefined);assert.deepEqual(parseAsset(job.outputs[0].id),{jobId:id,outputId});assert.equal(parseAsset('m_../../x'),undefined);
 const w=projectFlow({id:'wf_1',name:'old',parameters:[{key:'a.seed',kind:'seed',type:'number',integer:true,value:9}]});assert.equal(w.params[0].key,'a.seed');assert.equal(w.verified,false);
});


test('guarded progress reserves 100% for success and status labels outrank stale node counters',()=>{
 const source={id:'older-job',nodeId:'sample-A',nodeType:'KSampler',step:4,totalSteps:4,outputs:[]};
 const running=projectJob({...source,status:'running'}).progress;
 assert.deepEqual([running.percent,running.isDeterminate,running.step,running.maxSteps,running.label],[null,false,4,4,'KSampler · 4/4']);
 const next=projectJob({...source,status:'running',nodeId:'sample-B',step:0.5,totalSteps:2}).progress;
 assert.equal(next.label,'KSampler · 0.5/2');assert.equal(next.percent,null);
 for(const [status,label] of [['queued','排队中'],['unknown','结果待确认'],['failed','失败'],['cancelled','已取消'],['succeeded','已完成']]){
   const result=projectJob({...source,status}).progress;
   assert.equal(result.label,label);assert.equal(result.percent,status==='succeeded'?100:null);
   assert.equal(result.step,undefined);assert.equal(result.currentNodeId,undefined);
 }
});
