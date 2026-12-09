// One upstream MCP catalog. Previous data stays in its original directories, and
// is projected in-place only after possession of a valid capability is proven.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Broker } from '../scoped/service/broker.js';
import { definitions } from '../scoped/contracts.js';
import { KEY, toolNames, type Obj, type ToolName } from '../scoped/service/common.js';
import { callScoped, type ScopedCallContext } from './scoped-calls.js';
import { checkNativeTicket } from '../scoped/service/classic-route.js';
import { callScopes, visibleJob } from './call-scope.js';
import { StudioContexts } from '../merged/context.js';
import { projectJob,projectFlow,projectAssets,parseAsset } from '../merged/projection.js';
import { findSubmission } from '../merged/submissions.js';
import { waitForStudioChange } from '../merged/ui-events.js';
import { guardedUiAction } from '../merged/guarded-ui.js';
import * as native from '../merged/receipts.js';
import { summarizeJobForModel, type ToolRuntimeContext } from './tools.js';

type Shape=z.ZodObject;
type Extra = ScopedCallContext;
type Handler=(a:Obj,e:Extra)=>Promise<CallToolResult>|CallToolResult;
const uuid=/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const legacyJob=(id:unknown)=>typeof id==='string'&&uuid.test(id);
const legacyFlow=(id:unknown)=>typeof id==='string'&&id.startsWith('wf_')&&uuid.test(id.slice(3));
const has=(k:string):k is ToolName=>toolNames.includes(k as ToolName);
const text=(value:Obj):CallToolResult=>{
  const json=JSON.stringify(value);
  return {structuredContent:value,content:[{type:'text',text:json.length>20000?'完整结果见 structuredContent；使用具体的任务或工作流 ID 可缩小结果。':json}]};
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
      'output_path','cancel_job','wait_job','get_job','watch_job','upload_media',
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
      const fid=raw.workflowId??raw.id;const isPrivateFlow=legacyFlow(fid) && ctx.store.getWorkflow(fid)?.id!==fid;
      const targetPrivate=isPrivateFlow||legacyJob(raw.jobId)||!!parseAsset(raw.assetId);
      ctx.store.syncIfModifiedExternally();
      if(targetPrivate && appAction){
        const value=await guardedUiAction(k,raw,requiredKey(key),broker,e);
        if(!value)throw Error('此操作不适用于已恢复的旧资料；未修改或提交任何任务。');return value;
      }
      if(raw.jobId && !legacyJob(raw.jobId))visibleNativeJob(raw.jobId);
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
        if(r){const jobs=r.jobIds.map(id=>ctx.store.getJob(id)).filter(visibleJob);return text({found:true,jobIds:r.jobIds,job:jobs[0]?summarizeJobForModel(jobs[0]):undefined,pendingConfirmation:jobs.length!==r.jobIds.length});}
        return key?privateCall(k,raw):text({found:false});
      }
      if(k==='retry_job'&&!targetPrivate)return text({job:await ctx.jobManager.retryJob(raw.jobId)});
      if(k==='get_outputs'&&raw.jobId&&!targetPrivate&&raw.includeImage!==undefined){
        const data=await native.getNativeOutputs(ctx.store,raw.jobId,owner,{includeImage:raw.includeImage});
        const existing=unpack(await callback('get_outputs',keep({jobId:raw.jobId,kind:raw.kind,search:raw.search,limit:raw.limit,includeImageBlocks:false}),e));
        return withImage({...data,assets:existing.assets??[]});
      }
      if(['list_jobs','list_workflows','get_outputs','ui_state','snapshot'].includes(k) && !targetPrivate)
        return merged(k,raw,e,key,scope.contextId);
      if(k==='ui_workflow_action'&&raw.action==='run'){
        const r=await callback('run_workflow',keep({workflowId:raw.workflowId,params:raw.params,batchCount:raw.batchCount,idempotencyKey:raw.idempotencyKey,mode:'async'}),e);
        if(r.isError)return r;const d=unpack(r);return text({...d,ok:true,jobs:d.jobs??(d.job?[d.job]:[])});
      }
      // Ready-only projections of old records keep their original ID and trust policy.
      if(targetPrivate && has(k)){
        let args:Obj={...raw};
        if(k==='get_workflow')args={id:raw.id??raw.workflowId,includeGraph:raw.includeGraph??raw.includePromptGraph};
        if(k==='run_workflow'){
          if((raw.batchCount??1)!==1||raw.loadArea||raw.workflowJson)throw Error('旧工作流不接受批量/原始图/共享上传路径；未提交。');
          args={workflowId:raw.workflowId,mode:raw.mode,overrides:raw.params??raw.overrides,idempotencyKey:raw.idempotencyKey,label:raw.workflowName??raw.label,timeoutMs:raw.timeoutMs??(raw.waitTimeoutSec?Math.min(raw.waitTimeoutSec*1000,110000):undefined)};
        }
        if(k==='validate_workflow')args={workflowId:raw.workflowId,overrides:raw.overrides};
        if(k==='workflow_skill'){
          if(raw.action&&raw.action!=='read')throw Error('旧工作流资料不可变；不会修改。');
          args={id:raw.id??raw.workflowId,reference:raw.reference??(raw.relPath==='SKILL.md'?undefined:raw.relPath?.replace(/^references\//,''))};
        }
        if(k==='get_job'||k==='cancel_job')args={jobId:raw.jobId};
        if(k==='watch_job')args={jobId:raw.jobId,after:raw.after,timeoutMs:raw.timeoutMs??raw.waitMs,serverInstanceId:raw.serverInstanceId};
        if(k==='wait_job')args={jobId:raw.jobId,timeoutMs:raw.timeoutMs??(raw.timeoutSec?Math.min(110000,raw.timeoutSec*1000):undefined)};
        if(k==='get_outputs')args={jobId:raw.jobId,includeImage:raw.includeImage??raw.includeImageBlocks??true};
        const r=await privateCall(k,args);if(r.isError)return r;
        const d=unpack(r);delete d.sessionKey;
        if(d.job)d.job=projectJob(d.job);
        if(k==='get_workflow')return text(projectFlow(d.workflow));
        if(k==='get_outputs'){const j=(await broker.call('get_job',{sessionKey:key,jobId:raw.jobId},e.signal)).job;d.assets=projectAssets(j);}
        const reply=text(d);reply.content.push(...r.content.filter(x=>x.type!=='text'));return reply;
      }
      if(k==='get_settings')return text({settings:ctx.store.getSettings(),linkedLegacy:!!key});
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
    });
  }
  function withImage(d:Obj){const {_image,...out}=d;const r=text(out);if(_image)r.content.push({type:'image',..._image} as any);return r;}
  async function merged(k:string,a:Obj,e:Extra,key:string|undefined,scopeId:string):Promise<CallToolResult>{
    const {afterRevision,watchMs,...rest}=a;
    const app=k==='ui_state'||k==='snapshot', nativeName=app?'ui_state':k;
    const isJobs=k==='list_jobs',isFlows=k==='list_workflows',isOutputs=k==='get_outputs';
    const nativeArgs=app?keep({jobLimit:rest.jobLimit,assetLimit:rest.assetLimit,includePreviews:rest.includePreviews}):
      isFlows?keep({category:a.category,search:a.search??a.query,tag:a.tag,includeComfyUserData:a.includeComfyUserData}):
      isJobs?keep({status:a.status,currentConversationOnly:a.currentConversationOnly,limit:a.limit}):isOutputs?keep({jobId:a.jobId,kind:a.kind,search:a.search,limit:a.limit,includeImageBlocks:a.includeImage??a.includeImageBlocks}):rest;
    const guardSnapshot=()=>key?broker.call('snapshot',{sessionKey:key},e.signal):Promise.resolve(undefined);
    let old=await guardSnapshot();
    function nativeStamp(){try{const s=fs.statSync(ctx.store.paths.storeFile,{bigint:true});return [s.ino,s.mtimeNs,s.size].join(':');}catch{return '';}}
    const hash=(prev:Obj|undefined)=>createHash('sha256').update([instance,scopeId,!!key,nativeStamp(),JSON.stringify(ctx.ws.getStatus()),prev?.serverInstanceId,prev?.revision].join('|')).digest('hex');
    if (app&&afterRevision&&watchMs&&afterRevision===hash(old)){
      const before=old;
      await waitForStudioChange({previousRevision:afterRevision,watchMs,signal:e.signal,
        readRevision:async()=>hash(old),onNativeChange:wake=>{
          const watcher=fs.watch(ctx.store.paths.dataDir,{persistent:false},(_event,file)=>{if(!file||String(file)==='store.json')wake();});
          const events=['open','close','status'];events.forEach(n=>ctx.ws.on(n,wake));ctx.jobManager.on('job_updated',wake);
          return ()=>{watcher.close();ctx.jobManager.off('job_updated',wake);events.forEach(n=>ctx.ws.off(n,wake));};
        }, watchGuarded:key?async(signal)=>{old=await broker.call('watch_job',{sessionKey:key,after:before?.revision,serverInstanceId:before?.serverInstanceId,timeoutMs:watchMs},signal);}:undefined});
      old=await guardSnapshot();
    }
    const rev=hash(old),base=await callback(nativeName,nativeArgs,e);if(base.isError)return base;
    const s=unpack(base);let allOld:Obj[]=old?.jobs??[];
    if(isJobs&&key){
      const stateMap:Obj={completed:'succeeded',canceled:'cancelled',unresolved:'unknown',failed:'failed',running:'running'};
      const oldList=await broker.call('list_jobs',keep({sessionKey:key,status:a.status?stateMap[a.status]:undefined,limit:Math.min(250,a.limit??100)}),e.signal);
      allOld=oldList.jobs;
    }
    // Respect the authorized workspace's hidden output index; never fabricate a media row.
    const rows=allOld.map(projectJob),assets=allOld.flatMap(projectAssets);
    if(app||isJobs){
      const list=rows.filter(j=>!a.status||a.status===j.status);
      if(!(a.currentConversationOnly&&!contexts.trustedConversationId(e))){
        s.jobs=[...(s.jobs??[]),...list].sort((u,v)=>String(v.createdAt).localeCompare(String(u.createdAt))).slice(0,a.limit??a.jobLimit??(app?30:20));
      }
      if(isJobs)s.total=s.jobs.length;
    }
    if((app||isFlows)&&key){
      const offset=a.offset??0, max=500;
      const oldflows:Obj[]=[];
      for(let page=0;page<max;page+=250){
        const f=await broker.call('list_workflows',keep({sessionKey:key,query:a.query??a.search,tag:a.tag,category:a.category,offset:page,limit:250}),e.signal);
        oldflows.push(...f.workflows);if(oldflows.length>=f.total)break;
      }
      const nativeIds=new Set((s.workflows??[]).map((x:Obj)=>x.id));
      const publicFlows=oldflows.filter(f=>!nativeIds.has(f.id)).map(projectFlow);
      s.workflows=[...(s.workflows??[]),...publicFlows];
      if(isFlows){s.total=s.workflows.length;s.offset=offset;s.workflows=s.workflows.slice(offset,a.limit===undefined?undefined:offset+a.limit);}
    }
    if(isFlows&&!key){s.total=s.workflows.length;s.offset=a.offset??0;s.workflows=s.workflows.slice(s.offset,a.limit===undefined?undefined:s.offset+a.limit);}
    if(app||isOutputs){
      const filtered=assets.filter(x=>(!a.kind||x.kind===a.kind)&&(!a.search||JSON.stringify([x.filename,x.workflowName]).toLowerCase().includes(String(a.search).toLowerCase()))&&(!a.jobId||x.jobId===a.jobId));
      s.assets=[...(s.assets??[]),...filtered].sort((u,v)=>String(v.createdAt).localeCompare(String(u.createdAt))).slice(0,a.limit??a.assetLimit??(app?60:12));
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
