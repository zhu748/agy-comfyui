/** The previous releases' durable records are projected into the original GitHub Studio rows; never enumerate studios. */
type Any = Record<string,any>;
const date=(t:unknown)=>typeof t==='number' && Number.isFinite(t) && t>=0 && t<=8.64e15?new Date(t).toISOString():undefined;
const jobPattern='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',refRe=new RegExp('^m_('+jobPattern+')_([0-9a-f]{24})$','i');
export function parseAsset(id:unknown):{jobId:string;outputId:string}|undefined{const m=typeof id==='string'?refRe.exec(id):null;return m?{jobId:m[1],outputId:m[2]}:undefined;}
const mappedStatus:Record<string,string>={submitting:'queued',queued:'queued',running:'running',succeeded:'completed',failed:'failed',cancelled:'canceled',unknown:'unresolved'};
export function projectAssets(j:Any):Any[]{return (Array.isArray(j.outputs)?j.outputs:[]).map((o:Any)=>({
  id:'m_'+j.id+'_'+o.id,assetId:'m_'+j.id+'_'+o.id,outputId:o.id,jobId:j.id,promptId:j.promptId||'',
  filename:o.filename,subfolder:o.subfolder||'',type:o.type,kind:o.kind,mimeType:o.mime,nodeId:o.nodeId,workflowId:j.workflowId,
  workflowName:j.label,createdAt:date(j.finishedAt??j.createdAt),paramsSummary:j.params,guarded:true,
}));}
export function projectJob(j:Any):Any{
  const status=mappedStatus[j.status]||'unresolved',finished=status==='completed',n=Number.isInteger(j.step)&&Number.isInteger(j.totalSteps)&&j.totalSteps>0;
  const known=n && j.step>=0 && j.step<=j.totalSteps, percent=finished?100:known?Math.round(j.step*100/j.totalSteps):null;
  return {id:j.id,promptId:j.promptId,workflowId:j.workflowId,workflowName:j.label||'ComfyUI',mode:'async',status,guarded:true,
    createdAt:date(j.createdAt),startedAt:date(j.startedAt),completedAt:date(j.finishedAt),
    durationMs:typeof j.finishedAt==='number'?Math.max(0,j.finishedAt-(j.startedAt??j.createdAt)):undefined,
    progress:{percent,isDeterminate:percent!==null,step:j.step,maxSteps:j.totalSteps,currentNodeId:j.nodeId,currentNodeType:j.nodeType,
      label:finished?'已完成':status==='unresolved'?'结果待确认':known?(j.nodeType||'当前节点')+' · '+j.step+'/'+j.totalSteps:status==='queued'?'排队中':status==='failed'?'失败':status==='canceled'?'已取消':(j.nodeType||'运行中')},
    hasPreview:!!j.hasPreview,previewRevision:j.previewRevision,paramsUsed:j.params||{},outputs:projectAssets(j),error:j.error?{message:String(j.error)}:undefined};
}
const kinds:Record<string,string>={positive:'positive_prompt',negative:'negative_prompt',prompt:'string',batch:'batch_size',option:'string'};
export function projectFlow(w:Any):Any{
  const params=(Array.isArray(w.parameters)?w.parameters:[]).map((p:Any)=>({key:p.key,nodeId:p.nodeId,nodeType:w.graph?.[p.nodeId]?.class_type||'',inputName:p.input,label:p.label||p.key,labelZh:p.label||p.key,
    kind:kinds[p.kind]||p.kind,valueType:p.integer?'integer':p.type,defaultValue:p.value,currentValue:p.value,min:p.min,max:p.max,choices:p.options}));
  return {id:w.id,name:w.name,category:w.category,tags:w.tags||[],description:w.description,sourceFormat:'api',nodeCount:w.nodeCount,params,loadArea:[],
    skillId:w.id,skillFiles:Array.isArray(w.referenceNames)?['SKILL.md',...w.referenceNames]:[],verified:false,guarded:true,createdAt:date(w.createdAt),updatedAt:date(w.createdAt),...(w.graph?{apiPrompt:w.graph}:{} )};
}
