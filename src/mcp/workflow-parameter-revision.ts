import { createHmac } from 'node:crypto';
import type { WorkflowRecord } from '../shared/types.js';
import type { WorkflowParameterPageOptions } from '../workflows/parameter-page.js';

type PageQuery = WorkflowParameterPageOptions & { includeSeedRange?: boolean };
type Device = { endpoint: string; epoch: number };

/** Process-local consistency check, not a durable workflow ID or execution grant. */
export function workflowParameterRevision(key:Buffer, workflow:WorkflowRecord, query:PageQuery,
  device?:Device, catalog?:Record<string,unknown>) {
  const digest=createHmac('sha256',key).update(JSON.stringify([
    'workflow-parameter-page/v1',workflow.id,workflow.updatedAt,
    query.search?.trim().toLowerCase() || '',query.kind ?? null,
    query.exactKeys===undefined ? null : [...new Set(query.exactKeys)].sort(),
    query.includeChoices===true,query.includeSeedRange===true,
    device?.endpoint ?? null,device?.epoch ?? null,catalog!==undefined,
  ]));
  if(catalog){
    // Choice order is material, including changes on an as-yet unread page.
    // Scope the body to this template's parameter classes; never hash tools or
    // classes unrelated to the template, or add raw catalogue data to the reply.
    const classes=[...new Set(workflow.params.flatMap(p=>typeof p?.nodeType==='string'?[p.nodeType]:[]))].sort();
    for(const name of classes){
      const def=Object.hasOwn(catalog,name) ? catalog[name] : undefined;
      const input=def!==null && typeof def==='object' && !Array.isArray(def) && Object.hasOwn(def,'input')
        ? (def as Record<string,unknown>).input : null;
      digest.update('\n').update(JSON.stringify([name,input]));
    }
  }
  return digest.digest('hex');
}
