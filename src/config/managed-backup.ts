import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isWithinDir} from './paths.js';

const receiptName='agy-comfyui.install-receipt.json';
// A rollback snapshot reproduces the exact installer payload submitted to the
// native CLI, including its original receipt (and only its enabled components).
export function snapshotManagedInstall(root:string,updates:string) {
  if(isWithinDir(root,updates)) throw Error('更新备份目录不能位于当前安装目录内。');
  const receiptPath=path.join(root,receiptName);
  const stat=fs.lstatSync(receiptPath);
  if(!stat.isFile() || stat.size>16*1024*1024) throw Error('当前安装收据不可核验，未卸载。');
  const bytes=fs.readFileSync(receiptPath);
  const receipt=JSON.parse(bytes.toString('utf8'));
  if(receipt.id!=='agy-comfyui' || !receipt.files || typeof receipt.files!=='object' || Array.isArray(receipt.files))
    throw Error('当前安装收据无效，未卸载。');
  fs.mkdirSync(updates,{recursive:true,mode:0o700});
  const backup=fs.mkdtempSync(path.join(updates,'rollback-'));
  try {
    let count=0;
    const copy=(rel:string)=>{
      const target=path.join(backup,rel), source=path.join(root,rel);
      for(const leaf of fs.readdirSync(source)) {
        const r=rel ? rel+'/'+leaf : leaf;
        if(r===receiptName) continue;
        const inPath=path.join(source,leaf),out=path.join(target,leaf),s=fs.lstatSync(inPath);
        const key=s.isDirectory()?r+'/':r;
        if(!Object.hasOwn(receipt.files,key))throw Error('安装内容与原收据不一致，未卸载。');
        const expected=receipt.files[key];
        if(s.isDirectory() && expected==='directory') {fs.mkdirSync(out,{mode:0o700}); count++; copy(r);}
        else if(s.isFile() && typeof expected==='string' && /^[a-f0-9]{64}$/.test(expected)){
          fs.copyFileSync(inPath,out,fs.constants.COPYFILE_EXCL);
          if(createHash('sha256').update(fs.readFileSync(out)).digest('hex')!==expected)
            throw Error('安装备份未通过原始校验，未卸载。');
          count++;
        } else throw Error('安装备份发现非普通文件，未卸载。');
      }
    };
    copy('');
    if(count!==Object.keys(receipt.files).length) throw Error('安装备份缺少原收据条目，未卸载。');
    fs.writeFileSync(path.join(backup,receiptName),bytes,{flag:'wx',mode:0o600});
    return backup;
  } catch(error) { fs.rmSync(backup,{recursive:true,force:true}); throw error; }
}

// Never delete or overwrite an ambiguous installation to force a rollback. On
// hard termination or a conflicting host record, the verified backup persists.
export function managedHandoff(backup:string, change:()=>void, targetFree:()=>boolean, restore:()=>void) {
  const cleanup = () => {
    try {
      fs.rmSync(backup,{recursive:true,force:true,maxRetries:3,retryDelay:80});
      return undefined;
    } catch {
      // A successful installation/restoration must not be reported as failed
      // just because the OS still holds a temporary backup file open.
      return '临时回退备份未能完全清理，可在关闭相关进程后手动清理：'+backup;
    }
  };
  try { change(); }
  catch(cause) {
    try {
      if (!targetFree()) throw Error('宿主中已有同名条目，不自动覆盖。');
      restore();
    } catch(recovery) {
      throw new Error('受管更新中断，未覆盖现有安装。已保留经校验的原版备份：'+backup,
        {cause:new AggregateError([cause,recovery])});
    }
    const warning = cleanup();
    throw new Error('受管更新失败，原版已从校验过的备份恢复。'+(warning??''),{cause});
  }
  return cleanup();
}
