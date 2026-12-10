import {createHmac} from 'node:crypto';

const maxClassUnits = 256;
const pageBudget = 60 * 1024;
const maxRowBytes = 2048;

export const isCatalogClass = (value: string) => value.length > 0 && value.length <= maxClassUnits &&
  value !== '.' && value !== '..' && !/[\u0000-\u001f\u007f]/u.test(value);

export const nodeCatalogChanged = (choices = false) => ({
  code: choices ? 'NODE_CHOICES_CHANGED' : 'NODE_CATALOG_CHANGED',
  error: 'The node catalog, filter, or selected ComfyUI changed. Drop the prior page and start at offset 0 on the intended device.',
});

type CatalogScope = { key:Buffer; endpoint:string; epoch:number };
type Query = { search?:string;category?:string;offset:number;limit:number;expectedRevision?:string };
const asText = (value:unknown) => typeof value==='string'?value:'';

export function liveNodeCatalog(catalog:Record<string,unknown>, query:Query, scope:CatalogScope) {
  const {offset,limit,expectedRevision}=query;
  const search=query.search?.toLowerCase()??'';
  const category=query.category?.toLowerCase()??'';
  const fingerprint=createHmac('sha256',scope.key).update(JSON.stringify([
    'agy-node-catalog-v1',scope.endpoint,scope.epoch,search,category,
  ]));
  const classes=Object.keys(catalog).sort();
  const nodes: {classType:string;displayName?:string;category?:string;outputNode:boolean}[]=[];
  let matched=0, next=offset, omittedCount=0, bytes=0, pageEnded=false;
  for(const classType of classes){
    const def=catalog[classType] as Record<string,unknown>|null|undefined;
    const displayName=asText(def?.display_name), nodeCategory=asText(def?.category);
    if(category && !nodeCategory.toLowerCase().startsWith(category))continue;
    if(search && !classType.toLowerCase().includes(search) && !displayName.toLowerCase().includes(search) &&
      !nodeCategory.toLowerCase().includes(search))continue;
    const row={classType,displayName:displayName||undefined,category:nodeCategory||undefined,outputNode:def?.output_node===true};
    const encoded=JSON.stringify(row);
    fingerprint.update('\n').update(encoded);
    const index=matched++;
    if(index<offset||index>=offset+limit||pageEnded)continue;
    const cost=Buffer.byteLength(encoded,'utf8')+40; // reserve indentation and separators
    // Do not invent a shortened classType that would fail the exact lookup.
    if(!isCatalogClass(classType)||cost>maxRowBytes){omittedCount++;next=index+1;continue;}
    if(bytes+cost>pageBudget){pageEnded=true;continue;}
    bytes+=cost;nodes.push(row);next=index+1;
  }
  const revision=fingerprint.digest('hex');
  if(expectedRevision!==undefined&&expectedRevision!==revision)return nodeCatalogChanged();
  return {source:'live-comfyui' as const,comfyUrl:scope.endpoint,revision,totalInstalled:classes.length,
    matched,total:matched,nodes,offset,...(next<matched?{nextOffset:next}:{}),...(omittedCount?{omittedCount}:{})};
}
