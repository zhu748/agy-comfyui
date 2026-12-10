import { createHmac } from 'node:crypto';

// Saved-workflow listings are inventories, not copies of saved parameters.
// Keep exact actionable identifiers; never replace an oversized key with an
// invented prefix a later get_workflow or execution request cannot use.
type Row = Record<string, any>;
const byteSize=(value:unknown)=>Buffer.byteLength(JSON.stringify(value),'utf8');
const fitName=(key:unknown):key is string=>typeof key==='string'&&byteSize(key)<=1024;
const date=(t:unknown)=>typeof t==='number'&&Number.isFinite(t)&&Math.abs(t)<=8.64e15?new Date(t).toISOString():undefined;

export function workflowCatalogRow(value:Row, guarded=false) {
  const keys:string[]=guarded?(value.parameters??[]).slice(0,24).map((p:Row)=>p.key):value.paramKeys??[];
  const slots:string[]=guarded?[]:value.loadAreaSlots??[];
  return {
    id:value.id, skillId:value.skillId??value.id,
    name:String(value.name??'').slice(0,180), category:String(value.category??'').slice(0,100),
    description:String(value.description??'').slice(0,384),
    tags:(value.tags??[]).slice(0,16).map((s:unknown)=>String(s).slice(0,64)),
    sourceFormat:guarded?'api':value.sourceFormat,
    verified:guarded?false:value.verified,updatedAt:guarded?date(value.createdAt):value.updatedAt,
    paramKeys:keys.filter(fitName),paramKeyCount:guarded?value.parameters?.length:value.paramKeyCount,
    loadAreaSlots:slots.filter(fitName),loadAreaSlotCount:guarded?0:value.loadAreaSlotCount,
    ...(guarded?{guarded:true,nodeCount:value.nodeCount}:{}),
  };
}

export function boundWorkflowPage(rows:Row[]) {
  let size=0,end=0;
  // Also reserve space for the worst pretty-print expansion and qualifying
  // a collided historical ID. Never split a row or skip it silently.
  for(const row of rows){
    const cost=byteSize(row)+128;
    if(size+cost>144*1024 && end>0)break;
    size+=cost;end++;
  }
  return rows.slice(0,end);
}

export const userDataCatalogChanged = () => ({code:'USERDATA_CATALOG_CHANGED',
  error:'The Desktop workflow filename listing or device selection changed. Drop the previous page and restart at comfyUserDataOffset:0.'});

export function userDataWorkflowPage(filenames:string[], offset:number, limit:number,
  scope:{key:Buffer;endpoint:string;epoch:number}, maxObserved:number, expectedRevision?:string) {
  // Names are relative and exact. The revision describes only the observed
  // filename listing; it never proves that the contents of a file are unchanged.
  const ordered=[...filenames].sort();
  const digest=createHmac('sha256',scope.key).update(JSON.stringify(['userdata-workflow-filenames/v1',scope.endpoint,scope.epoch]));
  for(const filename of ordered)digest.update('\n').update(JSON.stringify(filename));
  const comfyUserDataRevision=digest.digest('hex');
  if(expectedRevision!==undefined&&expectedRevision!==comfyUserDataRevision)return userDataCatalogChanged();
  let i=offset,bytes=0,omitted=0;
  const rows:string[]=[];
  for(;i<ordered.length&&i<offset+limit;i++){
    const cost=byteSize(ordered[i])+4;
    if(cost>8192){omitted++;continue;}
    if(bytes+cost>32*1024)break;
    bytes+=cost;rows.push(ordered[i]);
  }
  return {comfyUserDataWorkflows:rows,comfyUserDataOffset:offset,comfyUserDataListedCount:ordered.length,comfyUserDataRevision,
    ...(ordered.length>=maxObserved?{comfyUserDataMayBeTruncated:true}:{}),
    ...(i<ordered.length?{comfyUserDataNextOffset:i}:{}),...(omitted?{comfyUserDataOmittedCount:omitted}:{})};
}
