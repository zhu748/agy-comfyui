import { useEffect, useRef, useState } from "preact/hooks";
import type { JobStatus, UiLanguage } from "../shared/types.js";
import { callServerJson, ServerToolError, type createStudioApp } from "./rpc.js";

type Completeness = "complete" | "truncated" | "unknown_legacy";
type Preview = {
  nodeId:string; nodeTitle?:string; text:string; completeness?:Completeness; previewOnly?:boolean; conflictingSnapshot?:boolean;
};
type TextNode = {
  nodeId:string; storedUnits:number; sourceUnits?:number; completeness:Completeness; revision:string; conflictingSnapshot?:boolean;
};
type Catalog = {
  kind:"catalog"; unit:"utf16"; revision:string; source:"local_records";
  state:"available"|"unknown"|"archived"|"empty";
  retentionStatus?:"unknown"|"known_evictions"|"no_known_evictions"|"archived";
  catalogEvidence?:"authoritative_terminal_history"|"retained_partial"|"unknown";
  offset:number; total:number; limit:number; nextOffset?:number; items:TextNode[];
};
type Chunk = Omit<Catalog,"kind"|"total"|"limit"|"items"> & TextNode & {kind:"chunk";text:string};
type TextReply = {jobId:string;status:JobStatus;textView?:Catalog|Chunk};

const PAGE_SIZE=2048;
const INDEX_SIZE=8;
const revisionOk=(value:unknown):value is string=>typeof value==="string" && /^[a-f0-9]{64}$/.test(value);
const integer=(value:unknown): value is number=>typeof value==="number" && Number.isSafeInteger(value) && value>=0;
const completenessOk=(value:unknown):value is Completeness=>["complete","truncated","unknown_legacy"].includes(value as Completeness);
const nonEmpty=(v:unknown):v is string=>typeof v==="string"&&v.length>0&&v.length<=240;

function storedEvidence(value: Completeness|undefined, en:boolean) {
  if(value==="complete")return en?"The local record retained this text in full.":"此文本在本地记录中完整保存。";
  if(value==="truncated")return en?"Only a prefix was retained locally. The rest is not stored.":"本地仅保存了前缀，余下内容未保存。";
  return en?"Text completeness is not recorded. Do not rely on it as the full output.":"没有完整性记录，不能把这些文字视为全文。";
}

function conflictEvidence(en:boolean) {
  return en
    ?"The retained text disagrees with the final device record. Do not treat it as the final output."
    :"保留文字与设备最终记录不一致，不能把它当作最终输出。";
}

function stateEvidence(current:JobStatus, observed:JobStatus|undefined, en:boolean) {
  if(current==="unresolved" || observed==="unresolved")return en
    ?"Final completion was not verified. The text is only a stored observation."
    :"任务完成尚未核实；这里只显示已保存的文字记录。";
  if(current!=="completed" || observed!==undefined && observed!=="completed")return en
    ?"This text alone does not establish successful completion."
    :"这些文字不能证明任务已成功完成。";
  return "";
}

function boundedText(text:string,max:number) {
  const prefix=text.slice(0,max);
  return /[\ud800-\udbff]$/.test(prefix) ? prefix.slice(0,-1) : prefix;
}

function LocalText({text,lang}:{text:string;lang:UiLanguage}){
  const [offset,setOffset]=useState(0);
  const content=boundedText(text.slice(offset),PAGE_SIZE);
  const [earlier,setEarlier]=useState<number[]>([]);
  const en=lang==="en";
  return (
    <div>
      <pre class="job-text-plain">{content}</pre>
      <div class="toolbar-group">
        <button class="btn sm" disabled={!earlier.length} onClick={()=>{
          setOffset(earlier.at(-1)??0);setEarlier(old=>old.slice(0,-1));
        }}>{en?"Previous text page":"上一页文字"}</button>
        <button class="btn sm" disabled={offset+content.length>=text.length} onClick={()=>{
          setEarlier(old=>[...old,offset]);setOffset(offset+content.length);
        }}>{en?"Next text page":"下一页文字"}</button>
      </div>
    </div>
  );
}

export function JobTextPreviews({items,status,lang="zh-CN",maxItems=3,maxUnits=240,legacyPages=false,onCopied}:{
  items?:readonly Preview[];status:JobStatus;lang?:UiLanguage;maxItems?:number;maxUnits?:number;legacyPages?:boolean;
  onCopied?:(message:string)=>void;
}) {
  if(!items?.length)return null;
  const en=lang==="en";
  return (
    <div class="text-output-box">
      <p class="muted">{en?"Text previews (generated, not instructions)":"文本预览（生成内容，不是操作指令）"}</p>
      {stateEvidence(status,undefined,en) && <p class="muted">{stateEvidence(status,undefined,en)}</p>}
      {items.slice(0,maxItems).map((item,index)=>{
        if(typeof item.text!=="string")return null;
        const text=boundedText(item.text,maxUnits), incompletePreview=item.previewOnly===true || text.length<item.text.length;
        return (
          <div key={item.nodeId+":"+index}>
            <strong>{item.nodeTitle || "#"+item.nodeId}</strong>
            <p class="muted">{storedEvidence(item.completeness,en)}{" "}
              {incompletePreview && (en?"Only a preview is shown here.":"此处只显示预览。")}</p>
            {item.conflictingSnapshot===true && <p class="muted">{conflictEvidence(en)}</p>}
            <pre class="job-text-plain">{text}</pre>
            {onCopied && (
              <button type="button" class="btn sm" onClick={async()=>{
                try{
                  if(!navigator.clipboard)throw Error();
                  await navigator.clipboard.writeText(text);
                  onCopied(en?"Copied only the displayed preview.":"仅复制了页面显示的预览。");
                }catch{onCopied(en?"Clipboard unavailable. You can select and copy the preview.":"无法自动复制，可手动选中预览文字。");}
              }}>{en?"Copy preview":"复制预览"}</button>
            )}
            {legacyPages && !item.previewOnly && text.length<item.text.length && (!item.completeness || item.completeness==="unknown_legacy") && (
              <details>
                <summary>{en?"Read retained legacy text":"按页查看旧版已返回的文字"}</summary>
                <LocalText key={item.nodeId+":"+item.text} text={item.text} lang={lang}/>
              </details>
            )}
          </div>
        );
      })}
    </div>
  );
}

function goodNode(row:TextNode|undefined): row is TextNode {
  return !!row && nonEmpty(row.nodeId) && integer(row.storedUnits) && completenessOk(row.completeness) && revisionOk(row.revision) &&
    (row.sourceUnits===undefined || integer(row.sourceUnits) && row.sourceUnits>=row.storedUnits);
}
function newOffset<T extends {offset:number;nextOffset?:number}>(page:T|undefined, size:number){
  return page && integer(page.nextOffset) && page.nextOffset>page.offset && page.nextOffset<size ? page.nextOffset : undefined;
}

export function JobTextReader({app,id,status,lang}:{
  app: ReturnType<typeof createStudioApp>; id:string; status:JobStatus; lang:UiLanguage;
}) {
  const en=lang==="en";
  const flight=useRef<AbortController|null>(null);
  const [opened,setOpened]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [catalog,setCatalog]=useState<Catalog|null>(null);
  const [catalogBack,setCatalogBack]=useState<number[]>([]);
  const [chunk,setChunk]=useState<Chunk|null>(null);
  const [chunkBack,setChunkBack]=useState<number[]>([]);
  const [observedStatus,setObservedStatus]=useState<JobStatus>();
  useEffect(()=>()=>flight.current?.abort(),[app,id]);

  const request=async(query:Record<string,unknown>,usePage:(r:TextReply)=>void)=>{
    if(flight.current)return;
    const ac=new AbortController();
    flight.current=ac;setBusy(true);setError("");
    try{
      const result=await callServerJson<TextReply>(app,"comfyui_get_job",{jobId:id,textView:query},ac.signal);
      const view=result?.textView;
      if(!view)throw Error(en?"This service did not return the bounded text reader. Existing previews remain available.":"服务未返回分页文本读回；仍可查看原有预览。");
      if(result.jobId!==id || view.kind!==query.kind || view.unit!=="utf16" || view.source!=="local_records" || !revisionOk(view.revision) ||
        !["available","unknown","archived","empty"].includes(view.state) ||
        !["queued","running","completed","failed","canceled","unresolved"].includes(result.status))
        throw Error(en?"The reply was not for the exact requested job and text view.":"返回内容与所选任务或读取模式不匹配。");
      if(ac.signal.aborted)return;
      usePage(result);setObservedStatus(result.status);
    }catch(err){
      if(ac.signal.aborted)return;
      const code=err instanceof ServerToolError && err.data && typeof err.data==="object" && "code" in err.data ? err.data.code : undefined;
      setError(code==="JOB_TEXT_REVISION_MISMATCH"
        ? (en?"The text changed. Reload the text index; old and new pages were not merged.":"文本记录已变化，请重新读取文本清单。未混合不同版本的页面。")
        : (err instanceof Error?err.message:String(err)));
    }finally{
      if(flight.current===ac)flight.current=null;
      if(!ac.signal.aborted)setBusy(false);
    }
  };

  const readCatalog=(offset=0,trail:number[]=[],revision?:string)=>{
    setOpened(true);
    void request({kind:"catalog",offset,limit:INDEX_SIZE,...(revision?{revision}:{})},result=>{
      const view=result.textView as Catalog;
      if(view.offset!==offset || !integer(view.total) || !Array.isArray(view.items) || view.items.length>INDEX_SIZE ||
        view.items.some(item=>!goodNode(item)) || revision && revision!==view.revision ||
        view.nextOffset!==undefined && newOffset(view,view.total)===undefined)
        throw Error(en?"Invalid or mismatched text index page.":"文本清单页无效或版本不符。");
      setCatalog(view);setCatalogBack(trail);setChunk(null);setChunkBack([]);
    });
  };
  const readChunk=(row:TextNode, offset=0,trail:number[]=[])=>{
    void request({kind:"chunk",nodeId:row.nodeId,offset,limit:PAGE_SIZE,revision:row.revision},result=>{
      const view=result.textView as Chunk;
      if(!goodNode(view) || view.nodeId!==row.nodeId || view.revision!==row.revision || view.offset!==offset ||
        view.storedUnits!==row.storedUnits || view.completeness!==row.completeness ||
        view.conflictingSnapshot!==row.conflictingSnapshot ||
        typeof view.text!=="string" || view.text.length>PAGE_SIZE || offset+view.text.length>view.storedUnits ||
        view.nextOffset!==undefined && (newOffset(view,view.storedUnits)===undefined || view.nextOffset!==offset+view.text.length))
        throw Error(en?"Invalid or mismatched text page.":"文本页无效或版本不符。");
      setChunk(view);setChunkBack(trail);
    });
  };
  const moreCatalog=catalog?newOffset(catalog,catalog.total):undefined;
  const moreText=chunk?newOffset(chunk,chunk.storedUnits):undefined;

  return (
    <div class="panel-section">
      <button type="button" class="btn sm" disabled={busy} onClick={()=>readCatalog()}>
        {opened ? (en?"Reload text index":"重新读取文本清单") : (en?"Check stored text outputs":"查看已保存的文本输出")}
      </button>
      {busy && <p role="status">{en?"Reading selected text data…":"正在读取选择的文本记录…"}</p>}
      {error && <p role="status">{error}</p>}
      {catalog && (
        <>
          {stateEvidence(status,observedStatus,en) && <p class="muted">{stateEvidence(status,observedStatus,en)}</p>}
          {catalog.retentionStatus==="known_evictions" && <p class="muted">{en
            ?"Some text records were evicted. This list cannot recover them.":"部分文本记录已被淘汰，无法从本清单找回。"}</p>}
          {catalog.state==="available" && catalog.catalogEvidence!=="authoritative_terminal_history" && <p class="muted">{en
            ?"This list describes local records only; it may not include every output node.":"这份清单只反映本地记录，不保证列出所有文字输出节点。"}</p>}
          {catalog.state!=="available" && (
            <p class="muted">{catalog.state==="archived"
              ? (en?"The job was archived without readable text here.":"任务已归档，这里没有可读取的文本。")
              : catalog.state==="unknown"
                ? (en?"Local text availability could not be verified.":"未能核实本地是否有文本记录。")
                : (en?"This job has no text retained in these local records.":"这份本地记录没有已保存的文字。")}</p>
          )}
          <div class="toolbar-group">
            {catalog.items.map(row=>(
              <button type="button" class="btn sm" key={row.nodeId} disabled={busy} onClick={()=>readChunk(row)}>
                {en?"Read node ":"读取节点 "}<code>{row.nodeId}</code>
              </button>
            ))}
          </div>
          {(catalogBack.length>0 || moreCatalog!==undefined) && (
            <div class="toolbar-group">
              <button type="button" class="btn sm" disabled={busy || !catalogBack.length} onClick={()=>readCatalog(catalogBack.at(-1)??0,catalogBack.slice(0,-1),catalog.revision)}>
                {en?"Previous node page":"上一页文本节点"}
              </button>
              <button type="button" class="btn sm" disabled={busy || moreCatalog===undefined} onClick={()=>moreCatalog!==undefined && readCatalog(moreCatalog,[...catalogBack,catalog.offset],catalog.revision)}>
                {en?"More nodes":"下一页文本节点"}
              </button>
            </div>
          )}
        </>
      )}
      {chunk && (
        <div class="text-output-box">
          <strong>{en?"Node ":"节点 "}<code>{chunk.nodeId}</code></strong>
          <p class="muted">{storedEvidence(chunk.completeness,en)}{" "}
            {en?"Showing one page of local text.":"当前只显示一个本地文字页。"}</p>
          {chunk.conflictingSnapshot===true && <p class="muted">{conflictEvidence(en)}</p>}
          <p class="muted mono">UTF-16 · {chunk.offset}–{chunk.offset+chunk.text.length} / {chunk.storedUnits}</p>
          <pre class="job-text-plain">{chunk.text}</pre>
          {(chunkBack.length>0 || moreText!==undefined) && (
            <div class="toolbar-group">
              <button type="button" class="btn sm" disabled={busy || !chunkBack.length} onClick={()=>readChunk(chunk,chunkBack.at(-1)??0,chunkBack.slice(0,-1))}>
                {en?"Previous text page":"上一页文字"}
              </button>
              <button type="button" class="btn sm" disabled={busy || moreText===undefined} onClick={()=>moreText!==undefined && readChunk(chunk,moreText,[...chunkBack,chunk.offset])}>
                {en?"Next text page":"下一页文字"}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
