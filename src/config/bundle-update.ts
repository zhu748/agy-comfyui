// Each rename is on one filesystem. A journal makes partial swaps reversible
// across both ordinary exceptions and a process restart; never replace pluginRoot.
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import { atomicWriteJson } from './paths.js';

export const BUNDLE_TRANSACTION_DIR = '.agy-comfyui-bundle-transaction-v1';
const TXN = BUNDLE_TRANSACTION_DIR;
const marker = 'agy-comfyui:bundle-swap:1';
type Row = { name:string; existed:boolean };
type Journal = { marker:string; committed:boolean; rows:Row[] };
const stat = (file:string) => fs.lstatSync(file,{throwIfNoEntry:false});

// Caller holds the per-install update lock. Don't touch a directory whose
// marker/shape cannot be verified; manual intervention is safer in that case.
export function recoverBundleSwap(root:string, allowed:ReadonlySet<string>) {
  const dir=path.join(root,TXN), ds=stat(dir);
  if (!ds) return;
  if (!ds.isDirectory()) throw Error('发现无法识别的更新恢复目录，未改动：'+dir);
  const file=path.join(dir,'journal.json'), js=stat(file);
  if (!js?.isFile() || js.size>65536) throw Error('发现无法识别的更新恢复目录，未改动：'+dir);
  const j=JSON.parse(fs.readFileSync(file,'utf8')) as Journal;
  if (!j || j.marker!==marker || typeof j.committed!=='boolean' || !Array.isArray(j.rows) ||
      j.rows.length>allowed.size || new Set(j.rows.map(r=>r?.name)).size!==j.rows.length ||
      j.rows.some(r=>!r || !allowed.has(r.name) || path.basename(r.name)!==r.name || typeof r.existed!=='boolean'))
    throw Error('无法确认本次更新记录，未改动：'+dir);
  for (const n of ['old','new']) if (!stat(path.join(dir,n))?.isDirectory()) throw Error('更新恢复目录异常：'+dir);
  if (!j.committed) {
    // Validate every row before any rollback rename. Each reachable checkpoint
    // has exactly one staged/installed replacement and, when applicable, one
    // original. Missing/duplicate files cannot be safely treated as progress.
    const plan=[...j.rows].reverse().map(row=>{
      const to=path.join(root,row.name), old=path.join(dir,'old',row.name), next=path.join(dir,'new',row.name);
      const [present,original,staged]=[to,old,next].map(stat);
      const regular = [present,original,staged].every(s=>!s || s.isFile() || s.isDirectory());
      const valid = row.existed
        ? (original ? Boolean(present)!==Boolean(staged) : Boolean(present && staged))
        : (!original && Boolean(present)!==Boolean(staged));
      if (!regular || !valid) throw Error('更新恢复内容缺失或有并发修改，已保留备份与记录，请手动核对：'+row.name+' · '+dir);
      return {to,old,next,present,original,existed:row.existed};
    });
    for (const {to,old,next,present,original,existed} of plan) {
      if (original) {
        // Move the replacement aside rather than deleting the only copy.
        if (present) fs.renameSync(to,next);
        fs.renameSync(old,to);
      } else if (!existed && present) {
        fs.renameSync(to,next);
      }
    }
  }
  // Detach the logical transaction atomically before recursive cleanup. A
  // crash during cleanup cannot leave a missing journal in the active slot.
  const detached=path.join(root,'.agy-comfyui-finished-'+randomUUID());
  fs.renameSync(dir,detached);
  try { fs.rmSync(detached,{recursive:true,force:true}); } catch { /* inert backup, may be removed manually */ }
}

export function swapBundleEntries(root:string, stage:string, allowed:ReadonlySet<string>, selected:string[]) {
  recoverBundleSwap(root,allowed);
  const rows = selected.filter(name=>allowed.has(name) && stat(path.join(stage,name))).map(name=>{
    const s=stat(path.join(root,name));
    if (s && !s.isFile() && !s.isDirectory()) throw Error('更新目标不是普通文件或目录：'+name);
    return {name,existed:!!s};
  });
  // Prepare without touching the installation. Interrupted preparation is
  // inert and never confused with a transaction that moved installation files.
  const prep=fs.mkdtempSync(path.join(root,'.agy-comfyui-preparing-')), active=path.join(root,TXN);
  let activating=false;
  try {
    fs.mkdirSync(path.join(prep,'old'));fs.mkdirSync(path.join(prep,'new'));
    for(const {name} of rows) fs.cpSync(path.join(stage,name),path.join(prep,'new',name),{recursive:true,errorOnExist:true,force:false});
    atomicWriteJson(path.join(prep,'journal.json'),{marker,committed:false,rows});
    fs.renameSync(prep,active);activating=true;
    for(const {name,existed} of rows){
      const dest=path.join(root,name);
      if(existed) fs.renameSync(dest,path.join(active,'old',name));
      else if(stat(dest)) throw Error('更新期间目标发生变化：'+name);
      fs.renameSync(path.join(active,'new',name),dest);
    }
    atomicWriteJson(path.join(active,'journal.json'),{marker,committed:true,rows});
    recoverBundleSwap(root,allowed);
  } catch (cause) {
    if (activating) {
      try { recoverBundleSwap(root,allowed); }
      catch (recovery) { throw new Error('更新恢复未完成；已保留备份与记录：'+active,{cause:new AggregateError([cause,recovery])}); }
    }
    throw cause;
  } finally {
    if(!activating) fs.rmSync(prep,{recursive:true,force:true});
  }
}
