/** The previous releases' durable records are projected into the original GitHub Studio rows; never enumerate studios. */
type Any = Record<string,any>;
const date=(t:unknown)=>typeof t==='number' && Number.isFinite(t) && t>=0 && t<=8.64e15?new Date(t).toISOString():undefined;
const jobPattern='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',refRe=new RegExp('^m_('+jobPattern+')_([0-9a-f]{24})$','i');
export function parseAsset(id:unknown):{jobId:string;outputId:string}|undefined{const m=typeof id==='string'?refRe.exec(id):null;return m?{jobId:m[1],outputId:m[2]}:undefined;}
// The compatibility engine has reserved an ID, but may not have a device ACK.
const mappedStatus:Record<string,string>={submitting:'unresolved',queued:'queued',running:'running',succeeded:'completed',failed:'failed',cancelled:'canceled',unknown:'unresolved'};
export const projectJobStatus=(status:unknown)=>typeof status==='string'&&Object.hasOwn(mappedStatus,status)?mappedStatus[status]:'unresolved';
export function projectAssets(j:Any):Any[]{return (Array.isArray(j.outputs)?j.outputs:[]).map((o:Any)=>({
  id:'m_'+j.id+'_'+o.id,assetId:'m_'+j.id+'_'+o.id,outputId:o.id,jobId:j.id,promptId:j.promptId||'',
  filename:o.filename,subfolder:o.subfolder||'',type:o.type,kind:o.kind,mimeType:o.mime,nodeId:o.nodeId,workflowId:j.workflowId,
  workflowName:j.label,createdAt:date(j.finishedAt??j.createdAt),paramsSummary:j.params,guarded:true,
}));}
export function projectJob(j:Any):Any{
  const status=projectJobStatus(j.status),finished=status==='completed';
  // Legacy progress.value/max describes one node, not the entire graph. Reaching
  // max may be followed by additional sampling, decoding, saving, or an error.
  const steps=status==='running' && Number.isFinite(j.step) && Number.isFinite(j.totalSteps)
    && j.totalSteps>0 && j.step>=0 && j.step<=j.totalSteps;
  const label=finished?'已完成':status==='unresolved'?'结果待确认':status==='queued'?'排队中':
    status==='failed'?'失败':status==='canceled'?'已取消':steps?(j.nodeType||'当前节点')+' · '+j.step+'/'+j.totalSteps:(j.nodeType||'运行中');
  return {id:j.id,promptId:j.promptId,workflowId:j.workflowId,workflowName:j.label||'ComfyUI',mode:'async',status,guarded:true,
    createdAt:date(j.createdAt),startedAt:date(j.startedAt),completedAt:date(j.finishedAt),
    durationMs:typeof j.finishedAt==='number'?Math.max(0,j.finishedAt-(j.startedAt??j.createdAt)):undefined,
    progress:{percent:finished?100:null,isDeterminate:finished,...(steps?{step:j.step,maxSteps:j.totalSteps}:{}),
      ...(status==='running'?{currentNodeId:j.nodeId,currentNodeType:j.nodeType}:{}),label},
    hasPreview:!!j.hasPreview,previewRevision:j.previewRevision,paramsUsed:j.params||{},outputs:projectAssets(j),error:j.error?{message:String(j.error)}:undefined};
}
const kinds:Record<string,string>={positive:'positive_prompt',negative:'negative_prompt',prompt:'string',batch:'batch_size',option:'string'};
export function projectFlow(w:Any):Any{
  const params=(Array.isArray(w.parameters)?w.parameters:[]).map((p:Any)=>({key:p.key,nodeId:p.nodeId,nodeType:w.graph?.[p.nodeId]?.class_type||'',inputName:p.input,label:p.label||p.key,labelZh:p.label||p.key,
    kind:kinds[p.kind]||p.kind,valueType:p.integer?'integer':p.type,defaultValue:p.value,currentValue:p.value,min:p.min,max:p.max,choices:p.options}));
  return {id:w.id,name:w.name,category:w.category,tags:w.tags||[],description:w.description,sourceFormat:'api',nodeCount:w.nodeCount,params,loadArea:[],
    skillId:w.id,skillFiles:Array.isArray(w.referenceNames)?['SKILL.md',...w.referenceNames]:[],verified:false,guarded:true,createdAt:date(w.createdAt),updatedAt:date(w.createdAt),...(w.graph?{apiPrompt:w.graph}:{} )};
}
