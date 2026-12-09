import type { WorkflowRecord } from "../shared/types.js";

// The final Studio envelope applies a stricter escaped-wire budget. This first
// check prevents ever building a multi-megabyte intermediate response to throw
// most of it away. It stops at the budget; it doesn't stringify whole graphs.
function fitsSmallRow(value: unknown, bytes: {left:number}, depth=0): boolean {
  if (depth>8 || bytes.left<0) return false;
  if (typeof value==="string") {
    if (value.length>bytes.left) return false;
    bytes.left-=Buffer.byteLength(JSON.stringify(value));
  } else if (Array.isArray(value)) {
    if (value.length>64) return false;
    bytes.left-=2+value.length;
    for (const item of value) if(!fitsSmallRow(item,bytes,depth+1))return false;
  } else if (value!==null && typeof value==="object") {
    bytes.left-=2;
    for (const key in value) {
      if (!Object.hasOwn(value,key)) continue;
      if(!fitsSmallRow(key,bytes,depth+1) || !fitsSmallRow((value as Record<string,unknown>)[key],bytes,depth+1))return false;
      bytes.left-=2;
    }
  } else {bytes.left-=typeof value==="number"?String(value).length:5;}
  return bytes.left>=0;
}

type Summary = {
  id: string; name: string; category: string; tags: string[]; sourceFormat: WorkflowRecord["sourceFormat"];
  nodeCount: number; verified?: boolean; updatedAt: string; params: WorkflowRecord["params"];
  loadArea: WorkflowRecord["loadArea"]; skillFiles: string[]; [key:string]:unknown;
};

export function studioWorkflowRow(summary: Summary, listFiles:()=>string[]) {
  const lazy=()=>({id:summary.id,name:summary.name.slice(0,180),category:summary.category.slice(0,100),
    tags:summary.tags.slice(0,12).map(s=>s.slice(0,64)),sourceFormat:summary.sourceFormat,nodeCount:summary.nodeCount,
    verified:summary.verified,updatedAt:summary.updatedAt,params:[],loadArea:[],skillFiles:[],lazyDetails:true,
    editorPaging:true,parameterCount:summary.params.length,loadAreaCount:summary.loadArea.length});
  if(!fitsSmallRow(summary,{left:6300}))return lazy();
  try {
    const full={...summary,skillFiles:listFiles()};
    return fitsSmallRow(full,{left:6300})?full:lazy();
  } catch {
    // A bad/missing skill listing must not prevent opening the rest of Studio;
    // the explicitly requested workflow skill tool can report its own error.
    return lazy();
  }
}
