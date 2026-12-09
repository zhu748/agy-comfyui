/** Both genuine historical stores may independently contain the same workflow ID. Qualify the
 * public reference only on a real collision in the *already-authorized* pair of stores. Nothing
 * on disk is renamed, and workflow JSON/secret input values are never recursively rewritten. */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
type Obj=Record<string,any>;
export type WorkflowOrigin='legacy'|'native';
const old='wf_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const oldPattern=new RegExp('^'+old+'$','i');
const qualified=new RegExp('^(legacy|native):('+old+')$','i');
export const historicId=(s:unknown):s is string=>typeof s==='string'&&oldPattern.test(s);
export function decodeWorkflowHandle(id:unknown){
 const m=typeof id==='string'?qualified.exec(id):null;
 return m?{origin:m[1].toLowerCase() as WorkflowOrigin,id:m[2]}:null;
}
export async function intersectWorkflowIds(ids:string[],list:(offset:number)=>Promise<{workflows:Obj[],total:number}>){
 const possible=new Set(ids.filter(historicId)),found=new Set<string>();
 if(!possible.size)return found;
 let offset=0;
 do{
   const p=await list(offset);
   for(const w of p.workflows){if(possible.has(w.id))found.add(w.id);}
   offset+=p.workflows.length;
   if(!p.workflows.length||offset>=p.total||found.size===possible.size)break;
 }while(offset<500); // old archive enforces a 500-workflow hard limit
 return found;
}
export function qualifyWorkflowReply(out:CallToolResult,collisions:Set<string>):CallToolResult{
 if(!collisions.size||out.isError)return out;
 const block=out.content.find(x=>x.type==='text');
 if(!out.structuredContent&&!block)return out;
 let data:Obj;
 try{data=out.structuredContent??JSON.parse(block!.text);}catch{return out;}
 if(!data||typeof data!=='object')return out;
 // Some fast native catalog reads expose a live store record; never persist qualified handles.
 data={...data};
 if(data.workflow)data.workflow={...data.workflow};
 if(data.job)data.job={...data.job};
 for(const key of ['assets','jobs','workflows'])if(Array.isArray(data[key]))data[key]=data[key].map((x:Obj)=>({...x}));

 let edited=false;
 const qualify=(v:Obj,key:string)=>{if(typeof v[key]==='string'&&collisions.has(v[key])){
   v[key]=(v.guarded?'legacy:':'native:')+v[key];edited=true;
 }};
 const workflow=(v:Obj)=>{if(!v||typeof v!=='object')return;qualify(v,'id');qualify(v,'skillId');};
 const row=(v:Obj)=>{if(!v||typeof v!=='object')return;qualify(v,'workflowId');};
 if(data.id&&collisions.has(data.id))workflow(data);
 if(data.workflow)workflow(data.workflow);
 for(const w of data.workflows??[])workflow(w);
 if(data.job)row(data.job);
 for(const j of data.jobs??[])row(j);
 for(const o of data.assets??[])row(o);
 // Native skill read returns workflowId in the response envelope. A guarded read returns only a text/skill reference.
 row(data);
 if(!edited)return out;
 const encoded=JSON.stringify(data);
 return {...out,...(out.structuredContent?{structuredContent:data}:{}),
   content:[{type:'text',text:out.structuredContent&&encoded.length>20000?'完整结果见 structuredContent；请使用列表中消歧后的工作流 ID。':encoded},...out.content.filter(x=>x!==block)]};
}
