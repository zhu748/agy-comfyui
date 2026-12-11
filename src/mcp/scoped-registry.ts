import { decodeWorkflowHandle,historicId,intersectWorkflowIds,qualifyWorkflowReply,replyWorkflowReferences } from '../merged/workflow-identity.js';
// One upstream MCP catalog. Previous data stays in its original directories, and
// is projected in-place only after possession of a valid capability is proven.
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Broker } from '../scoped/service/broker.js';
import { definitions } from '../scoped/contracts.js';
import { KEY, VERSION, toolNames, type Obj, type ToolName } from '../scoped/service/common.js';
import { callScoped, type ScopedCallContext } from './scoped-calls.js';
import { checkNativeTicket } from '../scoped/service/classic-route.js';
import { callScopes, visibleJob, visibleAsset } from './call-scope.js';
import { StudioContexts, inlineWatchMeta } from '../merged/context.js';
import { readOnlyJobProgress } from './job-progress.js';
import { projectJob,projectJobStatus,projectFlow,parseAsset } from '../merged/projection.js';
import { studioTextPreview } from './job-text-preview.js';
import { boundWorkflowPage, guardedWorkflowIndex, nativeWorkflowCatalogStamp, savedWorkflowCatalogChanged,
  savedWorkflowCatalogRevision, workflowCatalogRow } from './workflow-catalog.js';
import { jobCatalogStamp, mergeCatalogPage, newestFirst, type CatalogPage } from './catalog-page.js';
import { assertNativeNodePolicy } from '../merged/node-policy.js';
import { findSubmission,replaySubmission,reserveSubmission,withLinkedSubmissionKeys } from '../merged/submissions.js';
import { waitForStudioChange } from '../merged/ui-events.js';
import { watchDirectory } from '../shared/watch-directory.js';
import { guardedUiAction,legacyBatchKeys } from '../merged/guarded-ui.js';
import { wholeLegacyMedia } from '../merged/legacy-media.js';
import * as native from '../merged/receipts.js';
import { summarizeJobForModel,boundedNativeJobReply,compactDetailParams,submissionState,openLocalFolder,endpointMismatch,expectedComfyUrlSchema,
  recordForegroundCompletion, type ToolRuntimeContext } from './tools.js';
import { hasRetrySource, retrySourceFingerprint, retrySourceRevisionPattern } from './retry-source.js';
import { localReservationEntries } from './submission-readback.js';
import type { ComfyJob } from '../shared/types.js';
import { studioMediaUploadLimit, studioMediaUploadIssue } from '../shared/studio-media-upload.js';
import { extractWorkflowTopology } from '../workflows/params.js';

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
      if(name==='workflows'&&bytes>6500){row={id:row.id,name:String(row.name).slice(0,180),category:String(row.category||'').slice(0,100),tags:(row.tags??[]).slice(0,12).map((s:unknown)=>String(s).slice(0,64)),sourceFormat:row.sourceFormat,nodeCount:row.nodeCount,verified:row.verified,guarded:row.guarded,updatedAt:row.updatedAt,params:[],loadArea:[],skillFiles:[],lazyDetails:true,...(!row.guarded?{editorPaging:true,parameterCount:row.parameterCount??row.params?.length??0,loadAreaCount:row.loadAreaCount??row.loadArea?.length??0}:{})};bytes=cost(row);}
      if(name==='jobs'&&bytes>60000){row=catalogJob(row);bytes=cost(row);}
      if(name==='assets'&&bytes>12000){row={id:row.id,jobId:row.jobId,outputId:row.outputId,filename:String(row.filename??'').slice(0,512),kind:row.kind,mimeType:row.mimeType,sizeBytes:row.sizeBytes,workflowName:String(row.workflowName??'').slice(0,180),createdAt:row.createdAt,guarded:row.guarded};bytes=cost(row);}
      if(used+bytes>budget){shortened=rows.length-visible.length;break;}visible.push(row);used+=bytes;
    }
    snapshot[name]=visible;if(shortened)trimmed[name]=shortened;
  }
  if(snapshot.externalExecution){const x=snapshot.externalExecution;snapshot.externalExecution={promptId:'外部设备任务',percent:x.percent,step:x.step,maxSteps:x.maxSteps,updatedAt:x.updatedAt,startedAt:x.startedAt,currentNodeType:'外部任务'};}
  snapshot.truncated=trimmed;
  for(const [collection,prefix] of [['jobs','job'],['assets','asset']]){
    const taken=snapshot[collection]?.length??0, next=snapshot[prefix+'Offset']+taken;
    if(taken&&next<snapshot[prefix+'Total'])snapshot[prefix+'NextOffset']=next;
  }
  if(cost(snapshot)>890000){snapshot.logs=[];snapshot.systemStats=null;snapshot.ws={connected:snapshot.ws?.connected,reconnecting:snapshot.ws?.reconnecting,queueRemaining:snapshot.ws?.queueRemaining};}
  if(cost(snapshot)>900000)throw Error('当前设备状态元数据过大；请用分页列表与指定任务 ID 查看。');
  return snapshot;
}
const unpack=(r:CallToolResult):Obj=>r.structuredContent??JSON.parse((r.content.find(b=>b.type==='text') as {text:string}).text);
const keep=(o:Obj)=>Object.fromEntries(Object.entries(o).filter(([,v])=>v!==undefined));
const requiredKey=(k?:string)=>{if(!k)throw Error('请先在同一 Studio 的设置中恢复此旧工作区；不会查找或猜测其他工作区。');return k;};
const jobCatalogChanged=()=>text({code:'JOB_CATALOG_CHANGED',
  error:'任务索引、当前视图或筛选已变化。未返回续页；请从 offset:0 重新读取，不要重新提交任务。'},true);
const jobCatalogUnavailable=()=>text({code:'JOB_CATALOG_REVISION_UNAVAILABLE',
  error:'无法复核统一任务索引的版本。未返回续页；请从 offset:0 重新读取，不要重新提交任务。'},true);
const outputCatalogChanged=()=>text({code:'OUTPUT_CATALOG_CHANGED',
  error:'输出索引、当前视图或筛选已变化。未返回资产元数据或图像；请从 offset:0 重新读取。'},true);
const outputCatalogUnavailable=()=>text({code:'OUTPUT_CATALOG_REVISION_UNAVAILABLE',
  error:'无法复核统一输出索引的版本。未返回续页；请从 offset:0 重新读取。'},true);
const unsupportedLegacyPlan=()=>text({code:'WORKFLOW_OPTION_UNSUPPORTED',submitted:false,
  error:'旧工作区不提供执行计划；未提交。可导入当前工作流库后用 includePlan:true 核对。'},true);
const edgeVariantRefusal=(code:string,error:string)=>text({
  ok:false,code,error,saved:false,persisted:false,submitted:false,authorizesExecution:false,
},true);
const edgeVariantLegacy=()=>edgeVariantRefusal('WORKFLOW_EDGE_VARIANT_LEGACY_UNSUPPORTED',
  '旧工作区的连线与模板不可用此操作；请用原生工作流重新核对连线。未保存或提交。');
const catalogJob=(j:Obj)=>{
  const {textOutputs,paramsUsed,preview,...rest}=j;
  const {nodeStates,...progressFields}=rest.progress??{};
  const progress=Object.fromEntries(Object.entries(progressFields)
    .filter(([,v])=>v===null||['string','number','boolean'].includes(typeof v))
    .map(([k,v])=>[k,typeof v==='string'?v.slice(0,240):v]));
  const outputs=Array.isArray(rest.outputs)?rest.outputs:[];
  return {...rest,progress,
    workflowName:String(rest.workflowName??'').slice(0,180),
    submissionIssues:Array.isArray(rest.submissionIssues)?rest.submissionIssues.slice(0,3).map((v:Obj)=>({nodeId:v.nodeId,message:String(v.message??'').slice(0,220)})):undefined,
    outputs:outputs.slice(0,4).map(o=>({id:o.id,outputId:o.outputId,filename:String(o.filename??'').slice(0,180),kind:o.kind,mimeType:o.mimeType})),
    outputCount:j.outputCount??outputs.length,textOutputCount:j.textOutputCount??textOutputs?.length??0,
    error:rest.error?{message:String(rest.error.message??'').slice(0,600)}:undefined};
};
const studioRunFields=new Set(['action','workflowId','expectedWorkflowUpdatedAt','expectedComfyUrl',
  'expectedPlanRevision','params','loadArea','paramOverrides','batchCount','front','outputNodes','managedBatch','startPaused',
  'seedStrategy','seedKey','idempotencyKey']);
const conflictingWorkflowSource=()=>text({code:'WORKFLOW_SOURCE_CONFLICT',submitted:false,
  error:'请只指定已保存的工作流 ID 或待检查的原始 JSON，不可同时提供。未提交。'},true);
class RetrySourceChanged extends Error {}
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
  const workflowCatalogKey=randomBytes(32),outputCatalogKey=randomBytes(32),jobCatalogKey=randomBytes(32);
  const visibleNativeJob=(id:string)=>{const j=ctx.store.getJob(id);if(!visibleJob(j)) throw Error('当前上下文没有此任务');return j!;};
  const callback=async(k:string,a:Obj,e:Extra)=>{const t=handlers.get(k);if(!t)throw Error('操作不可用：'+k);return t.cb(t.schema.parse(a),e);};
  function legacyWorkflowIntersection(ids:string[],key:string,signal:AbortSignal){
    return intersectWorkflowIds(ids,async offset=>{
      const page=await broker.call('list_workflows',{sessionKey:key,offset,limit:250},signal);
      return {workflows:page.workflows,total:page.total};
    });
  }
  const uncertainIdentity=()=>text({code:'WORKFLOW_IDENTITY_UNAVAILABLE',submitted:false,
    error:'已关联的旧工作区未能核对这个模板 ID。请使用已知来源的 native: 或 legacy: 限定 ID，或恢复旧工作区后重查；没有执行操作。'},true);
  function publish(k:string,config:Obj,handler:Handler,hidden=false,publicSchema?:Shape){
    const full='comfyui_'+k; const input=config.inputSchema as Shape;
    if(!hidden) {
      const {$schema:_,...schema}=z.toJSONSchema(publicSchema??input,{target:'draft-7',io:'input'}) as Obj;
      advertised.push({name:full,title:config.title,description:config.description,inputSchema:schema as Tool['inputSchema'],
        ...(config._meta?{_meta:config._meta}:{}), ...(config.annotations?{annotations:config.annotations}:{})});
    }
    // Lazy AGY invocations can forward their display summary as an argument.
    // Accept only that wrapper field and discard it before any tool routing.
    return server.registerTool(full,{...config,inputSchema:input.extend({toolSummary:z.string().max(500).optional()})},
      ({toolSummary:_summary,...args},e)=>{e.signal.throwIfAborted();return handler(args,e);});
  }
  async function route(k:string,raw:Obj,e:Extra):Promise<CallToolResult>{
    const explicit=Object.hasOwn(raw,'sessionKey');
    const edgeVariantImport=k==='import_workflow'&&raw.edgeVariant!==undefined;
    if(edgeVariantImport&&explicit)return edgeVariantLegacy();
    if(edgeVariantImport&&Object.keys(raw).some(name=>name!=='edgeVariant'))
      return edgeVariantRefusal('WORKFLOW_EDGE_VARIANT_INVALID_REQUEST',
        '另存连线变体只接受 edgeVariant，不能混用普通导入、文件或覆盖选项。未保存或提交。');
    if(edgeVariantImport){
      const variant=raw.edgeVariant as Obj;
      const source=variant.sourceWorkflowId,destination=variant.destinationWorkflowId;
      if((typeof source==='string'&&/^legacy:/i.test(source)) ||
        (typeof destination==='string'&&(/^legacy:/i.test(destination)||historicId(destination))))
        return edgeVariantLegacy();
    }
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
    if(k==='get_workflow'&&raw.includeGraph!==undefined&&raw.includePromptGraph!==undefined&&raw.includeGraph!==raw.includePromptGraph)
      return text({code:'WORKFLOW_OPTION_CONFLICT',error:'includeGraph 与 includePromptGraph 不一致；请仅指定一个开关。'},true);
    function unsupportedLegacyRead(){return raw.expectedWorkflowUpdatedAt !== undefined || raw.expectedComfyUrl !== undefined || raw.expectedPlanRevision !== undefined || raw.parameterView !== undefined || raw.connectionView !== undefined || raw.editorView !== undefined || raw.includeNodeCandidates!==undefined || raw.comfyUserDataExpectedRevision!==undefined || (k==='ui_workflow_action' && raw.action==='read_editor');}
    const legacyReadError = () => text({ code:'WORKFLOW_OPTION_UNSUPPORTED', submitted:false,
      error:'旧工作室不支持此原生选项（设备或版本约束、参数或设备文件分页、连线视图或本机节点线索）；未执行。请改用原生工作流库。' },true);
    function unsupportedLegacyEvidence(){
      if(k==='retry_job' && raw.expectedRetrySourceRevision!==undefined)
        return text({code:'RETRY_SOURCE_REVISION_UNSUPPORTED',submitted:false,pendingConfirmation:false,
          error:'旧工作区不提供原生重跑凭证；未提交。请先核对旧任务，再使用旧工作区支持的失败任务重试。'},true);
      if((k==='validate_workflow'||k==='ui_workflow_action'&&raw.action==='validate')&&raw.includePlan===true)
        return unsupportedLegacyPlan();
      if(k==='get_job' && raw.reconcile===true)
        return text({code:'JOB_RECONCILE_UNSUPPORTED',reconciled:false,
          error:'旧工作区不支持按任务主动核对设备历史。请重新读取已存状态或等待原任务；不要重新提交。'},true);
      if(k==='get_workflow' && (raw.includeOutputNodes===true || raw.liveChoices===true ||
        (explicit && (raw.includeTopology===true || raw.topologyOffset!==undefined || raw.topologyLimit!==undefined || raw.topologyClassFilter!==undefined))))
        return text({code:'WORKFLOW_OPTION_UNSUPPORTED',submitted:false,
          error:explicit?'旧工作区的直接接口请用 includeGraph:true 读取已存 API 图。':
            '输出节点清单和实时选项仅支持原生工作流。可用 includePromptGraph:true 读取原 API 图，或用 includeTopology:true 查看静态拓扑。'},true);
    }
    if(k==='ui_workflow_action'&&raw.includeNodeCandidates!==undefined&&raw.action!=='validate')
      return text({code:'WORKFLOW_OPTION_UNSUPPORTED',submitted:false,error:'本机节点线索只可和 validate 一起读取；未执行。'},true);
    if(k==='ui_workflow_action'&&raw.expectedPlanRevision!==undefined&&raw.action!=='run')
      return text({code:'WORKFLOW_OPTION_UNSUPPORTED',submitted:false,error:'执行计划凭据仅用于运行；未执行。'},true);
    if(k==='get_job' && raw.textView!==undefined && raw.reconcile===true)
      return text({code:'JOB_TEXT_READ_ONLY',error:'textView 仅读取已保存的本地文字；不能同时要求联网核对。'},true);
    if(k==='wait_job' && raw.jobIds!==undefined){
      if(raw.jobId!==undefined) return text({error:'请只传 jobId 或 jobIds。'},true);
      if(explicit || raw.jobIds.some(legacyJob))
        return text({code:'BATCH_WAIT_NATIVE_ONLY',error:'批量等待接受原生任务 ID；旧工作区请按原 jobId 分别等待。'},true);
    }
    if(k==='watch_job' && raw.jobIds!==undefined && (explicit || raw.jobIds.some(legacyJob)))
      return text({code:'BATCH_WATCH_NATIVE_ONLY',error:'批量进度接受原生任务 ID；旧工作区请按单个任务查询。'},true);
    if(k==='get_media' && raw.mediaRevision!==undefined && (explicit || legacyJob(raw.jobId)))
      return text({code:'MEDIA_REVISION_UNSUPPORTED',error:'旧工作区不提供归档媒体版本。'},true);
    if(k==='upload_media' && explicit && raw.expectedComfyUrl!==undefined)
      return text({code:'MEDIA_UPLOAD_PIN_UNSUPPORTED',submitted:false,error:'旧工作区使用独立设备设置；原生设备锁不适用。未上传。'},true);
    if(explicit && has(k)){
      if(k==='list_jobs'&&raw.expectedJobRevision!==undefined)return jobCatalogUnavailable();
      if(k==='get_outputs'&&raw.expectedOutputRevision!==undefined)return outputCatalogUnavailable();
      if(k==='list_workflows'&&raw.expectedWorkflowRevision!==undefined)
        return text({code:'WORKFLOW_CATALOG_REVISION_UNAVAILABLE',
          error:'The direct legacy endpoint cannot continue a combined saved workflow catalog. Read through the linked Studio view.'},true);
      // Previous programmatic clients retain exact input/output semantics.
      if(!KEY.test(raw.sessionKey||''))throw Error('旧工作区密钥无效。');
      if(unsupportedLegacyRead())return legacyReadError();
      const unsupported=unsupportedLegacyEvidence();
      if(unsupported)return unsupported;
      if(k==='get_job'){
        const {reconcile:_readOnly,...args}=raw;
        return callScoped(broker,k,args,e);
      }
      if(k==='watch_job'){
        const {includePreview:_includePreview,...args}=raw;
        const result=await callScoped(broker,k,args,e);
        if(result.isError||raw.includePreview!==true)return result;
        return text({...unpack(result),previewUnavailable:true,previewTool:'comfyui_get_preview'});
      }
      if(k==='get_workflow'){
        const {includeTopology:_topology,includeOutputNodes:_outputNodes,liveChoices:_liveChoices,includePromptGraph,...args}=raw;
        return callScoped(broker,k,keep({...args,includeGraph:args.includeGraph??includePromptGraph}),e);
      }
      if(k==='validate_workflow' && raw.includePlan!==undefined){
        const {includePlan:_includePlan,...compatible}=raw;
        return callScoped(broker,k,compatible,e);
      }
      return callScoped(broker,k,raw,e);
    }
    if(k==='get_outputs'&&raw.includeImage!==undefined&&raw.includeImageBlocks!==undefined&&raw.includeImage!==raw.includeImageBlocks)
      throw Error('includeImage 与 includeImageBlocks 不一致；请仅指定一个开关。');
    if(k==='import_workflow'&&raw.graph!==undefined&&raw.workflowJson!==undefined)
      throw Error('只可指定一个工作流导入源。');
    if(k==='ui_workflow_action'&&(raw.action==='read_editor'||raw.editorView!==undefined)){
      const editorArgs=new Set(['action','workflowId','expectedWorkflowUpdatedAt','editorView']);
      // The combined app action schema fills these neutral defaults even on a
      // read. They never authorize another operation or affect the projection.
      const neutral=(name:string)=>name==='batchCount'&&raw[name]===1||name==='overwrite'&&raw[name]===false;
      if(raw.action!=='read_editor'||Object.keys(raw).some(name=>!editorArgs.has(name)&&!neutral(name)))
        return text({ok:false,code:'WORKFLOW_EDITOR_INVALID_REQUEST',error:'编辑器只读视图不接受运行、编辑、导入或导出选项。'},true);
    }
    if(k==='ui_workflow_action'&&raw.action==='run'){
      // This app command only runs a saved template. Do not discard fields
      // that mean something in other Studio actions before invoking /prompt.
      if(raw.jsonText!==undefined)return conflictingWorkflowSource();
      if(Object.keys(raw).some(name=>!studioRunFields.has(name)&&!(name==='overwrite'&&raw.overwrite===false)))
        return text({ok:false,code:'WORKFLOW_RUN_OPTION_CONFLICT',submitted:false,
          error:'运行命令包含只用于校验、导入或编辑的参数；未提交。'},true);
    }
    if(k==='ui_workflow_action'&&raw.action==='validate'&&raw.workflowId!==undefined&&raw.jsonText!==undefined)
      return conflictingWorkflowSource();
    const scope=await contexts.resolve(e);
    const trustedConversation=contexts.trustedConversationId(e);
    if(edgeVariantImport&&scope.ownerAvailable===false)
      return edgeVariantRefusal('WORKFLOW_EDGE_VARIANT_OWNER_REQUIRED',
        '当前匿名窗口没有可信工作室身份；请在原会话或已授权窗口重新核对连线。未保存或提交。');
    const inlineBatch=k==='ui_batch_progress';
    const cardProgressCall=(k==='watch_job'||inlineBatch) && (raw.inlineWatch!==undefined || raw.progressView!==undefined);
    if(cardProgressCall){
      const {inlineWatch,progressView,...watch}=raw;
      raw=watch;
      ctx.store.syncIfModifiedExternally();
      const ids:string[]=watch.jobIds??(watch.jobId?[watch.jobId]:[]);
      const jobs=ids.map(id=>ctx.store.getJob(id));
      const owner=jobs.find(job=>job?.studioScope)?.studioScope;
      // A trusted but different chat must never receive another chat's state.
      // Without a trusted chat, exact possession of the originating UI result
      // grants only counters/status for its native job, not preview or outputs.
      if(!trustedConversation && owner && owner!==scope.contextId){
        const target=progressView!==undefined?ids:watch.jobId;
        if(!target || !(await contexts.verifyInlineWatch(progressView??inlineWatch,target,owner))) {
          return text({code:'JOB_PROGRESS_GRANT_INVALID',error:'当前卡片无权刷新此任务。请从原对话重新打开进度。'},true);
        }
        if(jobs.some(job=>job?.studioScope!==owner))
          return text({code:'JOB_VIEW_UNAVAILABLE',error:'当前无法核对卡片中的全部任务。'},true);
        return callScopes.run({contextId:owner},async()=>{
          const reply=await callback(k,inlineBatch?watch:{...watch,includePreview:false},e);
          if(inlineBatch||watch.jobIds||reply.isError)return reply;
          const result=unpack(reply);
          return text({progressOnly:true,revision:result.revision,job:readOnlyJobProgress(result.job)});
        });
      }
    }
    const actionNeedsOwner=([
      'run_workflow','retry_job','create_receipt','find_submission','forget_asset','get_media','get_preview',
      'output_path','cancel_job','attach_job','batch_control','wait_job','get_job','watch_job','upload_media',
    ].includes(k) || inlineBatch || (k==='ui_workflow_action'&&['run','quick_run','upload_media'].includes(raw.action)) ||
      (k==='ui_job_action'&&['retry','cancel','delete_asset','open_dir'].includes(raw.action)) ||
      (k==='ui_job_media') || (k==='get_outputs'&&!!raw.jobId));
    if(scope.ownerAvailable===false && actionNeedsOwner){
      if(k==='watch_job'||k==='wait_job'||inlineBatch)
        return text({code:'JOB_VIEW_UNAVAILABLE',error:'宿主没有传递此任务的会话身份，当前卡片无法读取进度。请在原对话或原 Studio 查看任务。'},true);
      const error='宿主没有提供可恢复的所属会话。请在本对话打开 Studio 并在面板内运行，或由本机程序在 _meta 中传入视图恢复码（agy-comfyui/view-capability）。';
      if(k==='run_workflow')return text({code:'JOB_OWNER_REQUIRED',submitted:false,error},true);
      throw Error(error);
    }
    return callScopes.run({...scope,conversationId:trustedConversation,
      ...(k==='get_job'?{retrySourceRevision:(job:ComfyJob)=>
        contexts.retrySourceRevision(retrySourceFingerprint(job),scope.contextId)}:{})},async()=>{
      const key=scope.sessionKey;
      if(k==='find_submission'){
        const r=await findSubmission(ctx.store.paths.dataDir,scope.contextId,raw.idempotencyKey);
        let old:Obj|undefined,legacyUnavailable=false;
        if(key)try{
          const read=await broker.call('find_submission',{sessionKey:key,idempotencyKey:raw.idempotencyKey},e.signal);
          if(typeof read?.found!=='boolean'||(read.found&&!legacyJob(read.job?.id)))
            throw Error('Invalid legacy submission lookup');
          old=read;
        }catch{
          e.signal.throwIfAborted();
          legacyUnavailable=true;
        }
        e.signal.throwIfAborted();
        // A linked archive outage is neither a full miss nor permission to
        // resubmit. Preserve independently recovered native IDs and indicate
        // that the old namespace's potential duplicate could not be checked.
        const partial=legacyUnavailable?{legacyLookup:'unavailable',
          nextStep:'未能核对已关联的旧工作区；可能还有同键记录。请保留原键，不要再次提交。'}:{};
        if(r&&old?.found)return text({found:true,ambiguous:true,jobIds:[...r.jobIds,old.job.id],message:'两份已授权的历史记录曾使用同一键。请按具体任务 ID 查看，不会自动选择或再次生成。'});
        if(r&&ctx.batches)try{
          const batch=ctx.batches.details(scope.contextId,"batch_"+r.jobIds[0].slice(4));
          if(batch.entries.length===r.jobIds.length&&batch.entries.every((entry,index)=>entry.jobId===r.jobIds[index]))
            return text({found:true,batch,jobIds:r.jobIds,...partial});
        }catch{/* not a managed batch */}
        if(r){
          ctx.store.syncIfModifiedExternally();
          const evidence=r.jobIds.map(id=>{const j=ctx.store.getJob(id);return j?.id===id&&visibleJob(j)?j:undefined;});
          const jobs=evidence.filter((j):j is ComfyJob=>!!j);
          const firstIndex=evidence.findIndex(Boolean);
          const job=jobs[0]?summarizeJobForModel(jobs[0]):undefined;
          // Only the referenced historical-looking ID needs disambiguation.
          // If collision evidence is unavailable, an exact native handle
          // still describes the provenance of this recovered record.
          const workflowId=job?.workflowId;
          if(job&&historicId(workflowId)){
            let qualify=legacyUnavailable||!ctx.store.hasExactWorkflowId(workflowId);
            if(key&&!qualify)try{
              const overlap=await legacyWorkflowIntersection([workflowId],key,e.signal);
              qualify=overlap.has(workflowId);
            }catch{e.signal.throwIfAborted();qualify=true;}
            e.signal.throwIfAborted();
            if(qualify)job.workflowId='native:'+workflowId;
          }
          return boundedNativeJobReply({found:true,jobIds:r.jobIds,job,...(firstIndex>0?{jobIndex:firstIndex}:{}),...submissionState(jobs,r.jobIds.length),
            ...(r.jobIds.length>1?{entries:localReservationEntries(r.jobIds,evidence,r.stoppedIndex),
              ...(r.stoppedIndex!==undefined?{failedBatchIndex:r.stoppedIndex,remainingUnattempted:r.jobIds.length-r.stoppedIndex-1}:{}),
              entryEvidence:r.stoppedIndex===undefined?'local_records_only':'local_dispatch_boundary',
              nextStep:'reservation_only 或 unconfirmed 请先核对原设备的队列和历史，不要自动重跑。not_attempted 表示原调用明确未派发该项，可按需单独提交。'}:{}),
            ...partial},[],false,data=>text(data));
        }
        if(legacyUnavailable)return text({code:'SUBMISSION_LOOKUP_INCOMPLETE',...partial,
          error:'原生索引没有此键，但无法核对已关联的旧工作区；未确认是否有原提交。'},true);
        if(old?.found){
          const job=projectJob(old.job);
          if(historicId(job.workflowId)){
            ctx.store.syncIfModifiedExternally();
            if(ctx.store.hasExactWorkflowId(job.workflowId))job.workflowId='legacy:'+job.workflowId;
          }
          return text({found:true,jobIds:[job.id],job,
            ...(old.job.status==='submitting'||old.job.status==='unknown'?{pendingConfirmation:true}:{})});
        }
        return text({found:false,jobIds:[]});
      }
      if(edgeVariantImport){
        const variant=raw.edgeVariant as Obj;
        const source=variant.sourceWorkflowId;
        const handle=decodeWorkflowHandle(source);
        const id=handle?.id??source;
        ctx.store.syncIfModifiedExternally();
        if(historicId(id)){
          // A historical-looking ID is native here only if it is an exact
          // native record, not a name match. Preserve explicit disambiguation
          // for old and native stores linked into the same authorized view.
          if(!ctx.store.hasExactWorkflowId(id))
            return handle?.origin==='native'
              ? edgeVariantRefusal('WORKFLOW_EDGE_VARIANT_SOURCE_UNAVAILABLE','指定的原生模板不存在。未保存或提交。')
              : edgeVariantLegacy();
          if(!handle&&key){
            let overlap:Set<string>;
            try{overlap=await legacyWorkflowIntersection([id],key,e.signal);}
            catch{e.signal.throwIfAborted();return uncertainIdentity();}
            if(overlap.has(id))
              return edgeVariantRefusal('WORKFLOW_EDGE_VARIANT_AMBIGUOUS_SOURCE',
                '此 ID 同时指向两个已授权来源；请使用 native: 限定的模板并保留原生预览凭证。未保存或提交。');
          }
        }
        // Native callback owns exact proof, revision, graph validation and
        // create-only transaction. Never call the legacy import adapter.
        return callback(k,{edgeVariant:{...variant,sourceWorkflowId:id}},e);
      }
      const appAction=k.startsWith('ui_');
      const owner={contextId:scope.contextId,conversationId:contexts.trustedConversationId(e)};
      const keyArgs=(a:Obj)=>({...a,sessionKey:requiredKey(key)});
      const privateCall=(name:ToolName,args:Obj)=>callScoped(broker,name,keyArgs(keep(args)),e);
      ctx.store.syncIfModifiedExternally();
      const rawId=raw.workflowId??raw.id, h=decodeWorkflowHandle(rawId),fid=h?.id??rawId;
      if(raw.workflowId!==undefined && raw.id!==undefined && raw.workflowId!==raw.id)throw Error('工作流标识不一致；未执行。');
      // Only a bare historical ID present in the native store can be an
      // ambiguous input. Queue/settings calls and exact namespace handles do
      // not depend on the health of an unrelated legacy workflow index.
      if(key&&!h&&historicId(fid)&&ctx.store.hasExactWorkflowId(fid)){
        let overlap:Set<string>;
        try{overlap=await legacyWorkflowIntersection([fid],key,e.signal);}
        catch{e.signal.throwIfAborted();return uncertainIdentity();}
        if(overlap.has(fid))throw Error('该工作流 ID 在两个已授权的来源中都存在。请从当前工作流列表选择带 native: 或 legacy: 的精确 ID；未执行。');
      }
      if(h){
        if(h.origin==='legacy')requiredKey(key);
        const submittingPlan = raw.expectedPlanRevision !== undefined && (k==='run_workflow'||k==='ui_workflow_action'&&raw.action==='run');
        const pinned = submittingPlan || raw.expectedWorkflowUpdatedAt !== undefined && (k==='run_workflow'||k==='validate_workflow'||k==='get_workflow'||k==='delete_workflow'||
          k==='ui_workflow_action' && (raw.action==='run'||raw.action==='validate'||raw.action==='read_editor'||raw.action==='update_params'||raw.action==='delete'));
        // A pinned native callback owns precise stale errors and, for submissions,
        // replay of an existing receipt even after the template was removed.
        if(h.origin==='native' && !pinned && !ctx.store.hasExactWorkflowId(fid))throw Error('当前原生工作流不存在。');
        raw={...raw,...(raw.workflowId!==undefined?{workflowId:fid}:{}),...(raw.id!==undefined?{id:fid}:{})};
      }
      const isPrivateFlow=h?h.origin==='legacy':legacyFlow(fid) && !ctx.store.hasExactWorkflowId(fid);
      const targetPrivate=isPrivateFlow||legacyJob(raw.jobId)||!!parseAsset(raw.assetId);
      if(k==='ui_workflow_action'&&raw.action==='upload_media'){
        const {maxBytes,maxMiB}=studioMediaUploadLimit(targetPrivate);
        const issue=studioMediaUploadIssue(raw.mediaBase64,maxBytes);
        if(issue||!raw.filename?.trim())return text({ok:false,uploaded:false,
          code:issue==='too_large'?'STUDIO_MEDIA_UPLOAD_TOO_LARGE':'STUDIO_MEDIA_UPLOAD_INVALID',
          maxBytes,
          error:issue==='too_large'?`Studio 媒体上传不超过 ${maxMiB} MiB；未上传。`:
            '请选择非空文件及有效的 Base64 媒体内容；未上传。'},true);
      }
      const submissionOp=k==='run_workflow'||k==='retry_job'||k==='ui_workflow_action'&&raw.action==='run'||k==='ui_job_action'&&raw.action==='retry'||k==='batch_control'&&raw.action==='retry_failed';
      const sharedDispatchKeys=submissionOp&&key&&raw.idempotencyKey
        ? targetPrivate&&k==='ui_workflow_action'&&raw.action==='run'
          ? legacyBatchKeys(raw.idempotencyKey,raw.batchCount??1):[raw.idempotencyKey]
        : undefined;
      const dispatch=async():Promise<CallToolResult>=>{
      if(targetPrivate && unsupportedLegacyRead())return legacyReadError();
      if(targetPrivate && (k==='run_workflow'||k==='validate_workflow') && raw.workflowJson!==undefined)
        return conflictingWorkflowSource();
      if(targetPrivate){
        const unsupported=unsupportedLegacyEvidence();
        if(unsupported)return unsupported;
      }
      if(sharedDispatchKeys&&key){
        // Older engines used independent per-workspace key namespaces. Once a studio
        // links one, never turn an ambiguous replay into an extra submission.
        if(targetPrivate){
          // The adapter dispatches each legacy batch item under its own key.
          // Check the entire bounded key list before shipping entry zero.
          for(const [conflictingIndex,idempotencyKey] of sharedDispatchKeys.entries()){
            e.signal.throwIfAborted();
            const foreign=await findSubmission(ctx.store.paths.dataDir,scope.contextId,idempotencyKey);
            e.signal.throwIfAborted();
            if(foreign)return text({code:'SUBMISSION_KEY_OTHER_SCOPE',submitted:false,conflictingIndex,
              error:'此幂等键在另一份已授权记录中已使用。请用 find_submission 查看原任务；未再提交。'},true);
          }
        }else{
          const read=await broker.call('find_submission',{sessionKey:key,idempotencyKey:raw.idempotencyKey},e.signal);
          e.signal.throwIfAborted();
          if(typeof read?.found!=='boolean'||(read.found&&!legacyJob(read.job?.id)))
            throw Error('未能核对旧工作区的幂等键；请保留原键，未再次提交。');
          if(read.found)throw Error('此幂等键在另一份已授权记录中已使用。请用 find_submission 查看原任务；未再提交。');
        }
      }
      if(targetPrivate && ((k==='validate_workflow'||k==='ui_workflow_action'&&raw.action==='validate') && (raw.batchCount??1)>1 || raw.loadArea!==undefined || raw.outputNodes || raw.managedBatch || raw.startPaused || raw.seedStrategy || raw.seedKey || raw.front || raw.paramOverrides))throw Error('已恢复的旧流程请导入当前工作流库后再使用增强运行选项。');
      if(targetPrivate && ['update_workflow','delete_workflow'].includes(k))throw Error('已恢复的旧流程为只读资料，请先导入当前工作流库后再修改或删除。');
      if(k==='get_outputs' && legacyJob(raw.jobId) && raw.expectedOutputRevision===undefined){
        // Check ownership and let the scoped engine enrich missing history first.
        // Only the filtered/page-limited catalog below controls what gets returned.
        // Explicit sessionKey callers still use the original compatibility tool.
        await broker.call('get_outputs',{sessionKey:requiredKey(key),jobId:raw.jobId},e.signal);
        e.signal.throwIfAborted();
        return merged(k,raw,e,key,scope.contextId);
      }
      if(targetPrivate && appAction){
        const value=await guardedUiAction(k,raw,requiredKey(key),broker,e);
        if(!value)throw Error('此操作不适用于已恢复的旧资料；未修改或提交任何任务。');return value;
      }
      const retryNative=(k==='retry_job'||k==='ui_job_action'&&raw.action==='retry')&&!targetPrivate;
      if(raw.jobId && !retryNative && k!=='batch_control' && !legacyJob(raw.jobId))visibleNativeJob(raw.jobId);
      if(raw.assetId&&!parseAsset(raw.assetId)){
        const a=ctx.store.getAsset(raw.assetId);
        if(!a||!visibleAsset(a,ctx.store.getJob(a.jobId)))throw Error('当前上下文没有此归档记录');
        if(raw.jobId&&raw.jobId!==a.jobId)throw Error('任务与资产标识不一致；未执行。');
      }
      if(k==='read_completion'){
        const r=await native.readNativeCompletion(ctx.store,raw.receipt,raw.includeImage??false);
        if(!r)return callScoped(broker,k,raw,e);
        return withImage(r);
      }
      if(k==='create_receipt'&&!targetPrivate)return text(await native.issueNativeReceipt(ctx.store,raw.jobId,owner));
      if(k==='get_media'&&!targetPrivate){
        try {
          return text(await native.getNativeMedia(ctx.store,raw.jobId,owner,{
            outputId:raw.outputId,offset:raw.offset,limit:raw.limit,mediaRevision:raw.mediaRevision,signal:e.signal,
            device:ctx.client,
          }));
        } catch (error) {
          if (!(error instanceof native.NativeMediaContinuationError)) throw error;
          return text({code:error.code,error:error.message,jobId:raw.jobId,outputId:raw.outputId,
            ...(error.total === undefined ? {} : {total:error.total})},true);
        }
      }
      if(k==='get_media'&&targetPrivate){
        // The explicit sessionKey wire adapter above retains its original API.
        // The common tool must not suggest appending unversioned bytes from a
        // mutable device, even when both responses have the same size and MIME.
        const sessionKey=requiredKey(key),{jobId,outputId}=raw,limit=raw.limit??384*1024;
        const unverified=(total?:number)=>text({code:'MEDIA_CONTINUATION_UNVERIFIED',jobId,outputId,
          ...(total===undefined?{}:{total}),
          error:'已恢复的旧工作区无法证明多块数据来自同一媒体版本；未返回片段。请从偏移量 0 一次读取小文件，或使用原设备上的文件。'},true);
        if((raw.offset??0)>0)return unverified();
        const response=await broker.call('get_media',{sessionKey,jobId,outputId,offset:0,limit},e.signal);
        e.signal.throwIfAborted();
        const inspected=wholeLegacyMedia(response,limit);
        if(inspected.kind==='too_large')return unverified(inspected.total);
        if(inspected.kind!=='complete')return text({code:'MEDIA_RESPONSE_UNVERIFIED',jobId,outputId,
          error:'旧工作区没有返回一份完整的媒体；未返回片段。'},true);
        const {data,...metadata}=inspected.media;
        return {structuredContent:inspected.media,
          content:[{type:'text',text:JSON.stringify({...metadata,data:'[完整媒体见 structuredContent.data]'})}]};
      }
      if(k==='get_preview'&&!targetPrivate)return text(await native.getNativePreview(ctx.store,raw.jobId,owner,raw));
      if(k==='output_path'&&!targetPrivate){
        const p=await native.nativeOutputPath(ctx.store,raw.jobId,owner,{outputId:raw.outputId,device:ctx.client,signal:e.signal});
        if(raw.openDirectory){
          e.signal.throwIfAborted();
          const dir=path.dirname(p.path);
          await openLocalFolder(dir);
          return text({...p,openedDir:dir});
        }
        return text(p);
      }
      if(k==='forget_asset'&&!targetPrivate)return text(await native.forgetNativeAsset(ctx.store,raw.jobId,owner,raw as any));
      if(retryNative){
        const jobId=z.string().trim().min(1).max(128).parse(raw.jobId), key=raw.idempotencyKey;
        const expectedRevision=raw.expectedRetrySourceRevision;
        const request={operation:'retry',sourceJobId:jobId,
          ...(expectedRevision===undefined?{}:{expectedRetrySourceRevision:expectedRevision})},root=ctx.store.paths.dataDir;
        const replay=(jobIds:string[])=>{
          ctx.store.syncIfModifiedExternally();
          const stored=ctx.store.getJob(jobIds[0]),j=stored&&visibleJob(stored)?stored:undefined;
          const rejected=j?.submissionStatus==='rejected';
          return boundedNativeJobReply({ok:!rejected,replayed:true,jobIds,...submissionState(j?[j]:[],1),job:j?summarizeJobForModel(j):undefined},[],rejected,(data,_blocks,error)=>text(data,error));
        };
        if(key){const existing=await replaySubmission(root,scope.contextId,key,request,1);if(existing)return replay(existing.jobIds);}
        // Reading a reservation awaited disk I/O; re-read the source before
        // comparing it to the job the caller inspected.
        ctx.store.syncIfModifiedExternally();
        const source=visibleNativeJob(jobId);
        const sourceFingerprint=retrySourceFingerprint(source);
        if(expectedRevision!==undefined) {
          const current=hasRetrySource(source)?await contexts.retrySourceRevision(sourceFingerprint,scope.contextId):undefined;
          e.signal.throwIfAborted();
          if(current!==expectedRevision)return text({ok:false,code:'RETRY_SOURCE_CHANGED',jobId,
            submitted:false,pendingConfirmation:false,error:'已核对的重跑来源已变化；没有发送新的生成请求。请重新查看原任务。'},true);
        }
        if(!['failed','completed','canceled'].includes(source.status)||!source.promptGraph)throw Error('此任务尚未确认终态或没有可重跑的图；不会重提。');
        if(source.comfyEndpointInferred || !source.comfyUrl)return text({ok:false,code:'RETRY_SOURCE_DEVICE_UNVERIFIED',
          jobId,submitted:false,pendingConfirmation:false,error:'原任务没有可核实的原始设备地址；不会在补填地址或当前设备上重跑。若需要重新生成，请先另行验证一份工作流。'},true);
        const endpoint=ctx.client.getBaseUrl(),serial=ctx.endpointEpoch?.value,selection=ctx.client.getEndpointSignal();
        const mismatch=endpointMismatch(raw.expectedComfyUrl,endpoint);
        if(mismatch)return text({ok:false,...mismatch},true);
        if(source.comfyUrl&&source.comfyUrl!==endpoint)throw Error('请先返回原设备端点；未提交。');
        const verifySource=(j:ComfyJob|undefined)=>{
          if(!j || !visibleJob(j) || retrySourceFingerprint(j)!==sourceFingerprint)
            throw new RetrySourceChanged('原任务记录或用于重跑的配置已变化；没有发送新的生成请求。请重新核对原任务。');
        };
        const check=()=>{
          e.signal.throwIfAborted();
          if(selection.aborted||ctx.client.getBaseUrl()!==endpoint||ctx.endpointEpoch?.value!==serial)throw Error('设备连接已切换；未提交。');
          ctx.store.syncIfModifiedExternally();
          verifySource(ctx.store.getJob(jobId));
        };
        let reservation:Awaited<ReturnType<typeof reserveSubmission>>|undefined;
        try {
          check();
          const info=await ctx.client.getObjectInfo(undefined,AbortSignal.any([selection,e.signal]));
          await assertNativeNodePolicy(source.promptGraph,info,endpoint,{mediaInputs:ctx.client.recentInputMedia(scope.contextId)});
          check();
          reservation=key?await reserveSubmission(root,scope.contextId,key,request,1):undefined;
          if(reservation&&!reservation.fresh)return replay(reservation.jobIds);
          check();
          const job=await ctx.jobManager.retryJob(source.id,contexts.trustedConversationId(e),{
            studioScope:scope.contextId,reservedJobId:reservation?.jobIds[0],signal:e.signal,
            verifiedCatalog:info,beforeDispatch:check,verifySource,
          });
          return boundedNativeJobReply({ok:job.submissionStatus!=='rejected',job:summarizeJobForModel(job),jobIds:[job.id],...submissionState([job])},[],job.submissionStatus==='rejected',(data,_blocks,error)=>text(data,error));
        } catch (error) {
          if(error instanceof RetrySourceChanged && !e.signal.aborted)return text({ok:false,code:'RETRY_SOURCE_CHANGED',
            jobId,submitted:false,pendingConfirmation:false,error:error.message,
            ...(reservation?{jobIds:reservation.jobIds,reservationRetained:true,nextStep:'保留原键并先查看原任务；不要自动重新生成。'}:{})},true);
          if (!reservation || e.signal.aborted) throw error;
          return text({ok:false,code:'RETRY_DISPATCH_INTERRUPTED',jobIds:reservation.jobIds,reservationRetained:true,pendingConfirmation:true,
            error:String(error instanceof Error ? error.message : error).slice(0,420),
            nextStep:'请用原幂等键查询重试记录。'},true);
        }
      }
      if(['list_jobs','list_workflows','get_outputs','ui_state','snapshot'].includes(k))
        return merged(k,raw,e,key,scope.contextId);
      if(k==='ui_workflow_action'&&raw.action==='run'){
        const r=await callback('run_workflow',keep({workflowId:raw.workflowId,expectedWorkflowUpdatedAt:raw.expectedWorkflowUpdatedAt,expectedComfyUrl:raw.expectedComfyUrl,expectedPlanRevision:raw.expectedPlanRevision,params:raw.params,loadArea:raw.loadArea,paramOverrides:raw.paramOverrides,batchCount:raw.batchCount,front:raw.front,outputNodes:raw.outputNodes,managedBatch:raw.managedBatch,startPaused:raw.startPaused,seedStrategy:raw.seedStrategy,seedKey:raw.seedKey,idempotencyKey:raw.idempotencyKey,mode:'async'}),e);
        const d=unpack(r);
        if(r.isError && d.job?.submissionStatus!=='rejected')return r;
        return text({...d,ok:!r.isError,jobs:d.jobs??(d.job?[d.job]:[])});
      }
      // Ready-only projections of old records keep their original ID and trust policy.
      if(targetPrivate && has(k)){
        let args:Obj={...raw};
        const wantLegacyTopology=k==='get_workflow'&&(raw.includeTopology===true || raw.topologyOffset!==undefined ||
          raw.topologyLimit!==undefined || raw.topologyClassFilter!==undefined);
        const wantLegacyGraph=k==='get_workflow'&&(raw.includeGraph??raw.includePromptGraph??false);
        if(k==='get_workflow')args={id:raw.id??raw.workflowId,includeGraph:wantLegacyGraph||wantLegacyTopology};
        if(k==='run_workflow'){
          if((raw.batchCount??1)!==1||raw.loadArea)throw Error('旧工作流不接受批量/共享上传路径；未提交。');
          args={workflowId:raw.workflowId,mode:raw.mode,overrides:raw.params??raw.overrides,idempotencyKey:raw.idempotencyKey,label:raw.workflowName??raw.label,timeoutMs:raw.timeoutMs??(raw.waitTimeoutSec?Math.min(raw.waitTimeoutSec*1000,110000):undefined)};
        }
        if(k==='validate_workflow'){
          if(raw.checkRemoteServer===false)throw Error('此旧工作区验证仅支持联网核对。可用 get_workflow(includePromptGraph:true) 获取 API 图，再作为 workflowJson 做静态检查。');
          args={workflowId:raw.workflowId,overrides:raw.params??raw.overrides};
        }
        if(k==='workflow_skill'){
          if(raw.action&&raw.action!=='read')throw Error('旧工作流资料不可变；不会修改。');
          args={id:raw.id??raw.workflowId,reference:raw.reference??(raw.relPath==='SKILL.md'?undefined:raw.relPath?.replace(/^references\//,''))};
        }
        if(k==='get_job')args=keep({jobId:raw.jobId,textView:raw.textView});
        if(k==='cancel_job')args={jobId:raw.jobId};
        if(k==='watch_job')args={jobId:raw.jobId,after:raw.afterRevision??raw.after,timeoutMs:raw.timeoutMs??raw.waitMs,serverInstanceId:raw.serverInstanceId};
        if(k==='wait_job')args={jobId:raw.jobId,timeoutMs:raw.timeoutMs??(raw.timeoutSec?Math.min(110000,raw.timeoutSec*1000):undefined)};
        const r=await privateCall(k,args);
        if(k==='get_job' && raw.textView!==undefined){
          if(r.isError && !r.structuredContent?.status)return r;
          const d=unpack(r);
          if(d.jobId!==raw.jobId || (!r.isError && !d.textView))
            return text({code:'JOB_TEXT_UNSUPPORTED',error:'旧工作室没有返回指定任务的文字页。'},true);
          return text({...d,status:projectJobStatus(d.status)},!!r.isError);
        }
        if(r.isError)return r;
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
        if(k==='get_workflow'){
          const workflow=projectFlow(d.workflow);
          if(wantLegacyTopology){
            const graph=d.workflow.graph;
            if(!graph||typeof graph!=='object'||Array.isArray(graph))
              return text({code:'WORKFLOW_TOPOLOGY_UNAVAILABLE',error:'旧工作区没有可读取的已存 API 图。'},true);
            const offset=raw.topologyOffset??0,limit=raw.topologyLimit,classFilter=raw.topologyClassFilter;
            const q=classFilter?.trim().toLowerCase();
            const topologyTotal=Object.values(graph).filter((n:unknown)=>n&&typeof n==='object'&&
              (!q||String((n as Obj).class_type??'').toLowerCase().includes(q))).length;
            const topology=extractWorkflowTopology(graph,{offset,limit,classFilter});
            Object.assign(workflow,{topology,topologyTotal,topologyOffset:offset,topologySource:'saved_api_graph',
              topologyTruncated:offset+topology.length<topologyTotal,
              ...(offset+topology.length<topologyTotal?{topologyNextOffset:offset+topology.length}:{})});
            if(!wantLegacyGraph)delete workflow.apiPrompt;
          }
          return text(workflow);
        }
        if(k==='watch_job'&&raw.includePreview===true)Object.assign(d,{previewUnavailable:true,previewTool:'comfyui_get_preview'});
        const reply=text(d);reply.content.push(...r.content.filter(x=>x.type!=='text'));return reply;
      }
      if(k==='get_settings'){
        let sidecar:{state:string;lastHeartbeat?:string}={state:'no-heartbeat'};
        try{const path=ctx.store.paths.sidecarStateFile,st=await fs.promises.lstat(path);
          if(st.isFile()&&st.size<32768){const state=JSON.parse(await fs.promises.readFile(path,'utf8')),ts=Date.parse(state.updatedAt),age=Date.now()-ts;
            if(Number.isFinite(ts))sidecar={state:state.running===false?'stopped':age>=0&&age<30000?'recent-heartbeat':'stale-heartbeat',lastHeartbeat:new Date(ts).toISOString()};}
        }catch{/* Stopped/never-enabled is a diagnostic, not evidence of failure. */}
        return text({version:VERSION,isTestBuild:VERSION.includes('-'),updateChannel:'main',settings:ctx.store.getSettings(),activeComfyUrl:ctx.client.getBaseUrl(),connection:ctx.ws.getStatus(),sidecar,linkedLegacy:!!key});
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
      if(k==='get_workflow'&&(raw.id!==undefined||raw.includeGraph!==undefined)){
        const {id,includeGraph,...nativeArgs}=raw;
        return callback(k,keep({...nativeArgs,workflowId:nativeArgs.workflowId??id,includePromptGraph:includeGraph??raw.includePromptGraph}),e);
      }
      if(handlers.has(k))return callback(k,raw,e);
      if(has(k))return privateCall(k,raw);
      throw Error('未知工作室操作。');
      };
      let result=sharedDispatchKeys
        ? await withLinkedSubmissionKeys(ctx.store.paths.dataDir,scope.contextId,sharedDispatchKeys,e.signal,signal=>{
          e={...e,signal};
          return dispatch();
        })
        : await dispatch();
      if(!result)return text({code:'SUBMISSION_KEY_IN_FLIGHT',submitted:false,
        error:'当前已关联视图正在处理此提交键；本次没有再次提交。请等原请求结束后使用 find_submission 核对原键。'},true);
      if((k==='run_workflow'||k==='wait_job'||k==='watch_job')&&!result.isError&&!cardProgressCall){
        try{
          const data=unpack(result);
          const snapshots:Obj[]=Array.isArray(data.jobs)?data.jobs:data.job?[data.job]:[];
          const ids=snapshots.map(snapshot=>snapshot?.id);
          // The returned snapshot can still be active after the stored job has
          // finished. Its card needs the grant to observe that transition too.
          if(ids.length<=8 && new Set(ids).size===ids.length &&
             snapshots.some(job=>job?.status==='queued'||job?.status==='running'||
               (Array.isArray(data.jobs)&&job?.status==='unresolved')) &&
             ids.every(id=>typeof id==='string'&&ctx.store.getJob(id)?.studioScope===scope.contextId)){
            // Some AGY versions rehydrate the tool's ordinary result and
            // discard _meta. This fallback grants only exact job counters.
            const progressView=await contexts.issueInlineWatch(ids,scope.contextId);
            const reply={...data,progressView};
            const inlineWatch=ids.length===1?await contexts.issueInlineWatch(ids[0],scope.contextId):undefined;
            const first=result.content.find(block=>block.type==='text');
            result={...result,
              ...(result.structuredContent?{structuredContent:reply}:{}),
              content:result.content.map(block=>block===first?{type:'text',text:JSON.stringify(reply)}:block),
              ...(inlineWatch?{_meta:{...result._meta,[inlineWatchMeta]:inlineWatch}}:{})};
          }
        }catch{/* A watch grant failure must not turn a committed submission into a tool failure. */}
      }
      // A revisioned workflow list has already resolved any historic handles
      // from the index snapshots. Never replace that proof with a second query.
      if(k==='list_workflows'&&result.structuredContent?.workflowRevision)return result;
      const refs=replyWorkflowReferences(result),qualified=new Set<string>(),references:string[]=[];
      for(const id of refs.native){
        // A receipt can point at a template deleted by this very dispatch,
        // or an archived job can outlive its template. Its ID must not route
        // to a legacy template that happens to still exist under the same ID.
        if(!ctx.store.hasExactWorkflowId(id))qualified.add(id);
        else if(key&&!refs.legacy.has(id))references.push(id);
      }
      for(const id of refs.legacy)if(ctx.store.hasExactWorkflowId(id))qualified.add(id);
      if(!key||!references.length)return qualifyWorkflowReply(result,qualified);
      // Namespace decoration happens after dispatch. A failing optional read
      // must not turn a saved template or accepted job into an apparent
      // failed operation. Emit known-provenance handles if overlap is unknown.
      const projection=AbortSignal.any([e.signal,AbortSignal.timeout(2500)]);
      let stop:()=>void=()=>{};
      const deadline=new Promise<never>((_,reject)=>{
        stop=()=>reject(projection.reason);
        projection.addEventListener('abort',stop,{once:true});
        if(projection.aborted)stop();
      });
      try{
        const overlap=await Promise.race([legacyWorkflowIntersection(references,key,projection),deadline]);
        return qualifyWorkflowReply(result,new Set([...qualified,...overlap]));
      }catch{return qualifyWorkflowReply(result,new Set([...qualified,...references]));}
      finally{projection.removeEventListener('abort',stop);}

    });
  }
  function withImage(d:Obj){const {_image,...out}=d;const r=text(out);if(_image)r.content.push({type:'image',..._image} as any);return r;}
  async function merged(k:string,a:Obj,e:Extra,key:string|undefined,scopeId:string):Promise<CallToolResult>{
    const {afterRevision,watchMs,...rest}=a;
    const app=k==='ui_state'||k==='snapshot', nativeName=app?'ui_state':k;
    const isJobs=k==='list_jobs',isFlows=k==='list_workflows',isOutputs=k==='get_outputs';
    const nativeArgs=app?keep({jobLimit:1,assetLimit:1,includePreviews:false}):
      isFlows?keep({category:a.category,search:a.search??a.query,tag:a.tag,includeComfyUserData:a.includeComfyUserData,
        comfyUserDataOffset:a.comfyUserDataOffset,comfyUserDataLimit:a.comfyUserDataLimit,comfyUserDataExpectedRevision:a.comfyUserDataExpectedRevision,
        expectedComfyUrl:a.expectedComfyUrl,offset:a.offset,limit:a.limit}):
      isJobs?keep({status:a.status,currentConversationOnly:a.currentConversationOnly,limit:a.limit}):isOutputs?keep({jobId:a.jobId,kind:a.kind,search:a.search,limit:a.limit,includeImageBlocks:a.includeImage??a.includeImageBlocks}):rest;
    const guardSnapshot=()=>key?broker.call('snapshot',{sessionKey:key,internalRevisionOnly:true},e.signal):Promise.resolve(undefined);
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
    const hash=(prev:Obj|undefined)=>createHash('sha256').update([instance,scopeId,key??'',nativeStamp(),JSON.stringify(ctx.ws.getStatus()),prev?.serverInstanceId,prev?.revision].join('|')).digest('hex');
    if (app&&afterRevision&&watchMs&&afterRevision===hash(old)){
      const before=old;
      await waitForStudioChange({previousRevision:afterRevision,watchMs,signal:e.signal,
        readRevision:async()=>hash(old),onNativeChange:wake=>{
          const closeStoreWatch=watchDirectory("studio-watch",ctx.store.paths.dataDir,file=>{if(!file||file==='store.json'||file==='managed-batches')wake();});
          const closeBatchWatch=fs.existsSync(batchesDir)?watchDirectory("studio-watch",batchesDir,wake):undefined;
          const events=['open','close','status'];events.forEach(n=>ctx.ws.on(n,wake));ctx.jobManager.on('job_updated',wake);ctx.batches?.on('changed',wake);
          return ()=>{closeStoreWatch();closeBatchWatch?.();ctx.batches?.off('changed',wake);ctx.jobManager.off('job_updated',wake);events.forEach(n=>ctx.ws.off(n,wake));};
        }, watchGuarded:key?async(signal)=>{old=await broker.call('watch_job',{sessionKey:key,internalRevisionOnly:true,after:before?.revision,serverInstanceId:before?.serverInstanceId,timeoutMs:watchMs},signal);}:undefined});
      old=await guardSnapshot();
    }
    const rev=hash(old);
    // merged() will read, authorize and page jobs/assets below. Don't sort both
    // full native collections just to serialize a single row and discard it.
    const takeWorkflowStamp=()=>nativeWorkflowCatalogStamp(ctx.store.listWorkflows(true));
    const unavailableWorkflowStamp=()=>text({code:'WORKFLOW_CATALOG_REVISION_UNAVAILABLE',
      error:'The local saved workflow index could not be verified; no workflow page was returned.'},true);
    let firstWorkflowStamp:string|undefined;
    if(isFlows)try{firstWorkflowStamp=takeWorkflowStamp();}catch{return unavailableWorkflowStamp();}
    const base=app ? await callScopes.run({...callScopes.getStore()!,mergeStudioBase:true},()=>callback(nativeName,nativeArgs,e))
      : isFlows ? await callback(nativeName,nativeArgs,e) : text({});
    if(base.isError)return base;const s=unpack(base);
    const read=(collection:'assets'|'jobs',filters:Obj)=>key?(async(offset:number,limit:number)=>
      await broker.call('internal_catalog_page',keep({sessionKey:key,collection,offset,limit,...filters}),e.signal) as CatalogPage):undefined;
    if(app||isJobs){
      const status=app?a.jobStatus:a.status,offset=app?a.jobOffset??0:a.offset??0,limit=app?a.jobLimit??30:a.limit??20;
      const cid=a.currentConversationOnly?contexts.trustedConversationId(e):undefined;
      const allowed=!a.currentConversationOnly||!!cid;
      // Sort and merge by lightweight row keys, summarizing only the selected jobs.
      const nativeJobs=()=>allowed?ctx.store.listJobs({status,conversationId:cid},isJobs).filter(visibleJob)
        .map(j=>({id:j.id,createdAt:j.createdAt,nativeJob:j})):[];
      let jobs:ReturnType<typeof nativeJobs>;
      try{jobs=nativeJobs();}
      catch(error){if(isJobs)return jobCatalogUnavailable();throw error;}
      // Linking an old workspace grants a view, not proof that its imported jobs
      // originated in this conversation. Never label them current-chat results.
      const reader=allowed&&!a.currentConversationOnly?read('jobs',keep({status,
        ...(isJobs?{includeCatalogStamp:true}:{})})):undefined;
      let page:CatalogPage;
      try{page=await mergeCatalogPage(jobs,reader,offset,limit);}
      catch(error){
        e.signal.throwIfAborted();
        if(isJobs&&a.expectedJobRevision!==undefined)return jobCatalogUnavailable();
        throw error;
      }
      if(isJobs){
        const stamp=jobCatalogStamp(jobs); // mergeCatalogPage has sorted these exact rows
        if(reader)try{
          const current=await contexts.resolve(e);
          e.signal.throwIfAborted();
          if(current.sessionKey!==key||jobCatalogStamp(nativeJobs().sort(newestFirst))!==stamp)
            return jobCatalogChanged();
        }catch{
          e.signal.throwIfAborted();
          return jobCatalogUnavailable();
        }
        const revision=(!reader||page.catalogStamp&&/^[a-f0-9]{64}$/.test(page.catalogStamp))
          ? createHmac('sha256',jobCatalogKey).update(JSON.stringify(['job-catalog/v1',
            scopeId.startsWith('u:')?'anonymous-native':scopeId,reader?key:null,
            status??null,!!a.currentConversationOnly,cid??null,stamp,page.catalogStamp??null])).digest('hex')
          : undefined;
        if(a.expectedJobRevision!==undefined){
          if(revision===undefined)return jobCatalogUnavailable();
          if(a.expectedJobRevision!==revision)return jobCatalogChanged();
        }
        if(revision!==undefined)s.jobRevision=revision;
        else s.jobRevisionUnavailable=true;
      }
      s.jobs=page.rows.map(row=>{
        const j=row.nativeJob as ComfyJob|undefined;
        const view=j?{...summarizeJobForModel({...j,textOutputs:undefined,outputs:j.outputs.slice(0,10)}),outputCount:j.outputs.length,
          ...(app?studioTextPreview(j.textOutputs):{textOutputCount:j.textOutputs?.length??0})}:row;
        return isJobs?catalogJob(view):view;
      });s.jobTotal=page.total;s.jobOffset=offset;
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
      if(isJobs){
        s.total=page.total;s.offset=offset;
        if(a.currentConversationOnly) {
          s.conversationScopeAvailable=allowed;
          if(!allowed)s.message='宿主未提供可信的当前会话 ID；没有查询其他会话。';
        }
        if(page.rows.length&&offset+page.rows.length<page.total)s.nextOffset=offset+page.rows.length;
      }
    }
    if(isFlows){
      const offset=s.offset??0, limit=a.limit??50, nativeTotal=s.total??0;
      const filters={search:a.search??a.query,tag:a.tag,category:a.category};
      let guardedIndex:ReturnType<typeof guardedWorkflowIndex>;
      if(key){
        // Native-first order is the original catalog contract. The older engine
        // is queried only for the remainder of this page and its total count.
        const take=limit-s.workflows.length;
        let old:Obj;
        try {
          old=await broker.call('list_workflows',keep({sessionKey:key,query:filters.search,tag:filters.tag,category:filters.category,
            offset:Math.max(0,offset-nativeTotal),limit:Math.max(1,take),internalWorkflowIndex:true}),e.signal);
        } catch (error) {
          e.signal.throwIfAborted();
          if(a.expectedWorkflowRevision!==undefined)
            return text({code:'WORKFLOW_CATALOG_REVISION_UNAVAILABLE',
              error:'The linked workflow index could not be verified; no continuation page was returned.'},true);
          throw error;
        }
        guardedIndex=guardedWorkflowIndex(old.workflowIndex);
        s.total=nativeTotal+old.total;
        if(take>0)s.workflows.push(...old.workflows.slice(0,take).map((row:Obj)=>workflowCatalogRow(row,true)));
      }
      e.signal.throwIfAborted();
      if((await contexts.resolve(e)).sessionKey!==key)return text(savedWorkflowCatalogChanged(),true);
      e.signal.throwIfAborted();
      try{if(takeWorkflowStamp()!==firstWorkflowStamp)return text(savedWorkflowCatalogChanged(),true);}
      catch{return unavailableWorkflowStamp();}
      // Native workspaces have a shared catalog even if a host fails to supply
      // an owner. Never carry a private legacy key into that anonymous view.
      const revision=(!key||guardedIndex)
        ? savedWorkflowCatalogRevision(workflowCatalogKey, scopeId.startsWith('u:')?'anonymous-native':scopeId,
          key,firstWorkflowStamp!,guardedIndex?.stamp,filters)
        : undefined;
      if(a.expectedWorkflowRevision!==undefined && revision===undefined)
        return text({code:'WORKFLOW_CATALOG_REVISION_UNAVAILABLE',
          error:'The linked legacy coordinator does not support revisioned workflow pages; no continuation page was returned.'},true);
      if(a.expectedWorkflowRevision!==undefined && a.expectedWorkflowRevision!==revision)
        return text(savedWorkflowCatalogChanged(),true);
      if(revision!==undefined)s.workflowRevision=revision;
      else s.workflowRevisionUnavailable=true;
      s.workflows=boundWorkflowPage(s.workflows);
      if(s.workflows.length&&offset+s.workflows.length<s.total)s.nextOffset=offset+s.workflows.length;
      if(revision!==undefined){
        const collisions=new Set<string>();
        for(const row of s.workflows)
          if(historicId(row.id)&&guardedIndex?.ids.has(row.id)&&ctx.store.hasExactWorkflowId(row.id))collisions.add(row.id);
        return qualifyWorkflowReply(text(s),collisions);
      }
    }
    if(app&&key){
      const max=500;
      const oldflows:Obj[]=[];
      for(let page=0;page<max;page+=250){
        const f=await broker.call('list_workflows',keep({sessionKey:key,query:a.query??a.search,tag:a.tag,category:a.category,offset:page,limit:250}),e.signal);
        oldflows.push(...f.workflows);if(oldflows.length>=f.total)break;
      }
      const publicFlows=oldflows.map(projectFlow);
      s.workflows=[...(s.workflows??[]),...publicFlows];
    }
    if(app||isOutputs){
      const kind=app?a.assetKind:a.kind,search=app?a.assetSearch:a.search,offset=app?a.assetOffset??0:a.offset??0,limit=app?a.assetLimit??60:a.limit??12;
      const nativeAssets=()=>{
        ctx.store.syncIfModifiedExternally();
        return ctx.store.listAssets({kind,search}).filter(asset=>visibleAsset(asset,ctx.store.getJob(asset.jobId)))
          .filter(row=>!a.jobId||a.jobId===row.jobId);
      };
      const nativeOutputStamp=(rows:ReturnType<typeof nativeAssets>)=>{
        const h=createHash('sha256').update('native-output-catalog/v1');
        // The index promises stable exact row keys and ordering, not immutable
        // descriptor fields, device history, or file contents.
        for(const row of rows){
          h.update('\n').update(JSON.stringify([row.id,row.jobId,row.createdAt]));
        }
        return h.digest('hex');
      };
      const reader=!a.jobId||legacyJob(a.jobId)?read('assets',keep({kind,search,jobId:a.jobId,
        ...(isOutputs?{includeCatalogStamp:true}:{})})):undefined;
      const loadAssetPage=async()=>{
        const candidates=nativeAssets();
        const targetJob=isOutputs&&a.jobId&&!legacyJob(a.jobId)?ctx.store.getJob(a.jobId):undefined;
        const job=visibleJob(targetJob)?targetJob:undefined;
        const p=await mergeCatalogPage(candidates,reader,offset,limit);
        if(!isOutputs)return {p,changed:false};
        // mergeCatalogPage sorts the in-memory native candidates in place. Use
        // that same order for the digest (including ties) everywhere below.
        const nativeStamp=nativeOutputStamp(candidates);
        const outputRevision=(!reader||p.catalogStamp&&/^[a-f0-9]{64}$/.test(p.catalogStamp))
          ? createHmac('sha256',outputCatalogKey).update(JSON.stringify(['output-catalog/v1',
            scopeId.startsWith('u:')?'anonymous-native':scopeId,reader?key:null,
            a.jobId??null,kind??null,search?.trim().toLowerCase()??'',nativeStamp,p.catalogStamp??null])).digest('hex')
          : undefined;
        // A linked read awaits IPC after capturing the native rows, so both the
        // linked selection and native membership can have advanced.
        const changed=!!reader&&((await contexts.resolve(e)).sessionKey!==key ||
          nativeOutputStamp(nativeAssets().sort(newestFirst))!==nativeStamp);
        e.signal.throwIfAborted();
        return {p,changed,outputRevision,job};
      };
      let page:Awaited<ReturnType<typeof loadAssetPage>>;
      try{page=await loadAssetPage();}
      catch(error){
        e.signal.throwIfAborted();
        if(isOutputs&&a.expectedOutputRevision!==undefined)return outputCatalogUnavailable();
        throw error;
      }
      const {p,changed,outputRevision,job}=page;
      if(changed)return outputCatalogChanged();
      if(isOutputs&&a.expectedOutputRevision!==undefined){
        if(outputRevision===undefined)return outputCatalogUnavailable();
        if(outputRevision!==a.expectedOutputRevision)return outputCatalogChanged();
      }
      s.assets=p.rows;s.assetTotal=p.total;s.assetOffset=offset;
      if(isOutputs){
        s.total=p.total;s.offset=offset;
        if(job){s.jobId=job.id;s.jobStatus=job.status;if(job.pendingTerminalOutputs)s.pendingTerminalOutputs=true;}
        if(outputRevision!==undefined)s.outputRevision=outputRevision;
        const compactAssets=(rows:Obj[])=>{
          let metadataBytes=0;
          const light:Obj[]=[];
          for(const row of rows){
            const {studioScope:_owner,paramsSummary,...fields}=row;
            const slim={...fields,filename:String(row.filename??'').slice(0,1024),workflowName:String(row.workflowName??'').slice(0,256),
              paramsSummary:Object.fromEntries(Object.entries(compactDetailParams(paramsSummary)).slice(0,12).map(([k,v])=>[k,typeof v==='string'?v.slice(0,256):v]))};
            const size=Buffer.byteLength(JSON.stringify(slim),'utf8');
            if(light.length&&metadataBytes+size>180*1024)break;
            light.push(slim);metadataBytes+=size;
          }
          return light;
        };
        const light=compactAssets(p.rows);
        s.assets=light;s.returned=light.length;s.nextOffset=offset+light.length<p.total?offset+light.length:undefined;
        s.outputs=light.map(o=>({
          id:o.outputId??o.id,jobId:o.jobId,outputId:o.outputId??o.id,
          kind:o.kind,filename:o.filename,mime:o.mimeType,sizeBytes:o.sizeBytes,
        }));
        const result=text(s);
        let remaining=525*1024, attemptedInline=false;
        const explicitImages=(a.includeImage??a.includeImageBlocks)===true;
        const deviceSelection=explicitImages&&a.jobId?ctx.client.getEndpointSignal():undefined;
        const deviceReadSignal=deviceSelection?AbortSignal.any([deviceSelection,e.signal,AbortSignal.timeout(4500)]):undefined;
        let deviceReads=0;
        const deviceBlocks=new Set<CallToolResult['content'][number]>();
        if(a.includeImage??a.includeImageBlocks??true)for(const o of light){
          if(o.kind!=='image'||result.content.length>=3)continue;
          try{
            let media:Obj;
            let fromDevice=false;
            const limit=Math.min(remaining,320*1024);
            if(limit<1)break;
            if(o.guarded){
              attemptedInline=true;
              const response=await broker.call('get_media',{sessionKey:key,jobId:o.jobId,outputId:o.outputId,limit},e.signal);
              const checked=wholeLegacyMedia(response,limit);
              if(checked.kind!=='complete')continue;
              media=checked.media;
            }
            else{
              const job=ctx.store.getJob(o.jobId);
              if(!job||!visibleJob(job))continue;
              fromDevice=!o.localPath;
              if(fromDevice&&(!deviceReadSignal||deviceReadSignal.aborted||deviceReads>=3))continue;
              attemptedInline=true;
              if(fromDevice)deviceReads++;
              const verified=fromDevice
                ? await native.readNativeDeviceImage(ctx.store,job,o.outputId??o.id,ctx.client,limit,deviceReadSignal)
                : await native.readNativeCatalogImage(ctx.store,job,o.outputId??o.id,limit,e.signal);
              if(!verified)continue;
              media=verified;
            }
            if(media.nextOffset===undefined&&media.total>0&&media.total<=remaining&&typeof media.data==='string'&&String(media.mime).startsWith('image/')){
              const block={type:'image' as const,mimeType:media.mime,data:media.data};
              result.content.push(block);remaining-=media.total;
              if(fromDevice)deviceBlocks.add(block);
            }
          }catch{/* The final page check below handles a concurrent hide. */e.signal.throwIfAborted();}
        }
        if(attemptedInline){
          try{
            // Inline I/O may take long enough for a confirmed hide (or a
            // workspace relink) to finish. Never return the original page or
            // any bytes selected by it without checking its current visibility.
            const fresh=await loadAssetPage();
            e.signal.throwIfAborted();
            if(fresh.changed||outputRevision!==fresh.outputRevision||p.total!==fresh.p.total ||
              JSON.stringify(light)!==JSON.stringify(compactAssets(fresh.p.rows)))return outputCatalogChanged();
            e.signal.throwIfAborted();
            // Merging can await the legacy coordinator after sampling native
            // rows. Check those exact records again synchronously so a native
            // hide during *that* wait also cannot publish the older snapshot.
            ctx.store.syncIfModifiedExternally();
            for(const row of light){
              if(row.guarded)continue;
              const current=ctx.store.getAsset(row.id);
              if(!visibleAsset(current,ctx.store.getJob(row.jobId)) ||
                JSON.stringify(row)!==JSON.stringify(compactAssets([current!])[0]))return outputCatalogChanged();
            }
          }catch{e.signal.throwIfAborted();return outputCatalogChanged();}
        }
        if(deviceSelection?.aborted)result.content=result.content.filter(block=>!deviceBlocks.has(block));
        e.signal.throwIfAborted();
        if(job)recordForegroundCompletion(ctx.store,[job]);
        if(explicitImages&&light.some(row=>row.kind==='image')&&result.content.length===1)
          return text({...s,inlineImageUnavailable:true,mediaTool:'comfyui_get_media'});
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
      const unionSchema=has(k)?graft(schema,definitions[k][0] as Shape):schema;
      // Some hosts strip request metadata on iframe callbacks. Keep the
      // narrowly scoped bearer in the private wire schema, not model schema.
      const cardGrant=z.string().regex(/^[1-9][0-9]{12}\.[a-f0-9]{64}$/).optional();
      const mergedSchema=k==='watch_job'?unionSchema.extend({inlineWatch:cardGrant}):unionSchema;
      // The public schema is the native contract; explicit old wire arguments remain a
      // private compatibility adapter, not a second public calling convention.
      const publicSchema = k==='get_outputs'?schema.extend({includeImage:z.boolean().optional()}):schema;
      return publish(k,{...config,inputSchema:mergedSchema},(a,e)=>route(k,a,e),false,publicSchema);
    },
  } as Pick<McpServer,'registerTool'|'registerResource'>;
  function finalize(){
    for(const k of toolNames){
      if(handlers.has(k)||k==='studio'||k==='side_panel')continue;
      const [schema,description,readOnlyHint]=definitions[k];
      const shape=k==='get_media'?(schema as Shape).extend({mediaRevision:z.string().regex(/^[0-9a-f]{64}$/).optional()
        .describe('Native output only. Required at any nonzero offset; copy the mediaRevision returned by the first chunk.')}):
        k==='retry_job'?(schema as Shape).extend({expectedComfyUrl:expectedComfyUrlSchema,
          expectedRetrySourceRevision:z.string().regex(retrySourceRevisionPattern).optional()
            .describe('Optional exact native retry source proof from get_job. Reread the original job if it has changed.')}):schema as Shape;
      const snapshot=k==='snapshot'?handlers.get('ui_state')?.schema:undefined;
      const opt=snapshot?graft(snapshot,shape):shape.shape.sessionKey?shape.partial({sessionKey:true}):shape;
      const desc=k==='bind_chat'?'确认本机配置程序签发的票据；绑定工作由宿主 PostToolUse 处理。':k==='snapshot'?'读取当前 Studio 可见的统一队列、工作流和资产快照。':description;
      let pub = snapshot??(shape.shape.sessionKey?shape.omit({sessionKey:true}):shape);
      if(k==='update_settings')pub=z.strictObject({baseUrl:z.string().max(180).optional(),waitTimeoutMs:z.number().int().min(1000).max(110000).optional(),notificationMode:z.literal('off').optional()});
      const purpose = k==='update_settings'?'更新可修改的地址/等待时长，或关闭通知。目录和通知路由由本机操作人单独授权。':
        k==='find_submission'?'按当前 Studio 的原幂等键查找原始提交。原生多项提交按预留顺序返回逐项本地记录，不核对实时队列。legacyLookup:unavailable 表示旧工作区未能核对；找不到或核对不全时不要重新生成。':
        k==='get_media'?'按任务和输出 ID 读取媒体。原生后续片段必须携带首块的 mediaRevision。已关联旧工作区不能验证归档媒体版本，仅返回从偏移量 0 一次读完的小文件。':
        k==='retry_job'?'重跑已结束的原生任务，使用 get_job 返回的 retrySourceRevision 作为 expectedRetrySourceRevision，锁定检查过的执行参数和图；可带 expectedComfyUrl 锁定设备。已恢复的旧工作区只支持重试失败或取消的任务。使用原幂等键查询已产生的任务，不要在结果不明时盲目重试。':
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
