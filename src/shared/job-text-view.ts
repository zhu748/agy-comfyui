import {
  isTextOutputNodeId,
  listTextOutputNodes,
  readTextOutputChunk,
  textOutputCatalogRevision,
  TEXT_OUTPUT_LIMITS,
  type StoredTextOutput,
} from "./text-output.js";

export const JOB_TEXT_VIEW_REVISION=/^[0-9a-f]{64}$/;
export const JOB_TEXT_VIEW_KINDS=["catalog","chunk"] as const;
export type JobTextViewRequest={
  kind?:typeof JOB_TEXT_VIEW_KINDS[number];
  nodeId?:string;
  offset?:number;
  limit?:number;
  revision?:string;
  expectedRevision?:string;
};

/** Same wire validation as the public MCP schema, without a schema library in
 * the coordinator/Sidecar bundle. Cross-field checks remain in the formatter. */
export function parseJobTextView(value:unknown):JobTextViewRequest {
  const invalid=()=>{throw new Error("无效的文字读取选项。");};
  if(value===null||typeof value!=="object"||Array.isArray(value))return invalid();
  const proto=Object.getPrototypeOf(value);
  if(proto!==null&&proto!==Object.prototype)return invalid();
  const request:JobTextViewRequest={};
  for(const key of Reflect.ownKeys(value)){
    if(typeof key!=="string")return invalid();
    const field=Object.getOwnPropertyDescriptor(value,key);
    if(!field?.enumerable||!("value" in field))return invalid();
    const candidate:unknown=field.value;
    switch(key){
      case "kind":
        if(candidate!==undefined&&candidate!=="catalog"&&candidate!=="chunk")return invalid();
        request.kind=candidate; break;
      case "nodeId":
        if(candidate!==undefined&&!isTextOutputNodeId(candidate))return invalid();
        request.nodeId=candidate; break;
      case "offset": case "limit": {
        const [min,max]=key==="offset"?[0,TEXT_OUTPUT_LIMITS.maxUnits]:[1,TEXT_OUTPUT_LIMITS.chunkUnits];
        if(candidate!==undefined&&(typeof candidate!=="number"||!Number.isSafeInteger(candidate)||candidate<min||candidate>max))return invalid();
        request[key]=candidate; break;
      }
      case "revision": case "expectedRevision":
        if(candidate!==undefined&&(typeof candidate!=="string"||!JOB_TEXT_VIEW_REVISION.test(candidate)))return invalid();
        request[key]=candidate; break;
      default:return invalid();
    }
  }
  return request;
}

export type JobTextViewSource={
  jobId:string;
  status:string;
  entries?:readonly StoredTextOutput[]|null;
  archiveIndexOnly?:boolean;
  textRetention?:{
    evictedNodeIds?:readonly string[];
    olderEvictions?:boolean;
    legacyUnknown?:boolean;
  };
  catalogEvidence?:"authoritative_terminal_history"|"retained_partial"|"unknown";
};

const restart="请从偏移量 0 重新读取，并使用当前目录或节点返回的 revision；不要追加旧页。";

/** Pure formatter. The caller must establish exact job access before passing any stored data. */
export function formatJobTextView(input:JobTextViewSource, request:JobTextViewRequest) {
  const {jobId,status,archiveIndexOnly,textRetention}=input;
  const identity={jobId,status};
  const fail=(code:string,error:string,details?:Record<string,unknown>)=>({isError:true as const,payload:{...identity,code,error,...details}});
  const mode=request.kind??(request.nodeId===undefined?"catalog":"chunk"),offset=request.offset??0;
  if ((mode==="chunk")!==(request.nodeId!==undefined) ||
      (request.revision!==undefined && request.expectedRevision!==undefined && request.revision!==request.expectedRevision)) {
    return fail("JOB_TEXT_INVALID_REQUEST","读取指定文字片段需要目录中返回的精确 nodeId；目录请求不接受 nodeId，版本字段不能冲突。");
  }
  if (request.limit!==undefined && (mode==="catalog" ? request.limit>TEXT_OUTPUT_LIMITS.maxNodes : request.limit<2))
    return fail("JOB_TEXT_INVALID_REQUEST","文字目录每页最多 20 项，文字片段每页需要 2–2048 个 UTF-16 码元。");
  const expected=request.revision??request.expectedRevision;
  if(offset>0 && expected===undefined)return fail("JOB_TEXT_REVISION_REQUIRED","读取后续页面需要先前返回的 revision。",{nextStep:restart});

  const entries=archiveIndexOnly ? undefined : input.entries;
  const evicted=Array.isArray(textRetention?.evictedNodeIds)?[...new Set(textRetention.evictedNodeIds.slice(0,TEXT_OUTPUT_LIMITS.maxNodes).filter(isTextOutputNodeId))]:[];
  const unknownEvictions=textRetention?.olderEvictions===true;
  const retentionStatus=archiveIndexOnly?"archived":evicted.length||unknownEvictions?"known_evictions":
    !textRetention||textRetention.legacyUnknown?"unknown":"no_known_evictions";
  const common={unit:"utf16" as const,source:"local_records" as const,retentionStatus};
  if(mode==="chunk"){
    const piece=readTextOutputChunk(jobId,entries,request.nodeId!,{offset,limit:request.limit??1024,expectedRevision:expected});
    if(!piece.ok){
      if(piece.code==="NOT_FOUND"){
        const reason=evicted.includes(request.nodeId!)?"evicted":archiveIndexOnly?"archived":
          retentionStatus==="unknown" || unknownEvictions || textRetention?.legacyUnknown?"unknown":"not_observed";
        return fail("JOB_TEXT_NODE_UNAVAILABLE","本机没有可读取的该节点文字；这不能证明设备未生成文字。",
          {nodeId:request.nodeId,reason,nextStep:"重新读取本任务的文字节点目录。"});
      }
      if(piece.code==="STALE_REVISION")return fail("JOB_TEXT_REVISION_MISMATCH","保留的文字版本已变化，未返回片段。",
        {nodeId:request.nodeId,nextStep:restart});
      return fail("JOB_TEXT_INVALID_OFFSET","所选偏移量超出保留文字，或落在同一个 Unicode 字符的两个 UTF-16 码元之间。",
        {nodeId:request.nodeId,validOffset:piece.validOffset,storedUnits:piece.storedUnits});
    }
    const {ok:_,...body}=piece;
    return {isError:false as const,payload:{...identity,textView:{kind:"chunk" as const,state:"available" as const,...common,...body}}};
  }

  const nodes=listTextOutputNodes(jobId,entries);
  const catalogEvidence=archiveIndexOnly?"unknown":input.catalogEvidence??(nodes.length?"retained_partial":"unknown");
  const state=archiveIndexOnly?"archived":nodes.length?"available":
    catalogEvidence==="authoritative_terminal_history"&&retentionStatus==="no_known_evictions"?"empty":"unknown";
  const revision=textOutputCatalogRevision(jobId,nodes,JSON.stringify([state,retentionStatus,catalogEvidence,evicted,unknownEvictions]));
  if(expected!==undefined&&expected!==revision)return fail("JOB_TEXT_REVISION_MISMATCH","本机文字目录版本已变化，未返回旧页面。",
    {nextStep:restart});
  if(offset>nodes.length)return fail("JOB_TEXT_INVALID_OFFSET","目录偏移量超出当前本机文字目录。",
    {validOffset:nodes.length,total:nodes.length});
  const limit=request.limit??10,items=nodes.slice(offset,offset+limit),end=offset+items.length;
  return {isError:false as const,payload:{...identity,textView:{
    kind:"catalog" as const,state,...common,catalogEvidence,revision,offset,limit,total:nodes.length,items,
    ...(end<nodes.length?{nextOffset:end}:{}),
    ...(evicted.length?{knownEvictedNodeCount:evicted.length}:{}),
    ...(unknownEvictions?{olderEvictions:true}:{}),
  }}};
}
