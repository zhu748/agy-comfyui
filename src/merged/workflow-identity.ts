/** Both authorized historical stores may contain the same workflow ID. Qualify a reference on a
 * known collision, or preserve known provenance when verifying overlap after a successful dispatch
 * is not possible. Never rename on disk or recursively rewrite workflow JSON/input values. */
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
 const seen=new Set<string>();
 let offset=0,total:number|undefined;
 do{
   const p=await list(offset);
   // Reject an incomplete/moving catalog instead of claiming absence.
   if(!Array.isArray(p.workflows)||!Number.isSafeInteger(p.total)||p.total<0||p.total>500||
     (total!==undefined&&total!==p.total)||offset+p.workflows.length>p.total||(!p.workflows.length&&offset<p.total))
     throw Error('Legacy workflow index did not return a complete page.');
   total=p.total;
   for(const w of p.workflows){
     if(typeof w?.id!=='string'||seen.has(w.id))throw Error('Legacy workflow index changed during lookup.');
     seen.add(w.id);
     if(possible.has(w.id))found.add(w.id);
   }
   offset+=p.workflows.length;
   if(!p.workflows.length||offset>=p.total||found.size===possible.size)break;
 }while(offset<500); // old archive enforces a 500-workflow hard limit
 return found;
}
function replyData(out:CallToolResult):Obj|undefined{
 if(out.isError)return undefined;
 const block=out.content.find(x=>x.type==='text');
 if(!out.structuredContent&&!block)return undefined;
 try{
   const data=out.structuredContent??JSON.parse(block!.text);
   return data&&typeof data==='object'&&!Array.isArray(data)?data:undefined;
 }catch{return undefined;}
}
function workflowReferences(data:Obj,visit:(v:Obj,key:string)=>void){
 const workflow=(v:Obj)=>{if(v&&typeof v==='object'){visit(v,'id');visit(v,'skillId');}};
 const row=(v:Obj)=>{if(v&&typeof v==='object')visit(v,'workflowId');};
 workflow(data);
 workflow(data.workflow);
 for(const w of Array.isArray(data.workflows)?data.workflows:[])workflow(w);
 row(data.job);
 for(const j of Array.isArray(data.jobs)?data.jobs:[])row(j);
 for(const o of Array.isArray(data.assets)?data.assets:[])row(o);
 // Native skill reads and control receipts can return the reference at the top level.
 row(data);
}
export function replyWorkflowReferences(out:CallToolResult){
 const data=replyData(out),references={native:new Set<string>(),legacy:new Set<string>()};
 if(data)workflowReferences(data,(v,k)=>{if(historicId(v[k]))references[v.guarded?'legacy':'native'].add(v[k]);});
 return references;
}
export function qualifyWorkflowReply(out:CallToolResult,collisions:Set<string>):CallToolResult{
 if(!collisions.size)return out;
 let data=replyData(out);
 if(!data)return out;
 const block=out.content.find(x=>x.type==='text');
 // Some fast native catalog reads expose a live store record; never persist qualified handles.
 data={...data};
 if(data.workflow)data.workflow={...data.workflow};
 if(data.job)data.job={...data.job};
 for(const key of ['assets','jobs','workflows'])if(Array.isArray(data[key]))data[key]=data[key].map((x:Obj)=>({...x}));

 let edited=false;
 const qualify=(v:Obj,key:string)=>{if(typeof v[key]==='string'&&collisions.has(v[key])){
   v[key]=(v.guarded?'legacy:':'native:')+v[key];edited=true;
 }};
 workflowReferences(data,qualify);
 if(!edited)return out;
 const encoded=JSON.stringify(data);
 return {...out,...(out.structuredContent?{structuredContent:data}:{}),
   content:[{type:'text',text:out.structuredContent&&encoded.length>20000?'完整结果见 structuredContent；请使用列表中消歧后的工作流 ID。':encoded},...out.content.filter(x=>x!==block)]};
}
