import { createHash } from "node:crypto";
import { constants, promises as fs, type BigIntStats } from "node:fs";
import path from "node:path";
import { normalizeBaseUrl, isLoopbackUrl } from "../comfyui/discovery.js";
import { dataHome } from "../scoped/service/common.js";
import { projectNodeDependencyCandidates } from "../workflows/node-dependencies.js";

const MAX_MAP_BYTES=4*1024*1024; // The upstream bundled map is about 2.5 MiB.
const localStamp=(stat:BigIntStats)=>[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(":");
const isMap=(value:unknown):value is Record<string,unknown>=>
  value!==null&&typeof value==="object"&&!Array.isArray(value);

function lookupState(state:"not_configured"|"unavailable") {
  return {state,source:"operator_local_manager_map" as const};
}

/** Explicit, fixed operator snapshot — never ask Manager to fetch/cache data. */
export async function readLocalNodeCandidates(endpoint:string,missing:readonly string[],signal:AbortSignal) {
  if(!isLoopbackUrl(endpoint))return {state:"not_checked" as const,reason:"loopback_device_required" as const};
  const base=normalizeBaseUrl(endpoint);
  const key=createHash("sha256").update(base,"utf8").digest("hex");
  const file=path.resolve(dataHome(),"operator","manager-node-maps",key+".json");
  let handle:Awaited<ReturnType<typeof fs.open>>|undefined;
  let located=false;
  try {
    signal.throwIfAborted();
    const before=await fs.lstat(file,{bigint:true});
    located=true;
    if(!before.isFile()||before.size<1n||before.size>BigInt(MAX_MAP_BYTES)||
        path.relative(file,await fs.realpath(file))!=="")return lookupState("unavailable");
    handle=await fs.open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
    const opened=await handle.stat({bigint:true});
    if(!opened.isFile()||localStamp(opened)!==localStamp(before)||
        path.relative(file,await fs.realpath(file))!=="")return lookupState("unavailable");
    // Bound actual reads even if the operator replaces or appends to the file
    // after the initial stat; never follow paths named by this document.
    const data=Buffer.alloc(Number(opened.size));
    for(let offset=0;offset<data.length;){
      signal.throwIfAborted();
      const {bytesRead}=await handle.read(data,offset,data.length-offset,offset);
      if(bytesRead<=0)return lookupState("unavailable");
      offset+=bytesRead;
    }
    if(localStamp(await handle.stat({bigint:true}))!==localStamp(opened)||
        localStamp(await fs.lstat(file,{bigint:true}))!==localStamp(opened)||
        path.relative(file,await fs.realpath(file))!=="")return lookupState("unavailable");
    signal.throwIfAborted();
    const payload:unknown=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(data));
    if(!isMap(payload)||payload.version!==1||payload.endpoint!==base||!isMap(payload.mapping)||
        Object.keys(payload).some(k=>!["version","endpoint","capturedAt","mapping"].includes(k)))return lookupState("unavailable");
    const date=payload.capturedAt;
    if(date!==undefined&&(typeof date!=="string"||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(date)||
        !Number.isFinite(Date.parse(date))||new Date(date).toISOString()!==date))return lookupState("unavailable");
    const projection=projectNodeDependencyCandidates(missing,payload.mapping);
    if(projection.source==="unavailable")return lookupState("unavailable");
    return {state:"available" as const,...projection,
      ...(date===undefined?{}:{snapshotCapturedAt:date}),
      rows:projection.rows.map(row=>({...row,
        candidateStatus:row.candidates.length?"matched":row.coreListed?"core_listed":row.classListed?"no_usable_hint":
          projection.mappingScanLimited?"unknown_scan_limited":projection.mappingPartial?"unknown_snapshot_partial":"not_in_snapshot",
      })),
    };
  } catch(error) {
    signal.throwIfAborted();
    if((error as NodeJS.ErrnoException).code==="ENOENT"&&!located)return lookupState("not_configured");
    return lookupState("unavailable");
  } finally { await handle?.close().catch(()=>{}); }
}
