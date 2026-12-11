// Windows Desktop paths set by the local operator. A models/workflows/outputs
// grant is purpose-specific: it is never a generic file upload or deletion grant.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertPathAuthorized, isWithinDir, guessMediaKind } from "../config/paths.js";
import { dataHome } from "../scoped/service/common.js";
import { safePart, safeSub } from "../scoped/engine/transport.js";
import type { PluginStore } from "../store/store.js";
import type { JobOutputMedia, PluginSettings } from "../shared/types.js";

export const directoryFields = {output: "comfyOutputDir", models: "comfyModelsDir", workflows: "comfyWorkflowsDir"} as const;
type Kind = keyof typeof directoryFields;
const overlap=(a:string,b:string)=>isWithinDir(a,b)||isWithinDir(b,a);
const same=(a:string,b:string)=>path.relative(a,b)==="";
const local=(p:string)=>!!p && path.isAbsolute(p)&&!/^(?:\\\\|\/\/)/.test(p)&&!p.split(/[\\/]/).includes("..");
function grantRoot(value:string, store:PluginStore):string {
  if (!local(value)) throw Error("需要本机绝对目录，不接受网络共享或路径跳转。");
  const abs=path.resolve(value);
  if (same(abs,path.parse(abs).root) || isWithinDir(abs,os.homedir()) ||
      [dataHome(),store.paths.dataDir,path.join(os.homedir(),".gemini"), ...(process.env.AGY_COMFY_HOST_CONFIG?[process.env.AGY_COMFY_HOST_CONFIG]:[])].some(p=>overlap(abs,path.resolve(p))))
    throw Error("不能将主目录、插件私有数据、宿主配置或其上级目录用于此授权。");
  const real=fs.realpathSync(abs);
  if (!same(real,abs)||!fs.lstatSync(real).isDirectory()) throw Error("目录已改指或不是本机普通目录。");
  return real;
}
/** Atomic merge in the existing v1 store; no copied/migrated data, writes only on CLI invocation. */
export function configureDirectories(store:PluginStore, entries:Partial<Record<Kind,string|null>>) {
  const next:Partial<PluginSettings>={};
  for(const [k,v] of Object.entries(entries)) {
    const key=directoryFields[k as Kind];
    next[key]=v===null?undefined:grantRoot(v!,store);
  }
  // Check the merged grants from the same fresh index that is committed.
  // Separate CLI processes can otherwise each validate against a stale index.
  store.updateSettings(next, merged => {
    const fields = Object.values(directoryFields);
    for (const [i, a] of fields.entries()) for (const b of fields.slice(i + 1)) {
      if (merged[a] && merged[b] && overlap(merged[a], merged[b]))
        throw Error("不同用途的授权目录不能重叠。");
    }
  });
}
function selected(store:PluginStore,kind:Kind):string {
  store.syncIfModifiedExternally();
  const p=store.getSettings()[directoryFields[kind]];
  if(!p)throw Error("此用途尚未授权目录；请在本机运行 configure。");
  return grantRoot(p,store);
}
function withinNamedRoot(store:PluginStore,candidate:string,except?:Kind){
  store.syncIfModifiedExternally();
  for(const [k,field] of Object.entries(directoryFields)) {
    if(k===except)continue;
    const p=store.getSettings()[field]; if(!p)continue;
    if(isWithinDir(path.resolve(p),candidate))return true;
    try {if(isWithinDir(fs.realpathSync(p),candidate))return true;}catch{/* unavailable root grants no access */}
  }
  return false;
}
function checkedChild(root:string,candidate:string):string{
  const p=path.resolve(candidate);
  if (!isWithinDir(root,p)||!same(p,fs.realpathSync(p))||!same(assertPathAuthorized(p,[root]),p))
    throw Error("文件不在此用途已授权的真实本机目录内。");
  return p;
}
export function nativeUploadPath(store:PluginStore,candidate:string) {
  store.syncIfModifiedExternally();
  const p=assertPathAuthorized(candidate,store.getAuthorizedDirs());
  if(guessMediaKind(p)==="unknown") throw Error("本机上传源必须是支持的图片、视频或音频文件，不读取模型或其他资料。");
  if(withinNamedRoot(store,p))throw Error("用途限定目录不能用作任意媒体上传源。");
  return p;
}
export function nativeUploadStamp(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

export async function readNativeUpload(store:PluginStore,candidate:string,maximum:number,
  {expectedStamp,signal}: {expectedStamp?:string;signal?:AbortSignal} = {},
) {
  signal?.throwIfAborted();
  const file=nativeUploadPath(store,candidate);
  const handle=await fs.promises.open(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0));
  try {
    const [first,named]=await Promise.all([handle.stat({bigint:true}),fs.promises.lstat(file,{bigint:true})]);
    signal?.throwIfAborted();
    const stamp=nativeUploadStamp(first);
    if(!first.isFile()||!named.isFile()||nativeUploadStamp(named)!==stamp||
       first.size<1n||first.size>BigInt(maximum)||nativeUploadPath(store,candidate)!==file)
      throw Error("请选择大小在上传限制内的本机普通媒体文件。");
    if(expectedStamp!==undefined&&stamp!==expectedStamp)throw Error("选定媒体已变更，请重新选择。");
    const bytes=Buffer.alloc(Number(first.size));
    for(let offset=0;offset<bytes.length;){
      const {bytesRead}=await handle.read(bytes,offset,Math.min(bytes.length-offset,8*1024*1024),offset);
      signal?.throwIfAborted();
      if(!bytesRead)throw Error("媒体在读取期间发生变化，未上传。");
      offset+=bytesRead;
    }
    const [last,current]=await Promise.all([handle.stat({bigint:true}),fs.promises.lstat(file,{bigint:true})]);
    signal?.throwIfAborted();
    if(!current.isFile()||nativeUploadStamp(current)!==stamp||nativeUploadStamp(last)!==stamp||
       nativeUploadPath(store,candidate)!==file)
      throw Error("媒体在读取期间发生变化，未上传。");
    return {file,bytes};
  }finally{await handle.close();}
}
export function readWorkflowFile(store:PluginStore,file:string):string {
  if(!/\.json$/i.test(file))throw Error("工作流文件必须是 JSON。");
  const p=path.resolve(file), real=fs.realpathSync(p);
  if(!same(real,p)||withinNamedRoot(store,p,"workflows"))throw Error("不是已授权的工作流文件。");
  const root=store.getSettings().comfyWorkflowsDir;
  if(root&&isWithinDir(path.resolve(root),p))checkedChild(selected(store,"workflows"),p);
  else assertPathAuthorized(p,store.getAuthorizedDirs());
  const fd=fs.openSync(p,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0));
  try{
    const st=fs.fstatSync(fd), named=fs.lstatSync(p);
    if(!st.isFile()||!named.isFile()||named.ino!==st.ino||named.dev!==st.dev||st.size<2||st.size>8*1024*1024)throw Error("工作流必须是 8 MiB 以内的普通 JSON 文件。");
    const b=Buffer.alloc(st.size);let n=0;
    while(n<b.length){const q=fs.readSync(fd,b,n,b.length-n,n);if(!q)throw Error("工作流文件在读取时发生变化。");n+=q;}
    const last=fs.fstatSync(fd),current=fs.lstatSync(p);
    if(last.mtimeMs!==st.mtimeMs||last.ctimeMs!==st.ctimeMs||last.size!==b.length||
       !current.isFile()||current.ino!==st.ino||current.dev!==st.dev)throw Error("工作流文件在读取时发生变化。");
    try{return new TextDecoder("utf-8",{fatal:true}).decode(b);}
    catch{throw Error("工作流 JSON 必须使用有效的 UTF-8 编码。");}
  }finally{fs.closeSync(fd);}
}
/** Explicit filename discovery only. Never open model binaries or start an implicit crawl. */
export function listDirectoryModels(store:PluginStore,type:string|undefined,search:string|undefined,offset:number,limit:number){
  const root=selected(store,"models");
  if(type&&!safePart(type))throw Error("请选择单个模型分类目录名。");
  const dir=type?checkedChild(root,path.join(root,type)):root;
  if(withinNamedRoot(store,dir,"models"))throw Error("目录用途冲突。");
  const fd=fs.opendirSync(dir),hits:string[]=[]; let scanned=0,capped=false;
  try{for(let e=fd.readSync();e;e=fd.readSync()){
    if(++scanned>4096){capped=true;break;}
    if(e.isSymbolicLink()||!safePart(e.name)||e.name.startsWith(".")||!(type?(e.isFile()&&/\.(safetensors|ckpt|pt|pth|bin|gguf|onnx|sft|pkl|tflite)$/i.test(e.name)):e.isDirectory())||search&&!e.name.toLowerCase().includes(search.toLowerCase()))continue;
    hits.push(e.name);
  }}finally{fd.closeSync();}
  hits.sort();const result=hits.slice(offset,offset+limit);
  return {source:"authorized-directory",offset,total:hits.length,truncatedScan:capped,
    ...(offset+result.length<hits.length?{nextOffset:offset+result.length}:{}),
    ...(type?{type,showing:result.length,models:result}:{folders:result})};
}
export function deviceOutputFile(store:PluginStore,o:JobOutputMedia):string{
  if(o.type!=="output"||!safePart(o.filename)||!safeSub(o.subfolder??""))throw Error("没有已确认的正式输出。");
  const root=selected(store,"output"),p=checkedChild(root,path.join(root,o.subfolder??"",o.filename));
  if(withinNamedRoot(store,p,"output")||!fs.lstatSync(p).isFile())throw Error("本机输出文件不可用。");
  return p;
}
