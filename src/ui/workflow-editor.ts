import { useEffect, useRef, useState } from "preact/hooks";
import type { WorkflowParamSpec } from "../shared/types.js";
import { callServerJson, ServerToolError, type createStudioApp } from "./rpc.js";
import { workflowRevision, workflowRevisionRefusal } from "./workflow-revision.js";

export type EditorParameter = WorkflowParamSpec & {
  editable?: boolean;
  choiceCount?: number;
  hasChoices?: boolean;
  omittedValues?: ("currentValue" | "defaultValue")[];
};

/** Archived values are evidence from a previous run, not defaults for the
 * current template. Only offer values that still fit a current editable key. */
export function archivedValueFits(parameter:EditorParameter,value:unknown,guarded=false):boolean {
  if(parameter.editable===false)return false;
  if(!guarded && parameter.kind==='seed' && typeof value==='string')return /^(?:[0-9]{1,20}|-1|random)$/.test(value);
  if(parameter.valueType==='string')return typeof value==='string';
  if(parameter.valueType==='boolean')return typeof value==='boolean';
  if(typeof value!=='number' && (typeof value!=='string'||!value.trim()))return false;
  const n=Number(value);
  return Number.isFinite(n) && (parameter.valueType!=='integer'||Number.isSafeInteger(n)) &&
    (parameter.min===undefined||n>=parameter.min) && (parameter.max===undefined||n<=parameter.max);
}
type Page<T> = { total: number; offset: number; limit: number; nextOffset?: number; items: T[] };
export type EditorOutput = { id: string; title: string };
type EditorIdentity = { id: string; revision: string; scope: number };
type Kind = "parameters" | "choices" | "outputs" | "value";
type View = { kind: Kind; offset?:number; limit?:number; key?:string; search?:string; live?:boolean; revision?:string; exactKeys?:string[] };
type EditorReply = {
  id: string; updatedAt: string;
  parameterPage?: Page<EditorParameter>;
  choicePage?: Page<string> & { key: string; revision: string; omittedCount: number; source: "live" | "saved" | "unavailable" };
  outputPage?: Page<EditorOutput> & { catalogState: "available" | "unavailable"; revision: string };
  value?: { key: string; currentValue?: unknown; defaultValue?: unknown; omittedValues?: EditorParameter["omittedValues"] };
  parameter?: EditorParameter;
  topology?: Record<string,unknown>[];
};
type Cursor = { offset: number; trail: number[] };
const FIRST: Cursor = {offset:0,trail:[]};
const advance = (now:Cursor, offset:number): Cursor => ({offset,trail:[...now.trail,now.offset]});
const back = (now:Cursor): Cursor => ({offset:now.trail.at(-1)??0,trail:now.trail.slice(0,-1)});
function next(page:Page<unknown>|undefined){
  return page && Number.isSafeInteger(page.nextOffset) && page.nextOffset!>page.offset && page.nextOffset!<page.total ? page.nextOffset : undefined;
}
function validPage<T=unknown>(page:Page<T>|undefined,offset:number,limit:number):page is Page<T>{
  return !!page && page.offset===offset && Number.isSafeInteger(page.total) && page.total>=0 &&
    Array.isArray(page.items) && page.items.length<=limit;
}

/** Only one workflow page and one auxiliary window are held. Draft values
 * and exact IDs are owned by Studio and survive a page/search change. */
export function useWorkflowEditor(
  app: ReturnType<typeof createStudioApp>|null,
  target: EditorIdentity|undefined,
  visible:boolean,
  deviceVisit:number,
  onRevisionChange: (id:string, revision:string)=>void,
) {
  const identity=target ? JSON.stringify([target.id,target.revision,target.scope]) : "";
  const keyRef=useRef(identity);keyRef.current=identity;
  const changed=useRef(onRevisionChange);changed.current=onRevisionChange;
  const [filters,setFilters]=useState<{identity:string;search:string;cursor:Cursor}|null>(null);
  const search=filters?.identity===identity ? filters.search : "";
  const cursor=filters?.identity===identity ? filters.cursor : FIRST;
  const [reload,setReload]=useState(0);
  const pageKey=JSON.stringify([identity,search,cursor.offset,reload]);
  const [pageState,setPageState]=useState<{key:string;page?:Page<EditorParameter>;error?:string}|null>(null);
  const primary = pageState?.key===pageKey ? pageState : undefined;
  const page = primary?.page;
  const nextWindow=useRef(0);
  const [aux,setAux]=useState<{identity:string;kind:"choices"|"outputs"; key?:string;cursor:Cursor;live?:boolean;
    enumRevision?:string;stamp:number;deviceVisit?:number}|null>(null);
  // Saved-choice pages survive a device change. A live-choice/output
  // continuation, including a late reply, cannot populate another visit.
  const window=aux?.identity===identity && (aux.deviceVisit===undefined || aux.deviceVisit===deviceVisit) ? aux : null;
  const windowKey=window ? JSON.stringify(window) : "";
  const [auxResult,setAuxResult]=useState<{key:string; data?:EditorReply; error?:string}|null>(null);
  const pane=auxResult?.key===windowKey ? auxResult : undefined;

  const read = async (query:View,signal?:AbortSignal):Promise<EditorReply>=>{
    if(!app || !target || !identity)throw Error("未取得可用于分页编辑的模板版本。");
    const result=await callServerJson<EditorReply>(app,"comfyui_ui_workflow_action",{
      action:"read_editor",workflowId:target.id,expectedWorkflowUpdatedAt:target.revision,editorView:query,
    },signal).catch((error:unknown)=>{
      if(!signal?.aborted && keyRef.current===identity && error instanceof ServerToolError &&
        workflowRevisionRefusal(error.data,target.id,target.revision)){
        changed.current(target.id,target.revision);
      }
      throw error;
    });
    if(signal?.aborted || keyRef.current!==identity)throw Error("编辑器已切换；未使用旧页面。");
    const observed=workflowRevision(result?.updatedAt);
    if(result?.id===target.id && observed && observed!==target.revision)changed.current(target.id,target.revision);
    if(result?.id!==target.id || observed!==target.revision)throw Error("未取得与当前模板版本一致的编辑页。");
    return result;
  };
  const current = () => keyRef.current===identity;
  useEffect(()=>{
    if(!identity || !app || !visible)return;
    const abort=new AbortController();
    const timer=setTimeout(()=>{
      void read({kind:"parameters",limit:16,offset:cursor.offset,...(search.trim()?{search:search.trim()}:{})},abort.signal)
        .then(result=>{
          if(!validPage(result.parameterPage,cursor.offset,16))throw Error("服务没有返回可核实的参数页。");
          if(!abort.signal.aborted)setPageState({key:pageKey,page:result.parameterPage});
        })
        .catch(error=>{if(!abort.signal.aborted)setPageState({key:pageKey,error:error instanceof Error?error.message:String(error)});});
    },search?160:0);
    return()=>{clearTimeout(timer);abort.abort();};
  },[pageKey,app,visible]);
  useEffect(()=>{
    if(!window || !windowKey || !app || !visible)return;
    const abort=new AbortController(), limit=window.kind==="choices"?24:32;
    void read({kind:window.kind,offset:window.cursor.offset,limit,
      ...(window.kind==="choices"?{key:window.key,live:window.live}:{}),
      ...(window.enumRevision?{revision:window.enumRevision}:{}),
    },abort.signal).then(result=>{
      const data=window.kind==="choices"?result.choicePage:result.outputPage;
      if(!validPage<unknown>(data,window.cursor.offset,limit) || typeof data?.revision!=="string" ||
        window.enumRevision!==undefined && data.revision!==window.enumRevision ||
        window.kind==="choices" && result.choicePage?.key!==window.key)throw Error("服务没有返回可核实的选择页。");
      if(!abort.signal.aborted)setAuxResult({key:windowKey,data:result});
    }).catch(error=>{if(!abort.signal.aborted)setAuxResult({key:windowKey,error:error instanceof Error?error.message:String(error)});});
    return()=>abort.abort();
  },[windowKey,app,visible]);

  const searchParams=(value:string)=>{setFilters({identity,search:value.slice(0,160),cursor:FIRST});if(window?.kind==="choices")setAux(null);};
  const pageParams=(direction:"next"|"previous")=>{
    const offset=next(page);
    if(direction==="next" && offset===undefined || direction==="previous" && !cursor.trail.length)return;
    setFilters({identity,search,cursor:direction==="next"?advance(cursor,offset!):back(cursor)});
    if(window?.kind==="choices")setAux(null);
  };
  const windowData=pane?.data?.choicePage??pane?.data?.outputPage;
  const pageWindow=(direction:"next"|"previous")=>{
    if(!window || !windowData)return;
    const offset=next(windowData);
    if(direction==="next" && offset===undefined || direction==="previous" && !window.cursor.trail.length)return;
    setAux({...window,cursor:direction==="next"?advance(window.cursor,offset!):back(window.cursor),
      enumRevision:windowData.revision});
  };
  return {
    identity, read, current, page, pageError:primary?.error, search, searchParams, pageParams,
    paramNext:next(page)!==undefined,paramPrevious:cursor.trail.length>0,
    reload:()=>setReload(r=>r+1),
    window, windowLoading:!!window && !pane, windowError:pane?.error,
    choices:pane?.data?.choicePage, outputs:pane?.data?.outputPage,
    windowNext:next(windowData)!==undefined,windowPrevious:!!window?.cursor.trail.length,
    pageWindow,
    showChoices:(key:string,live:boolean)=>{setAux({identity,kind:"choices",key,cursor:FIRST,live,stamp:++nextWindow.current,...(live?{deviceVisit}:{})});},
    showOutputs:()=>{setAux({identity,kind:"outputs",cursor:FIRST,stamp:++nextWindow.current,deviceVisit});},
    closeWindow:()=>setAux(null),
  };
}
