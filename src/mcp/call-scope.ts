import { AsyncLocalStorage } from 'node:async_hooks';
import type { AssetRecord, ComfyJob } from '../shared/types.js';
export const callScopes = new AsyncLocalStorage<{contextId:string;sessionKey?:string;ownerAvailable?:boolean;conversationId?:string;mergeStudioBase?:true;retrySourceRevision?:(job:ComfyJob)=>Promise<string>}>();
export const callScope = () => callScopes.getStore();
function visibleOwner(row:{studioScope?:string;conversationId?:string}) {
  const scope=callScope();
  if(row.studioScope)return row.studioScope===scope?.contextId;
  // Jobs written by early native builds may carry the originating chat but no
  // Studio scope yet. Preserve its ownership, rather than treating it as public.
  return !row.conversationId || row.conversationId===scope?.conversationId;
}
export function visibleJob(j:ComfyJob|undefined) {
  return !!j && visibleOwner(j);
}
export function visibleAsset(asset:AssetRecord|undefined, job?:ComfyJob) {
  return !!asset && visibleOwner(asset) && (!job || asset.jobId===job.id&&visibleJob(job));
}
