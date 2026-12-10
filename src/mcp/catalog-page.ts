import {createHash} from 'node:crypto';

// Merge independently sorted, authorized catalogs without loading either archive over IPC.
// Binary-search the partition at the requested offset; transfer only O(log N + page-size) rows.
export type CatalogRow = Record<string,any>;
export type CatalogPage = { rows:CatalogRow[];total:number;revision?:number;catalogStamp?:string };
export const newestFirst=(a:CatalogRow,b:CatalogRow)=>{
  const at=String(a.createdAt??''),bt=String(b.createdAt??'');
  return at>bt?-1:at<bt?1:String(a.id).localeCompare(String(b.id),'en');
};
// Keys of already filtered/sorted jobs only. Progress/output changes do not
// move this index and should not invalidate a metadata-only continuation.
export function jobCatalogStamp(rows:ReadonlyArray<{id:string;createdAt?:string}>) {
  const hash=createHash('sha256').update('job-catalog-membership/v1');
  for(const row of rows)hash.update('\n').update(JSON.stringify([row.id,row.createdAt]));
  return hash.digest('hex');
}
export async function mergeCatalogPage(native:CatalogRow[], reader:((offset:number,limit:number)=>Promise<CatalogPage>)|undefined, start:number, size:number):Promise<CatalogPage>{
  native.sort(newestFirst);
  if(!reader)return {rows:native.slice(start,start+size),total:native.length};
  if(!native.length)return reader(start,size);
  // A moving archive could shift the partition between requests. Restart once or ask
  // for a fresh page; never silently assemble a mixed-version page with skipped records.
  for (let attempt=0;attempt<2;attempt++){
    let stale=false;
    const first=await reader(0,start?1:size),total=first.total+native.length;
    if(!start)return {rows:[...native.slice(0,size),...first.rows].sort(newestFirst).slice(0,size),total,catalogStamp:first.catalogStamp};
    const load=async(o:number,n:number)=>{
      const p=o===0&&n<=first.rows.length?{...first,rows:first.rows.slice(0,n)}:await reader(o,n);
      if(p.revision!==first.revision||p.total!==first.total||p.catalogStamp!==first.catalogStamp)stale=true;
      return p.rows;
    };
    if(start>=total)return {total,rows:[],catalogStamp:first.catalogStamp};
    let lo=Math.max(0,start-first.total),hi=Math.min(start,native.length),at=lo;
    while(lo<=hi){
      at=Math.floor((lo+hi)/2);const other=start-at;
      const [l,r]= await (async()=>{
        const v=await load(Math.max(0,other-1),other?2:1);
        return other?[v[0],v[1]]:[undefined,v[0]];
      })();
      if(stale)break;
      if(at&&r&&newestFirst(native[at-1],r)>0)hi=at-1;
      else if(other&&at<native.length&&l&&newestFirst(l,native[at])>0)lo=at+1;
      else break;
    }
    if(stale)continue;
    const page=(await load(start-at,size)).concat(native.slice(at,at+size)).sort(newestFirst).slice(0,size);
    if(!stale)return {rows:page,total,catalogStamp:first.catalogStamp};
  }
  throw Error('资料库在分页时持续改变，请重新读取该页；未修改任何任务。');
}
