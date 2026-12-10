import {validReferenceName} from '../workflows/reference-name.js';
// Adapter, not another Studio. These routes mutate only the record proven by
// the caller's bound capability; never import/copy/re-submit on a routing error.
import { zipSync, strToU8 } from 'fflate';
import { randomUUID } from 'node:crypto';
import { guessMimeType } from '../config/paths.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Broker } from '../scoped/service/broker.js';
import type { ToolName } from '../scoped/service/common.js';
import { definitions } from '../scoped/contracts.js';
import type { ScopedCallContext } from '../mcp/scoped-calls.js';
import { projectJob, parseAsset } from './projection.js';
import { wholeLegacyMedia } from './legacy-media.js';
type Obj=Record<string,any>;
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const result=(payload: Obj):CallToolResult=>({content:[{type:'text',text:JSON.stringify(payload,(k,v)=>k==='dataUrl'||k==='base64'?'[see structuredContent]':v)}],structuredContent:payload});
const imageOrMedia=/^(?:image\/(?:png|jpeg|webp|gif|avif)|video\/(?:mp4|webm|quicktime|ogg)|audio\/(?:mpeg|mp4|aac|wav|x-wav|flac|ogg|webm))$/i;
export function legacyBatchKeys(key:string,count:number):string[]{
  if(!Number.isInteger(count)||count<1||count>8)throw Error('批次数应为 1–8。');
  if(count>1&&key.length>126)throw Error('旧工作流的批量幂等键最多 126 个字符；未提交。');
  return Array.from({length:count},(_,i)=>i?key+':'+i:key);
}
export async function guardedUiAction(k:string,a:Obj,sessionKey:string,broker:Broker,extra:ScopedCallContext):Promise<CallToolResult|undefined>{
  const call=async(name:ToolName,args:Obj)=>broker.call(name,definitions[name][0].parse({...args,sessionKey}) as Obj,extra.signal);
  const asset=parseAsset(a.assetId), jobId=asset?.jobId??a.jobId, wid=a.workflowId;
  if(asset && a.jobId && a.jobId!==asset.jobId)throw Error('Asset and job identity do not match.');
  const q=k.replace(/^comfyui_/,'');
  if(q==='ui_job_media' && (asset || typeof jobId==='string' && uuid.test(jobId))){
    if(a.mode!=='preview'){
      if(!asset)throw Error('需要精确的输出标识。');
      // Legacy archive ranges expose no representation validator. Fetch a
      // complete small asset in one reply or leave it as a catalog reference;
      // equal lengths and MIME types cannot prove two slices share bytes.
      const limit=384*1024;
      const p=wholeLegacyMedia(await call('get_media',{jobId,outputId:asset.outputId,offset:0,limit}),limit);
      extra.signal.throwIfAborted();
      if(p.kind==='invalid'||!imageOrMedia.test(p.kind==='complete'?p.media.mime:p.mime))
        throw Error('无效的媒体片段。');
      if(p.kind==='too_large')return result({tooLargeForInline:true,sizeBytes:p.total,mimeType:p.mime});
      return result({mimeType:p.media.mime,sizeBytes:p.media.total,dataUrl:'data:'+p.media.mime+';base64,'+p.media.data});
    }
    const cap=650*1024;let pos=0, total=0, mime='',frame:string|undefined;const bufs:Buffer[]=[];
    while(pos===0 || pos<total){
      const p=await call('get_preview',{jobId,frameId:frame,offset:pos,limit:192*1024});
      if(typeof p.data!=='string' || !p.data.length || !Number.isSafeInteger(p.total)||p.total<=0 || p.offset!==pos)throw Error('无效的媒体片段。');
      if(p.total>cap)return result({tooLargeForInline:true,sizeBytes:p.total,mimeType:p.mime});
      if(pos===0){total=p.total;mime=p.mime;frame=p.frameId;}
      if(total!==p.total || mime!==p.mime || !frame || frame!==p.frameId ||
        typeof mime!=='string'||!imageOrMedia.test(mime)||!mime.startsWith('image/'))throw Error('媒体在读取期间改变。');
      const b=Buffer.from(p.data,'base64');if(!b.length || b.length>192*1024 || pos+b.length>total)throw Error('媒体片段长度无效。');
      bufs.push(b);pos+=b.length;
    }
    return result({mimeType:mime,sizeBytes:total,dataUrl:'data:'+mime+';base64,'+Buffer.concat(bufs).toString('base64')});
  }
  if(q==='ui_job_action' && (asset||typeof jobId==='string' && uuid.test(jobId))){
    if(a.action==='cancel') return result({ok:true,job:projectJob((await call('cancel_job',{jobId})).job)});
    if(a.action==='retry'){
      const original=(await call('get_job',{jobId})).job;
      // The compatibility engine only supports exact-parent retry for failed
      // or canceled jobs. Never translate a completed job retry into an
      // ordinary run lacking the retry-parent identity.
      if(original.status==='succeeded')return {...result({ok:false,code:'LEGACY_COMPLETED_RETRY_UNSUPPORTED',
        jobId,submitted:false,pendingConfirmation:false,
        error:'旧工作区不能精确重跑已成功的任务；未提交。请重新选择并核对工作流和目标设备，再明确发起新的运行。'}),isError:true};
      const j=await call('retry_job',{jobId,idempotencyKey:a.idempotencyKey||randomUUID()});
      return result({ok:true,job:projectJob(j.job)});
    }
    if(!asset)throw Error('此操作需要精确的输出标识。');
    const ref={jobId,outputId:asset.outputId};
    if(a.action==='open_dir')return result(await call('output_path',{...ref,openDirectory:true}));
    if(a.action==='delete_asset')return result(await call('forget_asset',{...ref,confirm:a.confirm}));
    throw Error('不支持的记录操作。');
  }
  if(q==='ui_workflow_action' && typeof wid==='string' && /^wf_/i.test(wid) && uuid.test(wid.slice(3))){
    if(a.action==='upload_media'){
      const value=await call('upload_media',{filename:a.filename,mime:guessMimeType(a.filename),data:a.mediaBase64});
      return result({ok:true,comfyRef:value.relativePath??[value.subfolder,value.name].filter(Boolean).join('/')});
    }
    if(a.action==='validate'){
      const v=await call('validate_workflow',{workflowId:wid,overrides:a.params||{}});
      const vmsg=(s:unknown)=>typeof s==='string'?s:s&&typeof s==='object'&&'message'in s?String(s.message):JSON.stringify(s);
      return result({ok:true,validation:{...v,issues:[...(v.errors||[]).map((s:unknown)=>({severity:'error',message:vmsg(s)})),...(v.warnings||[]).map((s:unknown)=>({severity:'warning',message:vmsg(s)}))]}});
    }
    if(a.action==='run'){
      const keys=legacyBatchKeys(a.idempotencyKey||randomUUID(),a.batchCount??1),count=keys.length;
      const jobs:Obj[]=[];
      const entries:{index:number;idempotencyKey:string;jobId?:string;lastRecordedStatus?:string}[]=[];
      const stopped=(index:number,reason:string,detail?:string)=>({
        ...result({ok:false,code:'LEGACY_BATCH_STOPPED',
          error:'旧工作流批次未继续派发；请核对已有任务 ID 或本轮条目使用的原幂等键，不要重新运行整个批次。',
          reason,detail,job:jobs[0],jobs,jobIds:jobs.map(job=>job.id),entries,batchCount:count,
          stoppedIndex:index,notAttemptedInThisCall:count-index-1}),
        isError:true,
      });
      for(let i=0;i<count;i++){
        extra.signal.throwIfAborted();
        const idempotencyKey=keys[i];
        try {
          const r=await call('run_workflow',{workflowId:wid,overrides:a.params||{},mode:'async',idempotencyKey});
          extra.signal.throwIfAborted();
          if(typeof r.job?.id!=='string' || !uuid.test(r.job.id))
            throw Error('旧工作室没有返回可核对的任务 ID。');
          const job=projectJob(r.job);
          jobs.push(job);
          entries.push({index:i,idempotencyKey,jobId:job.id,lastRecordedStatus:job.status});
          // Old engines can return a durable job with an uncertain acknowledgment
          // (or a known failure) as a successful RPC. Neither permits the next POST.
          if(count>1 && (r.job.status==='submitting' || !['queued','running','completed'].includes(job.status)))
            return stopped(i,job.status==='unresolved'||r.job.status==='submitting'?'job_unconfirmed':'job_stopped');
        } catch(error) {
          extra.signal.throwIfAborted();
          if(count===1)throw error;
          entries.push({index:i,idempotencyKey});
          return stopped(i,'reply_unavailable',String(error instanceof Error?error.message:error).slice(0,420));
        }
      }
      return result({ok:true,job:jobs[0],jobs,batchCount:count});
    }
    if(a.action==='read_skill'){
      const reference=(a.relPath||'SKILL.md').replace(/^references\//,'');
      const x=await call('workflow_skill',{id:wid,...(reference==='SKILL.md'?{}:{reference})});return result({content:x.text??x.skill??''});
    }
    if(a.action==='export_zip'){
      const w=(await call('get_workflow',{id:wid,includeGraph:true})).workflow;
      const meta={schemaVersion:1,name:w.name,category:w.category,tags:w.tags,description:w.description,sourceFormat:'api'};
      const graph=strToU8(JSON.stringify(w.graph));const entries:Record<string,Uint8Array>={
        'workflow.json':graph,'api_prompt.json':graph,'meta.json':strToU8(JSON.stringify(meta)),
        'skill/SKILL.md':strToU8((await call('workflow_skill',{id:wid})).skill||'')};
      // Legacy imports allow 16 authored notes plus metadata-generated notes.md and parameters.md.
      // Do not silently throw away valid localized/spaced names or return a partial preset.
      const refs=w.referenceNames??[];
      if(!Array.isArray(refs)||refs.length>18)throw Error('旧工作流参考清单无效，未导出不完整的预设。');
      for(const ref of refs){
        if(typeof ref!=='string'||!validReferenceName(ref))throw Error('旧工作流参考名称无效，未导出不完整的预设。');
        entries['skill/references/'+ref]=strToU8((await call('workflow_skill',{id:wid,reference:ref})).text||'');
      }
      const blob=zipSync(entries);if(blob.length>650*1024)throw Error('工作流预设超过工具返回大小上限。');
      return result({ok:true,filename:wid+'-preset.zip',base64:Buffer.from(blob).toString('base64')});
    }
    // Older source templates are immutable. Never silently fork into a second catalog.
    throw Error('旧版原始模板为只读；可编辑参数后运行，但不会覆盖原始模板或专属文件。');
  }
  return undefined;
}
