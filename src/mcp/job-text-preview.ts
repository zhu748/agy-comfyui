import type { ComfyJob } from "../shared/types.js";

// This is a Studio overview, not a text-output archive. Never present a UI
// preview cutoff as a known cutoff in the device's output.
export function studioTextPreview(entries: ComfyJob["textOutputs"]) {
  const valid = (Array.isArray(entries)?entries:[]).slice(0,20).filter(row=>row && typeof row.nodeId==="string" && typeof row.text==="string");
  const clips = valid.slice(0,3).map(row=>{
    const input=row.text;
    let end=Math.min(240,input.length);
    if(end<input.length && end>0 && /[\uD800-\uDBFF]/.test(input.charAt(end-1)) && /[\uDC00-\uDFFF]/.test(input.charAt(end)))end--;
    return {nodeId:row.nodeId,...(typeof row.nodeTitle==="string"?{nodeTitle:row.nodeTitle.slice(0,120)}:{}),
      text:input.slice(0,end),updatedAt:row.updatedAt,storedUnits:input.length,previewOnly:end<input.length,
      ...(row.conflictingSnapshot===true?{conflictingSnapshot:true}:{}),
      ...(typeof row.sourceUnits==="number" && Number.isSafeInteger(row.sourceUnits) && row.sourceUnits>=input.length?{sourceUnits:row.sourceUnits}:{}),
      completeness:"completeness" in row && (row.completeness==="complete"||row.completeness==="truncated") ? row.completeness : "unknown_legacy"};
  });
  return {textOutputCount:valid.length,...(clips.length?{textOutputs:clips}:{})};
}
