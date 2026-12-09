import { AsyncLocalStorage } from 'node:async_hooks';
import type { ComfyJob } from '../shared/types.js';
export const callScopes = new AsyncLocalStorage<{contextId:string;sessionKey?:string;conversationId?:string}>();
export const callScope = () => callScopes.getStore();
export function visibleJob(j:ComfyJob|undefined) {
  return !!j && (!j.studioScope || j.studioScope === callScope()?.contextId);
}
