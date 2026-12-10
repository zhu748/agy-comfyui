import { createHmac } from 'node:crypto';

export const modelCatalogRevision = /^[a-f0-9]{64}$/;
const nameBudget = 4096;

// ComfyUI uses registered category keys, not local paths. Its route accepts a
// namespaced key as one percent-encoded segment. Preserve exact Unicode keys
// while rejecting ambiguous dot/control/path forms.
export function isCatalogModelType(value: string) {
  if (!value.length || value.length > 256 || /[\\\x00-\x1f\x7f]/.test(value) ||
      value.split('/').some(part => !part || part === '.' || part === '..')) return false;
  try { encodeURIComponent(value); return true; }
  catch { return false; }
}
const pageBudget = 60 * 1024;
export const modelCatalogChanged = () => ({
  code:'MODEL_CATALOG_CHANGED',
  error:'The model list, category, filter, or selected ComfyUI changed. Drop the prior page and start at offset 0 on the intended device.',
});

type CatalogQuery = { type?:string; search?:string; offset:number; limit:number; expectedRevision?:string };
type CatalogScope = { key:Buffer; endpoint:string; epoch:number };

export function modelCatalogPage(list:string[], query:CatalogQuery, scope:CatalogScope) {
  const {type,offset,limit,expectedRevision}=query;
  const search=query.search?.toLowerCase()??'';
  // Use a deterministic exact-name order even if the server's discovery order changes.
  const hits=list.filter(name=>!search||name.toLowerCase().includes(search)).sort();
  const fingerprint=createHmac('sha256',scope.key).update(JSON.stringify([
    'agy-model-catalog-v1',scope.endpoint,scope.epoch,type??null,search,
  ]));
  for(const name of hits)fingerprint.update('\n').update(JSON.stringify(name));
  const revision=fingerprint.digest('hex');
  if(expectedRevision!==undefined && expectedRevision!==revision)return modelCatalogChanged();
  const names:string[]=[];
  let i=offset, omittedCount=0, bytes=0;
  for(;i<hits.length&&i<offset+limit;i++){
    const name=hits[i],cost=Buffer.byteLength(JSON.stringify(name),'utf8')+1;
    // Omit an unreturnable name rather than advertise a truncated value that cannot be used.
    if(cost>nameBudget || !name || (!type && !isCatalogModelType(name))){omittedCount++;continue;}
    if(bytes+cost>pageBudget)break;
    bytes+=cost;names.push(name);
  }
  return {
    source:'live-comfyui' as const,comfyUrl:scope.endpoint,revision,total:hits.length,offset,
    ...(i<hits.length?{nextOffset:i}:{}),
    ...(omittedCount?{omittedCount}:{}),
    ...(type?{type,models:names,showing:names.length}:{folders:names}),
  };
}
