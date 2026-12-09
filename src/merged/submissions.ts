/** Durable prompt reservations for canonical GitHub jobs; never retry a possibly accepted POST. */
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,link,readFile,writeFile,unlink,lstat} from 'node:fs/promises';
import path from 'node:path';
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
function canonical(v:unknown):string {
  if(v===null || typeof v==='boolean' || typeof v==='string' || typeof v==='number' && Number.isFinite(v)) return JSON.stringify(v);
  if(Array.isArray(v)) return '['+v.map(canonical).join(',')+']';
  if(v && typeof v==='object') return '{'+Object.keys(v).sort().filter(k=>(v as Record<string,unknown>)[k]!==undefined).map(k=>JSON.stringify(k)+':'+canonical((v as Record<string,unknown>)[k])).join(',')+'}';
  throw Error('Generation requests must contain only JSON values.');
}
type Row={version:1;fingerprint:string;jobIds:string[]};
const ID=/^job_[0-9a-f]{32}$/;
function fingerprintFor(request:unknown,count:number) {
  if(!Number.isInteger(count)||count<1||count>8)throw Error('Invalid idempotent batch size.');
  return sha(canonical([count,request]));
}
function matchReservation(v:Row,fingerprint:string) {
  if(v.fingerprint!==fingerprint)throw Error('This submission key was already used with different generation parameters; nothing was submitted.');
  return {fresh:false,jobIds:v.jobIds};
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
    return v;
  }catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}
}
export async function findSubmission(root:string,contextId:string,key:string):Promise<{jobIds:string[]}|null>{
  const v=await read(keyFile(root,contextId,key));return v?{jobIds:v.jobIds}:null;
}
/** Read-only replay check. Missing keys must still pass live preflight before reserving. */
export async function replaySubmission(root:string,contextId:string,key:string,request:unknown,count:number):Promise<{jobIds:string[]}|null>{
  const existing=await read(keyFile(root,contextId,key));
  return existing?matchReservation(existing,fingerprintFor(request,count)):null;
}
export async function reserveSubmission(root:string,contextId:string,key:string,request:unknown,count:number):Promise<{fresh:boolean;jobIds:string[]}> {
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
