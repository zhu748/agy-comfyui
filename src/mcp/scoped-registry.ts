import { decodeWorkflowHandle,intersectWorkflowIds,qualifyWorkflowReply } from '../merged/workflow-identity.js';
// One upstream MCP catalog. Previous data stays in its original directories, and
// is projected in-place only after possession of a valid capability is proven.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertPathAuthorized } from '../config/paths.js';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Broker } from '../scoped/service/broker.js';
import { definitions } from '../scoped/contracts.js';
import { KEY, VERSION, toolNames, type Obj, type ToolName } from '../scoped/service/common.js';
import { callScoped, type ScopedCallContext } from './scoped-calls.js';
import { checkNativeTicket } from '../scoped/service/classic-route.js';
import { callScopes, visibleJob } from './call-scope.js';
import { StudioContexts } from '../merged/context.js';
import { projectJob,projectFlow,projectAssets,parseAsset } from '../merged/projection.js';
import { mergeCatalogPage, type CatalogPage } from './catalog-page.js';
import { assertNativeNodePolicy } from '../merged/node-policy.js';
import { findSubmission,reserveSubmission } from '../merged/submissions.js';
import { waitForStudioChange } from '../merged/ui-events.js';
import { guardedUiAction } from '../merged/guarded-ui.js';
import * as native from '../merged/receipts.js';
import { summarizeJobForModel,compactDetailParams, type ToolRuntimeContext } from './tools.js';

type Shape=z.ZodObject;
type Extra = ScopedCallContext;
type Handler=(a:Obj,e:Extra)=>Promise<CallToolResult>|CallToolResult;
const uuid=/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const legacyJob=(id:unknown)=>typeof id==='string'&&uuid.test(id);
const legacyFlow=(id:unknown)=>typeof id==='string'&&id.startsWith('wf_')&&uuid.test(id.slice(3));
const has=(k:string):k is ToolName=>toolNames.includes(k as ToolName);
const text=(value:Obj,isError=false):CallToolResult=>{
  const json=JSON.stringify(value);
  return {...(isError?{isError:true}:{}),structuredContent:value,content:[{type:'text',text:json.length>20000?'完整结果见 structuredContent；使用具体的任务或工作流 ID 可缩小结果。':json}]};
};
function boundedStudio(snapshot:Obj){
  const cost=(o:unknown)=>Buffer.byteLength(JSON.stringify(JSON.stringify(o)));
  const trimmed:Obj={};
  for(const [name,budget] of [['jobs',290000],['workflows',280000],['assets',150000]] as const){
    const rows:Obj[]=snapshot[name]??[];const visible:Obj[]=[];let used=0,shortened=0;
    for(let row of rows){let bytes=cost(row);
      if(name==='workflows'&&bytes>6500){row={id:row.id,name:String(row.name).slice(0,180),category:String(row.category||'').slice(0,100),tags:(row.tags??[]).slice(0,12),sourceFormat:row.sourceFormat,nodeCount:row.nodeCount,verified:row.verified,guarded:row.guarded,updatedAt:row.updatedAt,params:[],loadArea:[],skillFiles:[],lazyDetails:true};bytes=cost(row);}
      if(name==='jobs'&&bytes>60000){row={...row,preview:undefined,paramsUsed:undefined,outputs:row.outputs?.slice(0,4),error:row.error?{message:String(row.error.message??'').slice(0,400)}:undefined};bytes=cost(row);}
      if(name==='assets'&&bytes>12000){row={...row,paramsSummary:undefined};bytes=cost(row);}
      if(used+bytes>budget){shortened++;continue;}visible.push(row);used+=bytes;
    }
    snapshot[name]=visible;if(shortened)trimmed[name]=shortened;
  }
  if(snapshot.externalExecution){const x=snapshot.externalExecution;snapshot.externalExecution={promptId:'外部设备任务',percent:x.percent,step:x.step,maxSteps:x.maxSteps,updatedAt:x.updatedAt,startedAt:x.startedAt,currentNodeType:'外部任务'};}
  snapshot.truncated=trimmed;
  if(cost(snapshot)>890000){snapshot.logs=[];snapshot.systemStats=null;snapshot.ws={connected:snapshot.ws?.connected,reconnecting:snapshot.ws?.reconnecting,queueRemaining:snapshot.ws?.queueRemaining};}
  if(cost(snapshot)>900000)throw Error('当前设备状态元数据过大；请用分页列表与指定任务 ID 查看。');
  return snapshot;
}
const unpack=(r:CallToolResult):Obj=>r.structuredContent??JSON.parse((r.content.find(b=>b.type==='text') as {text:string}).text);
const keep=(o:Obj)=>Object.fromEntries(Object.entries(o).filter(([,v])=>v!==undefined));
const requiredKey=(k?:string)=>{if(!k)throw Error('请先在同一 Studio 的设置中恢复此旧工作区；不会查找或猜测其他工作区。');return k;};
function graft(a:Shape,b?:Shape):Shape {
  if(!b)return a;
  const props:Record<string,z.ZodType>={};
  for (const n of new Set([...Object.keys(a.shape),...Object.keys(b.shape)])) {
    const undress=(q:any)=>{while(q && ['default','optional','prefault'].includes(q.type))q=q.unwrap();return q;};
    const x=undress(a.shape[n]),y=undress(b.shape[n]);
    // Outer object is the union of both parameter surfaces. Dispatch always validates
    // with the selected strict schema. Preserve raw omission rather than applying defaults early.
    props[n]=(x&&y?z.union([x,y]):x||y).optional();
  }
  return z.strictObject(props);
}

export function combinedRegistry(server:McpServer, broker:Broker,ctx:ToolRuntimeContext) {
  const contexts=new StudioContexts();
  const handlers=new Map<string,{schema:Shape;cb:Handler}>();
  const advertised:Tool[]=[];
  const instance=randomUUID();
  const visibleNativeJob=(id:string)=>{const j=ctx.store.getJob(id);if(!visibleJob(j)) throw Error('当前上下文没有此任务');return j!;};
  const callback=async(k:string,a:Obj,e:Extra)=>{const t=handlers.get(k);if(!t)throw Error('操作不可用：'+k);return t.cb(t.schema.parse(a),e);};
  function publish(k:string,config:Obj,handler:Handler,hidden=false,publicSchema?:Shape){
    const full='comfyui_'+k; const input=config.inputSchema as Shape;
    if(!hidden) {
      const {$schema:_,...schema}=z.toJSONSchema(publicSchema??input,{target:'draft-7',io:'input'}) as Obj;
      advertised.push({name:full,title:config.title,description:config.description,inputSchema:schema as Tool['inputSchema'],
        ...(config._meta?{_meta:config._meta}:{}), ...(config.annotations?{annotations:config.annotations}:{})});
    }
    return server.registerTool(full,config as {inputSchema:Shape},(a,e)=>handler(a,e));
  }
  async function route(k:string,raw:Obj,e:Extra):Promise<CallToolResult>{
    const explicit=Object.hasOwn(raw,'sessionKey');
    const linking=k==='restore_legacy'||(k==='ui_settings_action'&&raw.action==='link_legacy');
    // Bearer recovery is explicit, never by ID enumeration. Do not persist or log an unproven bearer.
    if(linking){
      if(raw.confirm!==true||!KEY.test(raw.sessionKey||''))throw Error('恢复旧资料需要已知的 32 位密钥与 confirm:true。');
      await contexts.resolve(e,raw.sessionKey); // address one existing directory, no implicit create
      await contexts.link(e,raw.sessionKey);
      return text({linkedLegacy:true,submitted:false});
    }
    if(k==='ui_settings_action'&&raw.action==='unlink_legacy'){
      if(raw.confirm!==true)throw Error('请确认解除关联；原数据不会删除。');await contexts.unlink(e);
      return text({linkedLegacy:false,submitted:false});
    }
    if(k==='open_session')return callScoped(broker,'open_session',raw,e);
    if(explicit && (!has(k)||k==='read_completion'))throw Error('该操作不接受旧工作区密钥。');
    if(explicit && has(k)){
      // Previous programmatic clients retain exact input/output semantics.
      if(!KEY.test(raw.sessionKey||''))throw Error('旧工作区密钥无效。');
      return callScoped(broker,k,raw,e);
    }
    const scope=await contexts.resolve(e);
    const actionNeedsOwner=([
      'run_workflow','retry_job','create_receipt','find_submission','forget_asset','get_media','get_preview',
      'output_path','cancel_job','attach_job','batch_control','wait_job','get_job','watch_job','upload_media',
    ].includes(k) || (k==='ui_workflow_action'&&['run','quick_run','upload_media'].includes(raw.action)) ||
      (k==='ui_job_action'&&['retry','cancel','delete_asset','open_dir'].includes(raw.action)) ||
      (k==='ui_job_media') || (k==='get_outputs'&&!!raw.jobId));
    if(scope.ownerAvailable===false && actionNeedsOwner)throw Error('宿主没有提供可恢复的所属会话；未提交或修改任务。请在本对话打开 Studio，或用本机配置程序生成并保管视图恢复码，每次调用在 _meta 中传 agy-comfyui/view-capability。');
    return callScopes.run({...scope,conversationId:contexts.trustedConversationId(e)},async()=>{
      const key=scope.sessionKey;
      const appAction=k.startsWith('ui_');
      const owner={contextId:scope.contextId,conversationId:contexts.trustedConversationId(e)};
      const keyArgs=(a:Obj)=>({...a,sessionKey:requiredKey(key)});
      const privateCall=(name:ToolName,args:Obj)=>callScoped(broker,name,keyArgs(keep(args)),e);
      ctx.store.syncIfModifiedExternally();
      // Typically no source query at all: native slugs rarely match a legacy UUID. Only the
      // explicitly linked key is ever consulted; a distinct view learns nothing about it.
      const collisions=()=>key?intersectWorkflowIds(ctx.store.listWorkflows().map(w=>w.id),async offset=>{
        const x=await broker.call('list_workflows',{sessionKey:key,offset,limit:250},e.signal);
        return {workflows:x.workflows,total:x.total};
      }):Promise.resolve(new Set<string>());
      let overlap=await collisions();
      const rawId=raw.workflowId??raw.id, h=decodeWorkflowHandle(rawId),fid=h?.id??rawId;
      if(raw.workflowId!==undefined && raw.id!==undefined && raw.workflowId!==raw.id)throw Error('工作流标识不一致；未执行。');
      if(!h && typeof fid==='string' && overlap.has(fid))throw Error('该工作流 ID 在两个已授权的来源中都存在。请从当前工作流列表选择带 native: 或 legacy: 的精确 ID；未执行。');
      if(h){
        if(h.origin==='legacy')requiredKey(key);
        if(h.origin==='native' && ctx.store.getWorkflow(fid)?.id!==fid)throw Error('当前原生工作流不存在。');
        raw={...raw,...(raw.workflowId!==undefined?{workflowId:fid}:{}),...(raw.id!==undefined?{id:fid}:{})};
      }
      const isPrivateFlow=h?h.origin==='legacy':legacyFlow(fid) && ctx.store.getWorkflow(fid)?.id!==fid;
      const targetPrivate=isPrivateFlow||legacyJob(raw.jobId)||!!parseAsset(raw.assetId);
      const dispatch=async():Promise<CallToolResult>=>{
      const submissionOp=k==='run_workflow'||k==='retry_job'||k==='ui_workflow_action'&&raw.action==='run'||k==='ui_job_action'&&raw.action==='retry';
      if(submissionOp&&key&&raw.idempotencyKey){
        // Older engines used independent per-workspace key namespaces. Once a studio
        // links one, never turn an ambiguous replay into an extra submission.
        const foreign=targetPrivate?await findSubmission(ctx.store.paths.dataDir,scope.contextId,raw.idempotencyKey):
          (await broker.call('find_submission',{sessionKey:key,idempotencyKey:raw.idempotencyKey},e.signal)).found;
        if(foreign)throw Error('此幂等键在另一份已授权记录中已使用。请用 find_submission 查看原任务；未再提交。');
      }
      if(targetPrivate && (raw.outputNodes || raw.managedBatch || raw.startPaused || raw.seedStrategy || raw.seedKey || raw.front || raw.paramOverrides))throw Error('已恢复的旧流程请导入当前工作流库后再使用增强运行选项。');
      if(targetPrivate && ['update_workflow','delete_workflow'].includes(k))throw Error('已恢复的旧流程为只读资料，请先导入当前工作流库后再修改或删除。');
      if(targetPrivate && appAction){
        const value=await guardedUiAction(k,raw,requiredKey(key),broker,e);
        if(!value)throw Error('此操作不适用于已恢复的旧资料；未修改或提交任何任务。');return value;
      }
      if(raw.jobId && k!=='batch_control' && !legacyJob(raw.jobId))visibleNativeJob(raw.jobId);
      if(raw.assetId&&!parseAsset(raw.assetId)){const a=ctx.store.getAsset(raw.assetId);if(!a)throw Error('资产不存在');const job=ctx.store.getJob(a.jobId);
        if(job)visibleNativeJob(job.id);else if(a.studioScope&&a.studioScope!==scope.contextId)throw Error('当前上下文没有此归档记录');}
      if(k==='read_completion'){
        const r=await native.readNativeCompletion(ctx.store,raw.receipt,raw.includeImage??false);
        if(!r)return callScoped(broker,k,raw,e);
        return withImage(r);
      }
      if(k==='create_receipt'&&!targetPrivate)return text(await native.issueNativeReceipt(ctx.store,raw.jobId,owner));
      if(k==='get_media'&&!targetPrivate)return text(await native.getNativeMedia(ctx.store,raw.jobId,owner,raw as any));
      if(k==='get_preview'&&!targetPrivate)return text(await native.getNativePreview(ctx.store,raw.jobId,owner,raw));
      if(k==='output_path'&&!targetPrivate){
        const p=await native.nativeOutputPath(ctx.store,raw.jobId,owner,raw as any);
        if(raw.openDirectory)await callback('ui_job_action',{action:'open_dir',jobId:raw.jobId,assetId:raw.outputId},e);
        return text(p);
      }
      if(k==='forget_asset'&&!targetPrivate)return text(await native.forgetNativeAsset(ctx.store,raw.jobId,owner,raw as any));
      if(k==='find_submission'){
        const r=await findSubmission(ctx.store.paths.dataDir,scope.contextId,raw.idempotencyKey);
        const old=key?await broker.call('find_submission',{sessionKey:key,idempotencyKey:raw.idempotencyKey},e.signal):undefined;
        if(r&&old?.found)return text({found:true,ambiguous:true,jobIds:[...r.jobIds,old.job.id],message:'两份已授权的历史记录曾使用同一键。请按具体任务 ID 查看，不会自动选择或再次生成。'});
        if(r && ctx.batches){try {return text({found:true, batch:ctx.batches.details(scope.contextId,"batch_"+r.jobIds[0].slice(4)),jobIds:r.jobIds});}catch{/* not a managed batch */}}
        if(r){const jobs=r.jobIds.map(id=>ctx.store.getJob(id)).filter(visibleJob);return text({found:true,jobIds:r.jobIds,job:jobs[0]?summarizeJobForModel(jobs[0]):undefined,pendingConfirmation:jobs.length!==r.jobIds.length});}
        return old?.found?text({found:true,jobIds:[old.job.id],job:projectJob(old.job)}):text({found:false,jobIds:[]});
      }
      if((k==='retry_job'||(k==='ui_job_action'&&raw.action==='retry'))&&!targetPrivate){
        const source=visibleNativeJob(raw.jobId), key=raw.idempotencyKey;
        if(!['failed','completed','canceled'].includes(source.status)||!source.promptGraph)throw Error('此任务尚未确认终态或没有可重跑的图；不会重提。');
        const request={operation:'retry',sourceJobId:source.id},root=ctx.store.paths.dataDir;
        if(!key || !await findSubmission(root,scope.contextId,key)){
          const endpoint=ctx.client.getBaseUrl();
          if(source.comfyUrl&&source.comfyUrl!==endpoint)throw Error('请先返回原设备端点；未提交。');
          const info=await ctx.client.getObjectInfo();
          await assertNativeNodePolicy(source.promptGraph,info,endpoint,{mediaInputs:ctx.client.recentInputMedia(scope.contextId)});
          if(ctx.client.getBaseUrl()!==endpoint)throw Error('设备连接已切换；未提交。');
        }
        const reservation=key?await reserveSubmission(root,scope.contextId,key,request,1):undefined;
        if(reservation&&!reservation.fresh){ctx.store.syncIfModifiedExternally();const j=ctx.store.getJob(reservation.jobIds[0]);
          return text({ok:true,replayed:true,jobIds:reservation.jobIds,pendingConfirmation:!j,job:visibleJob(j)?summarizeJobForModel(j!):undefined});}
        const job=await ctx.jobManager.retryJob(source.id,contexts.trustedConversationId(e),{studioScope:scope.contextId,reservedJobId:reservation?.jobIds[0]});
        return text({ok:job.submissionStatus!=='rejected',job:summarizeJobForModel(job),jobIds:[job.id]},job.submissionStatus==='rejected');
      }
      if(k==='get_outputs'&&legacyJob(raw.jobId))await broker.call('get_outputs',{sessionKey:requiredKey(key),jobId:raw.jobId},e.signal);
      if(['list_jobs','list_workflows','get_outputs','ui_state','snapshot'].includes(k))
        return merged(k,raw,e,key,scope.contextId);
      if(k==='ui_workflow_action'&&raw.action==='run'){
        const r=await callback('run_workflow',keep({workflowId:raw.workflowId,params:raw.params,paramOverrides:raw.paramOverrides,batchCount:raw.batchCount,front:raw.front,outputNodes:raw.outputNodes,managedBatch:raw.managedBatch,startPaused:raw.startPaused,seedStrategy:raw.seedStrategy,seedKey:raw.seedKey,idempotencyKey:raw.idempotencyKey,mode:'async'}),e);
        const d=unpack(r);
        if(r.isError && d.job?.submissionStatus!=='rejected')return r;
        return text({...d,ok:!r.isError,jobs:d.jobs??(d.job?[d.job]:[])});
      }
      // Ready-only projections of old records keep their original ID and trust policy.
      if(targetPrivate && has(k)){
        let args:Obj={...raw};
        if(k==='get_workflow')args={id:raw.id??raw.workflowId,includeGraph:raw.includeGraph??raw.includePromptGraph};
        if(k==='run_workflow'){
          if((raw.batchCount??1)!==1||raw.loadArea||raw.workflowJson)throw Error('旧工作流不接受批量/原始图/共享上传路径；未提交。');
          args={workflowId:raw.workflowId,mode:raw.mode,overrides:raw.params??raw.overrides,idempotencyKey:raw.idempotencyKey,label:raw.workflowName??raw.label,timeoutMs:raw.timeoutMs??(raw.waitTimeoutSec?Math.min(raw.waitTimeoutSec*1000,110000):undefined)};
        }
        if(k==='validate_workflow')args={workflowId:raw.workflowId,overrides:raw.params??raw.overrides};
        if(k==='workflow_skill'){
          if(raw.action&&raw.action!=='read')throw Error('旧工作流资料不可变；不会修改。');
          args={id:raw.id??raw.workflowId,reference:raw.reference??(raw.relPath==='SKILL.md'?undefined:raw.relPath?.replace(/^references\//,''))};
        }
        if(k==='get_job'||k==='cancel_job')args={jobId:raw.jobId};
        if(k==='watch_job')args={jobId:raw.jobId,after:raw.afterRevision??raw.after,timeoutMs:raw.timeoutMs??raw.waitMs,serverInstanceId:raw.serverInstanceId};
        if(k==='wait_job')args={jobId:raw.jobId,timeoutMs:raw.timeoutMs??(raw.timeoutSec?Math.min(110000,raw.timeoutSec*1000):undefined)};
        if(k==='get_outputs')args={jobId:raw.jobId,includeImage:raw.includeImage??raw.includeImageBlocks??true};
        const r=await privateCall(k,args);if(r.isError)return r;
        const d=unpack(r);delete d.sessionKey;
        if(d.job){
          d.job=projectJob(d.job);
          if(k==='get_job'){
            d.job.paramsUsed=compactDetailParams(d.job.paramsUsed);
            if(d.notificationDelivery && d.notificationDelivery!=='none')d.job.notificationDelivery={status:
              d.notificationDelivery==='accepted-by-agentapi'?'accepted':d.notificationDelivery==='claimed'?'attempted':d.notificationDelivery==='failed-or-uncertain'?'unknown':'not_sent',
              reason:d.notificationReason??d.notificationDelivery,at:d.notificationClaimedAt?new Date(d.notificationClaimedAt).toISOString():undefined};
          }
        }
        if(k==='get_workflow')return text(projectFlow(d.workflow));
        if(k==='get_outputs'){const j=(await broker.call('get_job',{sessionKey:key,jobId:raw.jobId},e.signal)).job;d.assets=projectAssets(j);}
        const reply=text(d);reply.content.push(...r.content.filter(x=>x.type!=='text'));return reply;
      }
      if(k==='get_settings'){
        let sidecar:{state:string;lastHeartbeat?:string}={state:'no-heartbeat'};
        try{const path=ctx.store.paths.sidecarStateFile,st=await fs.promises.lstat(path);
          if(st.isFile()&&st.size<32768){const state=JSON.parse(await fs.promises.readFile(path,'utf8')),ts=Date.parse(state.updatedAt),age=Date.now()-ts;
            if(Number.isFinite(ts))sidecar={state:state.running===false?'stopped':age>=0&&age<30000?'recent-heartbeat':'stale-heartbeat',lastHeartbeat:new Date(ts).toISOString()};}
        }catch{/* Stopped/never-enabled is a diagnostic, not evidence of failure. */}
        return text({version:VERSION,isTestBuild:VERSION.includes('-'),updateChannel:'main',settings:ctx.store.getSettings(),connection:ctx.ws.getStatus(),sidecar,linkedLegacy:!!key});
      }
      if(k==='debug_log'){
        const rows=ctx.store.listJobs().filter(visibleJob).slice(0,80).map(j=>({jobId:j.id,status:j.status,at:j.completedAt??j.startedAt??j.createdAt}));
        if(key){const d=await broker.call('debug_log',{sessionKey:key},e.signal);
          const items=d.entries??[];for(const v of items)rows.push({jobId:v.jobId??v.id,status:v.status??v.event,at:typeof v.at==='number'?new Date(v.at).toISOString():v.at});}
        return text({events:rows.sort((a,b)=>String(b.at).localeCompare(String(a.at))).slice(0,80)});
      }
      if(k==='update_settings'){
        if(raw.notificationMode&&raw.notificationMode!=='off')throw Error('请在 Studio 设置及本机操作人授权入口启用通知。');
        const patch=keep({comfyUrl:raw.baseUrl,defaultTimeoutSec:raw.waitTimeoutMs?Math.ceil(raw.waitTimeoutMs/1000):undefined,notifyMode:raw.notificationMode==='off'?'none':undefined});
        if(Object.keys(raw).some(x=>!['baseUrl','waitTimeoutMs','notificationMode'].includes(x))) throw Error('共享设置不能扩大本机授权目录；请使用 Studio 设置。');
        return callback('ui_settings_action',{action:'save',settings:patch},e);
      }
      if(k==='bind_chat')return text(await checkNativeTicket(raw.ticket));
      if(k==='import_workflow'&&raw.graph){const{graph,...rest}=raw;return callback(k,{...rest,workflowJson:graph},e);}
      if(k==='get_workflow'&&raw.id)return callback(k,{workflowId:raw.id,includePromptGraph:raw.includeGraph},e);
      if(handlers.has(k))return callback(k,raw,e);
      if(has(k))return privateCall(k,raw);
      throw Error('未知工作室操作。');
      };
      const result=await dispatch();
      if(key && (k==='import_workflow' || k==='control' && raw.action==='sync_userdata_workflows' || k==='ui_workflow_action' && ['import_json','import_zip','import_comfy_userdata','sync_all_comfy_userdata'].includes(raw.action)))overlap=await collisions();
      return qualifyWorkflowReply(result,overlap);

    });
  }
  function withImage(d:Obj){const {_image,...out}=d;const r=text(out);if(_image)r.content.push({type:'image',..._image} as any);return r;}
  async function merged(k:string,a:Obj,e:Extra,key:string|undefined,scopeId:string):Promise<CallToolResult>{
    const {afterRevision,watchMs,...rest}=a;
    const app=k==='ui_state'||k==='snapshot', nativeName=app?'ui_state':k;
    const isJobs=k==='list_jobs',isFlows=k==='list_workflows',isOutputs=k==='get_outputs';
    const nativeArgs=app?keep({jobLimit:1,assetLimit:1,includePreviews:false}):
      isFlows?keep({category:a.category,search:a.search??a.query,tag:a.tag,includeComfyUserData:a.includeComfyUserData}):
      isJobs?keep({status:a.status,currentConversationOnly:a.currentConversationOnly,limit:a.limit}):isOutputs?keep({jobId:a.jobId,kind:a.kind,search:a.search,limit:a.limit,includeImageBlocks:a.includeImage??a.includeImageBlocks}):rest;
    const guardSnapshot=()=>key?broker.call('snapshot',{sessionKey:key},e.signal):Promise.resolve(undefined);
    const batchesDir=path.join(ctx.store.paths.dataDir,'managed-batches');
    let old=app?await guardSnapshot():undefined;
    function nativeStamp(){
      let batchStamp='';
      try{
        if(fs.existsSync(batchesDir)){
          batchStamp=fs.readdirSync(batchesDir).map(f=>{
            const st=fs.statSync(path.join(batchesDir,f),{bigint:true});
            return `${f}:${st.mtimeNs}:${st.size}`;
          }).join(',');
        }
      }catch{}
      try{const s=fs.statSync(ctx.store.paths.storeFile,{bigint:true});return [s.ino,s.mtimeNs,s.size,batchStamp].join(':');}catch{return batchStamp;}
    }
    const hash=(prev:Obj|undefined)=>createHash('sha256').update([instance,scopeId,!!key,nativeStamp(),JSON.stringify(ctx.ws.getStatus()),prev?.serverInstanceId,prev?.revision].join('|')).digest('hex');
    if (app&&afterRevision&&watchMs&&afterRevision===hash(old)){
      const before=old;
      await waitForStudioChange({previousRevision:afterRevision,watchMs,signal:e.signal,
        readRevision:async()=>hash(old),onNativeChange:wake=>{
          const watcher=fs.watch(ctx.store.paths.dataDir,{persistent:false},(_event,file)=>{if(!file||String(file)==='store.json'||String(file)==='managed-batches')wake();});
          let batchWatcher: fs.FSWatcher | undefined;
          try{if(fs.existsSync(batchesDir))batchWatcher=fs.watch(batchesDir,{persistent:false},()=>wake());}catch{}
          const events=['open','close','status'];events.forEach(n=>ctx.ws.on(n,wake));ctx.jobManager.on('job_updated',wake);ctx.batches?.on('changed',wake);
          return ()=>{watcher.close();batchWatcher?.close();ctx.batches?.off('changed',wake);ctx.jobManager.off('job_updated',wake);events.forEach(n=>ctx.ws.off(n,wake));};
        }, watchGuarded:key?async(signal)=>{old=await broker.call('watch_job',{sessionKey:key,after:before?.revision,serverInstanceId:before?.serverInstanceId,timeoutMs:watchMs},signal);}:undefined});
      old=await guardSnapshot();
    }
    const rev=hash(old);
    const base=(app||isFlows)?await callback(nativeName,nativeArgs,e):text({});
    if(base.isError)return base;const s=unpack(base);
    const read=(collection:'assets'|'jobs',filters:Obj)=>key?(async(offset:number,limit:number)=>
      await broker.call('internal_catalog_page',keep({sessionKey:key,collection,offset,limit,...filters}),e.signal) as CatalogPage):undefined;
    if(app||isJobs){
      const status=app?a.jobStatus:a.status,offset=app?a.jobOffset??0:a.offset??0,limit=app?a.jobLimit??30:a.limit??20;
      const cid=a.currentConversationOnly?contexts.trustedConversationId(e):undefined;
      const allowed=!a.currentConversationOnly||!!cid;
      const jobs=allowed ? ctx.store.listJobs({status,conversationId:cid}).filter(visibleJob).map(j=>{
        // Do not clone every output record to pick a page. Public detail remains on-demand.
        const v=summarizeJobForModel({...j,outputs:j.outputs.slice(0,10)});return v;
      }):[];
      const page=await mergeCatalogPage(jobs,allowed?read('jobs',{status}):undefined,offset,limit);
      s.jobs=page.rows;s.jobTotal=page.total;s.jobOffset=offset;
      // Only the selected, authorized page may contribute small live thumbnails.
      // Full-size/older frames remain available via the canonical get_preview tool.
      if(app && a.includePreviews!==false){let budget=180*1024;
        for(const row of s.jobs as Obj[]){
          if(row.guarded||!row.hasPreview||!['running','queued'].includes(row.status))continue;
          const job=ctx.store.getJob(row.id),p=job?.preview;
          if(!job||!visibleJob(job)||!p?.dataUrl||p.dataUrl.length>Math.min(48000,budget)||
            !/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(p.dataUrl))continue;
          row.preview={dataUrl:p.dataUrl,mimeType:p.mimeType,updatedAt:p.updatedAt,nodeId:p.nodeId,promptId:p.promptId};budget-=p.dataUrl.length;
        }
      }
      if(isJobs){s.total=page.total;s.offset=offset;}
    }
    if((app||isFlows)&&key){
      const offset=a.offset??0, max=500;
      const oldflows:Obj[]=[];
      for(let page=0;page<max;page+=250){
        const f=await broker.call('list_workflows',keep({sessionKey:key,query:a.query??a.search,tag:a.tag,category:a.category,offset:page,limit:250}),e.signal);
        oldflows.push(...f.workflows);if(oldflows.length>=f.total)break;
      }
      const publicFlows=oldflows.map(projectFlow);
      s.workflows=[...(s.workflows??[]),...publicFlows];
      if(isFlows){s.total=s.workflows.length;s.offset=offset;s.workflows=s.workflows.slice(offset,a.limit===undefined?undefined:offset+a.limit);}
    }
    if(isFlows&&!key){s.total=s.workflows.length;s.offset=a.offset??0;s.workflows=s.workflows.slice(s.offset,a.limit===undefined?undefined:s.offset+a.limit);}
    if(app||isOutputs){
      const kind=app?a.assetKind:a.kind,search=app?a.assetSearch:a.search,offset=app?a.assetOffset??0:a.offset??0,limit=app?a.assetLimit??60:a.limit??12;
      const candidates=ctx.store.listAssets({kind,search}).filter(a=>{const j=ctx.store.getJob(a.jobId);return j?visibleJob(j):!a.studioScope||a.studioScope===scopeId;})
        .filter(row=>!a.jobId||a.jobId===row.jobId);
      const p=await mergeCatalogPage(candidates,read('assets',{kind,search,jobId:a.jobId}),offset,limit);
      s.assets=p.rows;s.assetTotal=p.total;s.assetOffset=offset;
      if(isOutputs){
        s.total=p.total;s.offset=offset;
        let metadataBytes=0;
        const light:Obj[]=[];
        for(const row of p.rows){
          const {studioScope:_owner,paramsSummary,...fields}=row;
          const slim={...fields,filename:String(row.filename??'').slice(0,1024),workflowName:String(row.workflowName??'').slice(0,256),
            paramsSummary:Object.fromEntries(Object.entries(compactDetailParams(paramsSummary)).slice(0,12).map(([k,v])=>[k,typeof v==='string'?v.slice(0,256):v]))};
          const size=Buffer.byteLength(JSON.stringify(slim),'utf8');
          if(light.length&&metadataBytes+size>180*1024)break;
          light.push(slim);metadataBytes+=size;
        }
        s.assets=light;s.returned=light.length;s.nextOffset=offset+light.length<p.total?offset+light.length:undefined;
        s.outputs=light.map(o=>({id:o.outputId??o.id,kind:o.kind,filename:o.filename,mime:o.mimeType,sizeBytes:o.sizeBytes}));
        const result=text(s);
        let remaining=525*1024;
        if(a.includeImage??a.includeImageBlocks??true)for(const o of light){
          if(o.kind!=='image'||result.content.length>=3)continue;
          try{
            let media:Obj;
            if(o.guarded){media=await broker.call('get_media',{sessionKey:key,jobId:o.jobId,outputId:o.outputId,limit:Math.min(remaining,320*1024)},e.signal);}
            else{
              // Archive-only original GitHub rows remain readable through the authorized
              // shared catalog. Never read a path outside this plugin's output archive.
              if(!o.localPath)continue;
              const target=assertPathAuthorized(o.localPath,[ctx.store.paths.outputsDir]);const st=fs.statSync(target);
              if(!st.isFile()||st.size>remaining||st.size>320*1024)continue;
              const bytes=await fs.promises.readFile(target);media={data:bytes.toString('base64'),total:bytes.length,mime:o.mimeType};
            }
            if(media.nextOffset===undefined&&media.total>0&&media.total<=remaining&&String(media.mime).startsWith('image/')){
              result.content.push({type:'image',mimeType:media.mime,data:media.data});remaining-=media.total;
            }
          }catch{/* Unavailable inline rendering does not hide record metadata. */}
        }
        return result;
      }
    }
    if(app){
      s.revision=rev;s.linkedLegacy=!!key;s.viewRecoveryAvailable=scopeId.startsWith('v:');
      // Shared operational diagnostics should not echo paths or other conversations'
      // event text into every panel. Per-context job events retain useful status and IDs.
      s.logs=(s.jobs??[]).slice(0,80).map((j:Obj)=>({ts:j.completedAt??j.startedAt??j.createdAt,level:j.status==='failed'?'warn':'info',scope:'job',message:j.id+' · '+j.status}));
    }
    // app-only classic tools historically return text JSON and need the host's 1 MiB
    // payload budget: never send the full snapshot twice via structuredContent.
    if(app){
      const view=boundedStudio(s);
      return k==='snapshot'?text(view):{content:[{type:'text',text:JSON.stringify(view)}]};
    }
    const out=text(s);out.content.push(...base.content.filter(x=>x.type!=='text'));return out;
  }
  const view={
    registerResource:server.registerResource.bind(server),
    registerTool:(full:string,config:Obj,handler:Handler)=>{
      const k=full.slice(8);const schema=config.inputSchema as Shape;
      handlers.set(k,{schema,cb:handler});
      const mergedSchema=has(k)?graft(schema,definitions[k][0] as Shape):schema;
      // The public schema is the native contract; explicit old wire arguments remain a
      // private compatibility adapter, not a second public calling convention.
      const publicSchema = k==='list_workflows'?schema.extend({offset:z.number().int().min(0).optional(),limit:z.number().int().min(1).max(250).optional()}):
        k==='get_outputs'?schema.extend({includeImage:z.boolean().optional()}):schema;
      return publish(k,{...config,inputSchema:mergedSchema},(a,e)=>route(k,a,e),false,publicSchema);
    },
  } as Pick<McpServer,'registerTool'|'registerResource'>;
  function finalize(){
    for(const k of toolNames){
      if(handlers.has(k)||k==='studio'||k==='side_panel')continue;
      const [schema,description,readOnlyHint]=definitions[k];
      const shape=schema as Shape;
      const opt=shape.shape.sessionKey?shape.partial({sessionKey:true}):shape;
      const desc=k==='bind_chat'?'确认本机配置程序签发的票据；绑定工作由宿主 PostToolUse 处理。':k==='snapshot'?'读取当前 Studio 可见的统一队列、工作流和资产快照。':description;
      let pub = shape.shape.sessionKey?shape.omit({sessionKey:true}):shape;
      if(k==='update_settings')pub=z.strictObject({baseUrl:z.string().max(180).optional(),waitTimeoutMs:z.number().int().min(1000).max(110000).optional(),notificationMode:z.literal('off').optional()});
      const purpose = k==='update_settings'?'更新可修改的地址/等待时长，或关闭通知。目录和通知路由由本机操作人单独授权。':
        k==='find_submission'?'按当前 Studio 的原幂等键查找原始提交。找不到也不要自动重新生成。':
        k==='debug_log'?'读取当前上下文最近的任务时间、状态和 ID；没有提示词、路径或其他上下文。':desc.replace(/本工作室/g,'当前上下文');
      publish(k,{description:purpose,inputSchema:opt,annotations:{readOnlyHint,openWorldHint:false}},(a,e)=>route(k,a,e),k==='open_session',pub);
    }
    publish('restore_legacy',{description:'仅凭用户提供的已有旧版工作区密钥将该资料关联到此 Studio 上下文。不复制、不运行、不枚举。普通使用不需要此操作。',
      inputSchema:z.strictObject({sessionKey:z.string().regex(KEY),confirm:z.literal(true)})},(a,e)=>route('restore_legacy',a,e));
    // A known direct compatibility call may resume older programmatic clients, but
    // is not an advertised UI/workspace alternative. No SDK private registry access.
    server.server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:advertised}));
  }
  return {view,finalize};
}
