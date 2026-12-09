/** Native revision values are exact ISO timestamps on the wire, not local clock estimates. */
export function workflowRevision(value: unknown): string | undefined {
  return typeof value==="string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) ? value : undefined;
}

/** An explicit refusal is not a lost acknowledgment. Match the workflow
 * and requested revision before treating it as proof this call did not submit. */
export function workflowRevisionRefusal(data: unknown, workflowId: string, expected?: string): boolean {
  if(!expected || !data || typeof data!=="object")return false;
  const result=data as Record<string,unknown>;
  const nativeCollision=/^native:(wf_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.exec(workflowId)?.[1];
  return result.code==="WORKFLOW_REVISION_MISMATCH" && result.submitted===false &&
    (result.workflowId===workflowId || nativeCollision!==undefined && result.workflowId===nativeCollision) &&
    result.expectedWorkflowUpdatedAt===expected &&
    !result.job && !result.batch && !result.replayed && (!Array.isArray(result.jobIds) || result.jobIds.length===0);
}
