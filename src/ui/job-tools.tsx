// The original Studio and inline card share the same rerun/recovery control.
// A transport error is not evidence that a GPU submission failed.
import {useEffect,useRef,useState} from 'preact/hooks';
import type {ComfyJob,AssetRecord,UiLanguage} from '../shared/types.js';
import {callServerJson,type createStudioApp} from './rpc.js';
import {t,formatDuration} from './i18n.js';
type App=ReturnType<typeof createStudioApp>;
type RetryStage='ready'|'confirm'|'pending'|'unknown'|'unrecorded';
export type RetryLedger=Map<string,{key:string}>;
export function RetryJob({app,id,lang='zh-CN',onSuccess,ledger}:{app:App|null;id:string;ledger:RetryLedger;lang?:UiLanguage;onSuccess:(job:{id:string})=>void}){
  const [stage,setStage]=useState<RetryStage>(()=>ledger.has(id)?'unknown':'ready'),[error,setError]=useState('');
  const intent=useRef(ledger.get(id)?.key||''),busy=useRef(false),alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  const en=lang==='en';
  const request=async(lookup=false)=>{
    if(!app||busy.current||!intent.current)return;const key=intent.current;ledger.set(id,{key});busy.current=true;setStage('pending');setError('');
    try {
      const r=await callServerJson<any>(app,lookup?'comfyui_find_submission':'comfyui_ui_job_action',
        lookup?{idempotencyKey:intent.current}:{action:'retry',jobId:id,idempotencyKey:intent.current});
      const job=r.job?.id?r.job:lookup&&r.jobIds?.[0]?{id:r.jobIds[0]}:null;
      if(job){if(ledger.get(id)?.key===key)ledger.delete(id);if(alive.current){intent.current='';setStage('ready');onSuccess(job);}return;}
      if(!alive.current)return;
      if(lookup && r.found===false){setStage('unrecorded');return;}
      throw Error(en?'No confirmed job ID.':'没有可确认的任务 ID。');
    }catch(e){if(alive.current){setError(e instanceof Error?e.message:String(e));setStage('unknown');}}
    finally{busy.current=false;}
  };
  if(stage==='ready')return <button class="btn sm" onClick={()=>{intent.current||=crypto.randomUUID();setStage('confirm');}}>{t(lang,'retry')}</button>;
  if(stage==='confirm')return <span role="group"><span>{en?'Create another GPU job? ':'这会创建一个新的 GPU 任务。'}</span>
    <button class="btn sm" onClick={()=>setStage('ready')}>{t(lang,'goBack')}</button>
    <button class="btn sm" onClick={()=>void request()}>{en?'Confirm rerun':'确认重新运行'}</button></span>;
  return <div role="status"><small>{en?'Rerun intent: ':'重新运行的提交键：'}<code>{intent.current}</code> {error}</small>
    <button class="btn sm" disabled={stage==='pending'} onClick={()=>void request(true)}>{en?'Find original rerun':'找回原重新运行任务'}</button>
    {stage==='unrecorded' && <button class="btn sm" onClick={()=>setStage('confirm')}>{en?'I checked the queue; allow the same key again':'我已核实未入队，允许使用原键重试'}</button>}</div>;
}
type JobResponse={job:ComfyJob;notificationDelivery?:string};
type DetailProps={app:App;id:string;summary?:ComfyJob;lang:UiLanguage;onClose:()=>void;onAsset:(a:AssetRecord)=>void};
export function JobDetails({app,id,summary,lang,onClose,onAsset}:DetailProps){
  const [reply,setReply]=useState<JobResponse|null>(null),[assets,setAssets]=useState<AssetRecord[]>([]),[error,setError]=useState(''),[revision,setRevision]=useState(0),[n,setN]=useState(30);
  const close=useRef<HTMLButtonElement>(null);
  useEffect(()=>{close.current?.focus();},[]);
  useEffect(()=>{
    const ac=new AbortController();setError('');
    void (async()=>{
      const r=await callServerJson<JobResponse>(app,'comfyui_get_job',{jobId:id},ac.signal);
      if(r.job?.id!==id)throw Error('返回任务与所选任务不符。');
      if(ac.signal.aborted)return;setReply(r);
      if(r.job.status==='completed' || r.job.outputs?.length){
        const x=await callServerJson<{jobId?:string;assets?:AssetRecord[]}>(app,'comfyui_get_outputs',{jobId:id,includeImage:false,limit:50},ac.signal);
        if(!ac.signal.aborted && (!x.jobId||x.jobId===id))setAssets((x.assets??[]).filter(a=>a.jobId===id));
      }
    })().catch(e=>{if(!ac.signal.aborted)setError(e.message||String(e));});
    return()=>ac.abort();
  },[app,id,revision,summary?.status==='completed',summary?.status==='failed',summary?.status==='canceled']);
  const job=summary??reply?.job,show=lang==='en',p=job?.progress;
  const all=new Map<string,AssetRecord>();
  for(const o of reply?.job.outputs??[])if(o.id)all.set(o.id,{...o,jobId:id,promptId:reply!.job.promptId,workflowName:reply!.job.workflowName,workflowId:reply!.job.workflowId});
  for(const a of assets)all.set(a.id,a);
  const evidence=summary?.notificationDelivery??reply?.job.notificationDelivery;
  const projected:Record<string,string>={attempted:'claimed',accepted:'accepted-by-agentapi',unknown:'failed-or-uncertain',not_sent:'not-sent'};
  const outcome=evidence?projected[evidence.status]:reply?.notificationDelivery||'none';
  const messages:Record<string,[string,string]>={'not-sent':['未发送（未获授权或本机投递不可用）','Not sent (authorization or local delivery unavailable)'],'claimed':['已登记发送意图；投递尚未核实','Delivery intent recorded; not confirmed'],'accepted-by-agentapi':['宿主已接受；不代表 Agent 已继续执行','Host accepted; agent continuation not proven'],'failed-or-uncertain':['投递失败或未能确认，不自动重发','Delivery failed or uncertain; no automatic resend']};
  return <div class="modal-backdrop" onClick={onClose}><section class="modal-card" role="dialog" aria-modal="true" aria-label={show?'Job details':'任务详情'} onClick={e=>e.stopPropagation()} onKeyDown={e=>{if(e.key==='Escape')onClose();}}>
    <header class="row"><strong>{job?.workflowName||id}</strong><button ref={close} class="btn sm" onClick={onClose}>{show?'Close':'关闭任务详情'}</button></header>
    <p class="mono">{id}</p>{error && <p role="status">{error}</p>}
    {job && <><p>{t(lang,job.status)} · {p?.label}</p>{job.status==='running' && !!p?.maxSteps && <p><progress max={p.maxSteps} value={p.step??0}/> {p.step}/{p.maxSteps} {show?'steps (this node)':'步（当前节点）'}</p>}
      <p>{p?.currentNodeType||p?.currentNodeTitle||p?.currentNodeId} {job.durationMs!==undefined?formatDuration(job.durationMs):''}</p>
      <p class="muted">{[job.createdAt,job.startedAt,job.completedAt].filter(Boolean).join(' · ')}</p>
      {(reply?.job.paramsUsed||summary?.paramsUsed) && <details><summary>{show?'Submitted parameters':'本次提交的参数'}</summary><pre>{JSON.stringify(reply?.job.paramsUsed??summary?.paramsUsed,null,2).slice(0,16000)}</pre></details>}
      {job.error && <p>{job.error.message}</p>}
      <p>{show?'Notification: ':'完成通知：'}{messages[outcome]?.[show?1:0] || (show?'No confirmed delivery record':'没有可核实的投递记录')}</p>
      <button class="btn sm" onClick={()=>setRevision(x=>x+1)}>{show?'Refresh outputs and delivery status':'重新读取输出及投递状态'}</button>
      <div class="detail-outputs">{[...all.values()].slice(0,n).map(a=><button key={a.id} class="btn sm" onClick={()=>onAsset(a)}>{show?'View ':'查看 '}{a.filename}</button>)}</div>
      {all.size>n&&<button class="btn sm" onClick={()=>setN(x=>x+30)}>{show?'Show more outputs':'显示更多输出'}</button>}
    </>}
    </section></div>;
}
