import { useEffect, useRef, useState } from "preact/hooks";
import type { UiLanguage } from "../shared/types.js";
import { t } from "./i18n.js";
import { callServerJson, type createStudioApp } from "./rpc.js";

type QueueEntry = {
  promptId: string;
  knownJobId?: string;
  workflowName?: string;
  queueNumber?: number;
  nodeCount?: number;
  statusStr?: string;
  outputsCount?: number;
  attachReceipt?: string;
};
type QueueSnapshot = {
  running: QueueEntry[]; pending: QueueEntry[]; history?: QueueEntry[];
  runningCount?: number; pendingCount?: number; historyUnavailable?: boolean;
  receivedAt: number;
  deviceVerified: boolean;
};
type Drawer = { identity:string; busy?:boolean; error?:string; snapshot?:QueueSnapshot };
const idOk=(id:unknown): id is string=>typeof id==="string"&&id.length>0&&id.length<=128;
const count=(n:unknown): n is number=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=0;
export const isQueueAttachReceipt=(value:unknown):value is string=>typeof value==="string"&&/^qar1\.[a-f0-9]{64}$/.test(value);
export type QueueAttachSelection = {
  promptId:string;
  attachReceipt:string;
  /** Whether this is still the exact displayed snapshot. This is not a server capability. */
  current:()=>boolean;
  invalidate:()=>void;
};
function endpointKey(raw:string|undefined) {
  if(!raw?.trim())return undefined;
  const value=raw.trim();
  try{
    const u=new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value)?value:`http://${value}`);
    if((u.protocol!=="http:" && u.protocol!=="https:") || u.username || u.password || u.search || u.hash)return;
    return u.origin+u.pathname.replace(/\/+$/,"");
  }catch{return undefined;}
}
function rows(value: unknown, max:number): QueueEntry[] {
  if(!Array.isArray(value))throw Error("设备未返回可核实的队列列表。");
  return value.slice(0,max).filter((row):row is QueueEntry=>!!row && typeof row==="object" && idOk(row.promptId));
}

function queueSnapshot(input: unknown, endpoint: string|undefined): QueueSnapshot {
  if(!input || typeof input!=="object")throw Error("设备未返回可核实的队列快照。");
  const result=input as Record<string,unknown>;
  const reported=typeof result.url==="string" ? endpointKey(result.url) : undefined;
  if(reported && endpoint && reported!==endpoint)throw Error("设备已切换；未展示其他设备的队列。请刷新 Studio 后重新读取。");
  const running=rows(result.running,20),pending=rows(result.pending,100);
  return {
    running,pending,
    ...(count(result.runningCount)&&Array.isArray(result.running)&&result.runningCount>=result.running.length ? {runningCount:result.runningCount}:{}),
    ...(count(result.pendingCount)&&Array.isArray(result.pending)&&result.pendingCount>=result.pending.length ? {pendingCount:result.pendingCount}:{}),
    ...(result.historyUnavailable===true ? {historyUnavailable:true} : Array.isArray(result.history) ? {history:rows(result.history,12)} : {}),
    receivedAt:Date.now(),
    deviceVerified:!!reported && !!endpoint && reported===endpoint,
  };
}

/** User-read local snapshot, not a second polling loop. Ignore every late
 * reply after close, source/scope change, or tab navigation. */
export function useDeviceQueuePeek({
  app, endpoint, scope, visible,
}:{
  app:ReturnType<typeof createStudioApp>|null;
  endpoint:string|undefined;
  scope:string;
  visible:boolean;
}) {
  const expected=endpointKey(endpoint),source=JSON.stringify([expected,scope,visible]);
  const selection=useRef({source,version:0});
  if(selection.current.source!==source)selection.current={source,version:selection.current.version+1};
  const identity=JSON.stringify([source,selection.current.version]);
  const current=useRef({identity,visible});
  current.current={identity,visible};
  const [drawer,setDrawer]=useState<Drawer|null>(null);
  const flight=useRef<AbortController|null>(null);
  const actionable=useRef<QueueSnapshot|null>(null);
  const retire=()=>{
    actionable.current=null;
    flight.current?.abort();
    flight.current=null;
  };
  const close=()=>{retire();setDrawer(null);};
  useEffect(()=>{
    if(!visible)close();
    return retire;
  },[app,identity,visible]);

  const read=()=>{
    if(!app || !visible)return;
    retire();
    const ac=new AbortController();
    flight.current=ac;
    setDrawer({identity,busy:true});
    const fresh=()=>flight.current===ac&&!ac.signal.aborted&&current.current.identity===identity&&current.current.visible;
    void callServerJson<unknown>(app,"comfyui_get_queue",{includeHistory:true,historyLimit:12},ac.signal)
      .then(result=>{
        if(fresh()){
          const snapshot=queueSnapshot(result,expected);
          actionable.current=snapshot;
          setDrawer({identity,snapshot});
        }
      })
      .catch(error=>{
        if(fresh())setDrawer({identity,error:error instanceof Error?error.message:String(error)});
      })
      .finally(()=>{if(flight.current===ac)flight.current=null;});
  };
  const invalidate=()=>{
    retire();
    setDrawer(old=>old?{identity:""}:null);
  };
  const open=visible && drawer!==null;
  const local=drawer?.identity===identity ? drawer : undefined;
  return {
    open, stale:open&&!local, busy:!!local?.busy, error:local?.error, snapshot:local?.snapshot,
    read, close, invalidate,
    activate:(snapshot:QueueSnapshot,fn:(lease:Pick<QueueAttachSelection,"current"|"invalidate">)=>void)=>{
      const eligible=()=>current.current.visible && current.current.identity===identity && actionable.current===snapshot && snapshot.deviceVerified;
      if(eligible())fn({current:eligible,invalidate:()=>{if(eligible())invalidate();}});
    },
  };
}

export function DeviceQueueDrawer({peek,lang,onJob,onAttach,attachBusy}:{
  peek:ReturnType<typeof useDeviceQueuePeek>;
  lang:UiLanguage;
  onJob:(id:string)=>void;
  onAttach:(selection:QueueAttachSelection)=>void;
  attachBusy:boolean;
}){
  if(!peek.open)return null;
  const en=lang==="en";
  const s=peek.snapshot;
  const missingReceipt=en?"Some entries have no device-bound receipt. Refresh the snapshot before attaching or importing them."
    :"部分条目没有设备绑定回执，不能从此处接管或导入。请重新读取快照。";
  const attach=(row:QueueEntry)=>{
    const receipt=row.attachReceipt;
    if(!s || attachBusy || !isQueueAttachReceipt(receipt))return;
    peek.activate(s,lease=>onAttach({promptId:row.promptId,attachReceipt:receipt,...lease}));
  };
  return (
    <section class="peek-drawer" aria-label={t(lang,"peekQueue")}>
      <div class="row" style={{marginBottom:"6px"}}>
        <strong>{t(lang,"peekQueue")}</strong>
        <div class="toolbar-group">
          <button class="btn sm" disabled={peek.busy} onClick={peek.read}>{en?"Refresh snapshot":"刷新设备快照"}</button>
          <button class="btn ghost sm icon-only" aria-label={en?"Close device queue":"关闭设备队列"} onClick={peek.close}>✕</button>
        </div>
      </div>
      {peek.busy && <p role="status">{en?"Reading device queue…":"正在读取设备队列…"}</p>}
      {peek.stale && <p role="status">{en?"The previous snapshot is no longer current. Read a new one to inspect or attach jobs.":"原快照已失效。请重新读取，再查看或接管任务。"}</p>}
      {peek.error && <p role="status">{peek.error}</p>}
      {s && (
        <>
          <div class="row">
            <span class="pill running">{en?"Running":"运行中"} {s.runningCount??"—"}</span>
            <span class="pill queued">{en?"Pending":"等待中"} {s.pendingCount??"—"}</span>
            <span class="muted">{en?"Read at ":"读取于 "}{new Date(s.receivedAt).toLocaleTimeString(en?"en":"zh-CN")}{en?" · not live":" · 非实时"}</span>
          </div>
          {!s.deviceVerified && <p role="status">{en?"The service did not identify this device. Queue actions are unavailable.":"未核实快照所属设备，不能从此处接管或导入。"}</p>}
          {s.deviceVerified && [...s.running,...s.pending,...(s.history??[])].some(row=>!idOk(row.knownJobId)&&!isQueueAttachReceipt(row.attachReceipt)) && (
            <p role="status">{missingReceipt}</p>
          )}
          {((s.runningCount??0)>s.running.length || (s.pendingCount??0)>s.pending.length) && (
            <p class="muted">{en
              ? `Showing a bounded sample: ${s.running.length} running and ${s.pending.length} pending entries.`
              : `列表只显示有界样本：运行中 ${s.running.length} 项，等待中 ${s.pending.length} 项。`}</p>
          )}
          {!s.running.length && !s.pending.length && (
            <p class="muted">{s.runningCount===0 && s.pendingCount===0
              ? (en?"No running or pending jobs were observed at read time.":"读取时未看到运行中或等待中的任务。")
              : (en?"No queue rows were returned in this snapshot.":"此快照未返回可显示的队列条目。")}</p>
          )}
          {(["running","pending"] as const).flatMap(kind=>s[kind].map((item,index)=>(
            <div key={kind+":"+item.promptId+":"+index} class="peek-item">
              <div style={{display:"flex",alignItems:"center",gap:"7px",minWidth:0}}>
                <span class={`pill ${kind==="running"?"running":"queued"}`}>{kind==="running"
                  ? (en?"Running":"运行中"):(en?"Pending":"等待中")}</span>
                <span class="mono" style={{overflow:"hidden",textOverflow:"ellipsis"}}>
                  {count(item.queueNumber)?`#${item.queueNumber} · `:""}{item.promptId.slice(0,14)}
                  {count(item.nodeCount)?` (${item.nodeCount} ${en?"nodes":"节点"})`:""}
                </span>
              </div>
              {idOk(item.knownJobId)
                ? <button class="btn sm" disabled={!s.deviceVerified} onClick={()=>peek.activate(s,()=>onJob(item.knownJobId!))}>
                    {typeof item.workflowName==="string" ? item.workflowName : item.knownJobId}
                  </button>
                : <button class="btn primary sm" disabled={!s.deviceVerified || attachBusy || !isQueueAttachReceipt(item.attachReceipt)} onClick={()=>attach(item)}>
                    {en?"Attach":"接管"}
                  </button>}
            </div>
          )))}
          {s.historyUnavailable ? <p role="status">{en?"Recent history could not be read. This does not mean it is empty.":"未能读取最近历史，不代表历史为空。"}</p>
            : s.history?.length===0 ? <p class="muted">{en?"No entries in the recent history window.":"最近历史窗口内没有条目。"}</p>
            : !s.history ? <p class="muted">{en?"No recent history evidence was returned.":"未返回最近历史的核实结果。"}</p>
            : (
              <details style={{marginTop:"8px",fontSize:"11.5px"}}>
                <summary class="muted">{en?"Recent history":"最近历史"} ({s.history.length})</summary>
                {s.history.map((h,i)=>(
                  <div key={h.promptId+":"+i} class="peek-item">
                    <span class="mono">{h.promptId.slice(0,14)} · {typeof h.statusStr==="string"?h.statusStr:"?"}
                      {count(h.outputsCount)?` (${h.outputsCount} ${en?"outputs":"输出"})`:""}</span>
                    {idOk(h.knownJobId)
                      ? <button class="btn sm" disabled={!s.deviceVerified} onClick={()=>peek.activate(s,()=>onJob(h.knownJobId!))}>
                          {en?"Open job":"查看任务"}
                        </button>
                      : <button class="btn sm" disabled={!s.deviceVerified || attachBusy || !isQueueAttachReceipt(h.attachReceipt)} onClick={()=>attach(h)}>
                          {en?"Import":"导入结果"}
                        </button>}
                  </div>
                ))}
              </details>
            )}
        </>
      )}
    </section>
  );
}
