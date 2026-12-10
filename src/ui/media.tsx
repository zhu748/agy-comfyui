// Integrated port of the 0.1.x bounded, frame-pinned media reader. The iframe
// only calls its MCP server: no direct loopback HTTP, external URLs or plugins.
import { useEffect,useRef,useState } from 'preact/hooks';
import { callServerJson, type createStudioApp } from './rpc.js';
type App=ReturnType<typeof createStudioApp>;
type Part={total:number;offset:number;nextOffset?:number;frameId?:string;mediaRevision?:string;mime:string;data:string};
const MEDIA=/^(?:image\/(?:png|jpeg|webp|avif|gif)|video\/(?:mp4|webm|ogg|quicktime)|audio\/(?:mpeg|mp4|aac|wav|x-wav|ogg|flac|webm))$/;
const STEP=192*1024;
/** Inline media is an MCP byte payload, never a browser navigation or a
 * direct connection to a ComfyUI (or other) URL. */
export function inlineMediaDataUrl(value:unknown,kind:"image"|"video"|"audio"):string|undefined {
  if(typeof value!=="string" || value.length>900*1024)return;
  const prefix=/^data:([^;]+);base64,/.exec(value);
  const mime=prefix?.[1]?.toLowerCase();
  if(!prefix || !mime || !mime.startsWith(kind+"/") || !MEDIA.test(mime))return;
  const body=value.slice(prefix[0].length);
  return body.length>0 && body.length%4===0 && /^[A-Za-z0-9+/]+={0,2}$/.test(body) ? value : undefined;
}
export async function readBlob(app:App,jobId:string,outputId?:string,signal?:AbortSignal,
  {cap=outputId?32*1024*1024:2*1024*1024}: {cap?:number}={}){
  const parts:Uint8Array<ArrayBuffer>[]=[];let pos=0,total=-1,mime='',frame='';
  let mediaRevision:string|undefined;
  while(pos===0||pos<total){
    signal?.throwIfAborted();
    const limit=Math.min(STEP,cap);
    const x=await callServerJson<Part>(app,outputId?'comfyui_get_media':'comfyui_get_preview',
      {jobId,offset:pos,limit,...(outputId?{outputId,...(mediaRevision?{mediaRevision}:{})}:frame?{frameId:frame}:{})},signal);
    if(!Number.isSafeInteger(x.total)||x.total<1||x.total>cap)throw Error('媒体超过本面板预览上限（'+Math.round(cap/1048576)+' MiB），可从本地输出目录查看。');
    if(x.offset!==pos||typeof x.data!=='string'||x.data.length>4*Math.ceil(limit/3)+4)throw Error('媒体片段位置或大小无效。');
    const partMime=typeof x.mime==='string'?x.mime.toLowerCase():'';
    if(!pos){
      total=x.total;mime=partMime;frame=typeof x.frameId==='string'?x.frameId:'';
      if(x.mediaRevision!==undefined && (typeof x.mediaRevision!=='string'||!/^[0-9a-f]{64}$/.test(x.mediaRevision)))
        throw Error('设备返回了无效的媒体版本。');
      mediaRevision=x.mediaRevision;
    }
    if(!MEDIA.test(mime)||(!outputId&&!mime.startsWith('image/'))||x.total!==total||partMime!==mime||
      (!outputId&&pos&&x.frameId!==frame)||(outputId&&pos&&x.mediaRevision!==mediaRevision))throw Error('媒体或预览帧已变化，请重试。');
    const bytes=Uint8Array.from(atob(x.data), c=>c.charCodeAt(0));
    if(!bytes.length||bytes.length>limit||bytes.length+pos>total)throw Error('媒体片段长度不一致。');
    parts.push(bytes);pos+=bytes.length;
    if(pos<total&&(x.nextOffset!==pos||(!outputId&&!frame)))throw Error('不支持稳定续读媒体。');
    if(pos<total&&outputId&&!mediaRevision)
      throw Error('未取得稳定的媒体版本；无法安全拼接预览。可打开原始输出文件。');
  }
  return new Blob(parts,{type:mime});
}
export async function readLinkedAsset(app:App,jobId:string,assetId:string,kind:unknown,signal:AbortSignal):Promise<Blob|null>{
  const r=await callServerJson<{dataUrl?:unknown;tooLargeForInline?:boolean;sizeBytes?:number}>(
    app,'comfyui_ui_job_media',{jobId,assetId,mode:'asset'},signal,
  );
  if(r.tooLargeForInline===true)return null;
  const dataUrl=(kind==='image'||kind==='video'||kind==='audio') && inlineMediaDataUrl(r.dataUrl,kind);
  if(!dataUrl || typeof r.sizeBytes!=='number' || !Number.isSafeInteger(r.sizeBytes) || r.sizeBytes>384*1024)
    throw Error('服务未返回完整的关联媒体。');
  const comma=dataUrl.indexOf(',');
  const bytes=Uint8Array.from(atob(dataUrl.slice(comma+1)),c=>c.charCodeAt(0));
  if(bytes.length!==r.sizeBytes)throw Error('服务未返回完整的关联媒体。');
  return new Blob([bytes],{type:dataUrl.slice(5,dataUrl.indexOf(';')).toLowerCase()});
}
let previewActive=0;
const waiters:Array<()=>void>=[];
async function previewSlot<T>(f:()=>Promise<T>):Promise<T>{
  if(previewActive>=2) await new Promise<void>(r=>waiters.push(r));else previewActive++;
  try{return await f();}finally{const n=waiters.shift();if(n)n();else previewActive--;}
}
export function LiveFrame({app,jobId,marker,embedded}:{app:App|null;jobId:string;marker?:number|string;embedded?:string}){
  const ref=useRef<HTMLDivElement>(null), latest=useRef(marker), poke=useRef(()=>{});latest.current=marker;
  const [url,setUrl]=useState(''),[note,setNote]=useState('');
  useEffect(()=>{
    const ac=new AbortController();
    let seen:number|string|undefined, busy=false,near=false,timer:number|undefined,last=0,current='';
    const refresh=()=>{
      window.clearTimeout(timer);
      const revision=latest.current;
      if(!app||!near||document.hidden||ac.signal.aborted||busy||revision==null||revision===seen)return;
      if(Date.now()-last<480){timer=window.setTimeout(refresh,480-(Date.now()-last));return;}
      busy=true;
      void previewSlot(async()=>{
        if(ac.signal.aborted||document.hidden||!near)return;
        const m=latest.current;last=Date.now();
        try{
          const blob=await readBlob(app,jobId,undefined,ac.signal);
          if(ac.signal.aborted)return;
          const next=URL.createObjectURL(blob);
          setUrl(next);setNote('');if(current)URL.revokeObjectURL(current);current=next;
        }catch(e){if(!ac.signal.aborted)setNote(e instanceof Error?e.message:String(e));}
        finally{seen=m;}
      }).finally(()=>{busy=false;if(!ac.signal.aborted)refresh();});
    };
    poke.current=refresh;
    const observer=new IntersectionObserver(rows=>{near=!!rows[0]?.isIntersecting;refresh();},{rootMargin:'150px'});
    if(ref.current)observer.observe(ref.current);
    document.addEventListener('visibilitychange',refresh);
    return()=>{ac.abort();observer.disconnect();window.clearTimeout(timer);document.removeEventListener('visibilitychange',refresh);if(current)URL.revokeObjectURL(current);};
  },[app,jobId]);
  useEffect(()=>{poke.current();},[marker]);
  const image=url||inlineMediaDataUrl(embedded,'image');
  return <div ref={ref} class="studio-preview">{image?<img src={image} alt="最近的任务实时预览" />:<span>{note||'等待预览帧…'}</span>}</div>;
}
