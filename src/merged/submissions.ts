/** Durable prompt reservations for canonical GitHub jobs; never retry a possibly accepted POST. */
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,link,readFile,writeFile,unlink,lstat} from 'node:fs/promises';
import path from 'node:path';
import locks from 'proper-lockfile';
import { atomicWriteJson } from '../config/paths.js';
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
function canonical(v:unknown):string {
  if(v===null || typeof v==='boolean' || typeof v==='string' || typeof v==='number' && Number.isFinite(v)) return JSON.stringify(v);
  if(Array.isArray(v)) return '['+v.map(canonical).join(',')+']';
  if(v && typeof v==='object') return '{'+Object.keys(v).sort().filter(k=>(v as Record<string,unknown>)[k]!==undefined).map(k=>JSON.stringify(k)+':'+canonical((v as Record<string,unknown>)[k])).join(',')+'}';
  throw Error('Generation requests must contain only JSON values.');
}
type Reservation={jobIds:string[];stoppedIndex?:number};
type Row=Reservation&{version:1;fingerprint:string};
const ID=/^job_[0-9a-f]{32}$/;
const receipt=({jobIds,stoppedIndex}:Reservation):Reservation=>({
  jobIds,...(stoppedIndex===undefined?{}:{stoppedIndex}),
});
function fingerprintFor(request:unknown,count:number) {
  if(!Number.isInteger(count)||count<1||count>8)throw Error('Invalid idempotent batch size.');
  return sha(canonical([count,request]));
}
function matchReservation(v:Row,fingerprint:string) {
  if(v.fingerprint!==fingerprint)throw Error('This submission key was already used with different generation parameters; nothing was submitted.');
  return {fresh:false,...receipt(v)};
}
function keyFile(root:string,context:string,key:string) {
  if(typeof context!=='string'||!context||context.length>1024 || typeof key!=='string'||!key.trim()||key.length>128) throw Error('Invalid Studio context or idempotency key.');
  return path.join(root,'submission-reservations-v1',sha(JSON.stringify([context,key]))+'.json');
}
async function read(file:string):Promise<Row|null>{
  try{
    const st=await lstat(file);if(!st.isFile()||st.size>2000)throw Error('Submission registry is unreadable; refusing to repeat generation.');
    const v=JSON.parse(await readFile(file,'utf8')) as Row;
    if(v.version!==1||!/^[0-9a-f]{64}$/.test(v.fingerprint)||!Array.isArray(v.jobIds)||v.jobIds.length<1||v.jobIds.length>8||v.jobIds.some(id=>!ID.test(id)))throw Error('Invalid submission reservation; refusing to repeat generation.');
    if(v.stoppedIndex!==undefined&&(!Number.isInteger(v.stoppedIndex)||v.stoppedIndex<0||v.stoppedIndex>=v.jobIds.length-1))
      throw Error('Invalid batch dispatch boundary.');
    return v;
  }catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}
}
export async function findSubmission(root:string,contextId:string,key:string):Promise<Reservation|null>{
  const v=await read(keyFile(root,contextId,key));return v?receipt(v):null;
}
/** Only the fresh immediate dispatcher can publish its stopped index. */
export async function recordSubmissionStop(root:string,contextId:string,key:string,jobIds:string[],index:number) {
  if(index<0||index>=jobIds.length-1)return;
  const file=keyFile(root,contextId,key),row=await read(file);
  if(!row||row.stoppedIndex!==undefined||row.jobIds.length!==jobIds.length||
     row.jobIds.some((id,i)=>id!==jobIds[i]))return;
  atomicWriteJson(file,{...row,stoppedIndex:index});
}
/** Read-only replay check. Missing keys must still pass live preflight before reserving. */
export async function replaySubmission(root:string,contextId:string,key:string,request:unknown,count:number):Promise<Reservation|null>{
  const existing=await read(keyFile(root,contextId,key));
  return existing?matchReservation(existing,fingerprintFor(request,count)):null;
}
export async function reserveSubmission(root:string,contextId:string,key:string,request:unknown,count:number):Promise<Reservation&{fresh:boolean}> {
  const file=keyFile(root,contextId,key),dir=path.dirname(file),fingerprint=fingerprintFor(request,count);
  await mkdir(dir,{recursive:true,mode:0o700});if(!(await lstat(dir)).isDirectory())throw Error('Invalid submission directory.');
  const same=(v:Row)=>matchReservation(v,fingerprint);
  const old=await read(file);if(old)return same(old);
  const jobIds=Array.from({length:count},()=> 'job_'+randomUUID().replaceAll('-',''));
  const row:Row={version:1,jobIds,fingerprint};
  // A same-volume hardlink publishes complete bytes without replacing a winner, including concurrent MCP processes.
  const tmp=path.join(dir,'.write-'+randomUUID());
  await writeFile(tmp,JSON.stringify(row),{flag:'wx',mode:0o600,flush:true});
  try{try {await link(tmp,file);return {fresh:true,jobIds};}
    catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;const winner=await read(file);if(!winner)throw Error('Submission reservation changed; do not resubmit.');return same(winner);}
  }finally{await unlink(tmp).catch(()=>{});}
}

/** Serialize a linked view's cross-namespace check and dispatch. The native
 * and classic engines each reserve durably, but neither owns the other's key.
 * A contending call gets an explicit not-sent result instead of waiting on a
 * foreground run. Lock each derived legacy batch key, in stable order. */
export async function withLinkedSubmissionKeys<T>(
  root: string, context: string, keys: string[], requestSignal: AbortSignal,
  dispatch: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  const dir = path.join(root, 'linked-submission-locks-v1');
  requestSignal.throwIfAborted();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw Error('Invalid linked submission lock directory.');
  const compromised = new AbortController();
  const signal = AbortSignal.any([requestSignal, compromised.signal]);
  const unlock: Array<() => Promise<void>> = [];
  try {
    for (const key of [...new Set(keys)].sort()) {
      signal.throwIfAborted();
      const file = path.join(dir, path.basename(keyFile(root, context, key)));
      try {
        unlock.push(await locks.lock(file, {
          realpath: false, retries: 0, stale: 30000, update: 10000,
          onCompromised: error => compromised.abort(error),
        }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ELOCKED') return;
        throw error;
      }
    }
    signal.throwIfAborted();
    return await dispatch(signal);
  } finally {
    for (const release of unlock.reverse()) await release().catch(() => {});
  }
}
