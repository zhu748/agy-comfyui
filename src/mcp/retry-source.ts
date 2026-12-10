import { createHash } from 'node:crypto';
import type { ComfyJob } from '../shared/types.js';

export const retrySourceRevisionPattern = /^[a-f0-9]{64}$/;
export const hasRetrySource = (job: ComfyJob) =>
  ['failed','completed','canceled'].includes(job.status) && !!job.promptGraph &&
  !job.comfyEndpointInferred && !!job.comfyUrl;

// Output/text enrichment can update an archived row without changing what a
// retry would send. Fingerprint the source identity and actual execution inputs,
// not the record's general revision or any mutable output metadata.
export const retrySourceFingerprint=(job:ComfyJob)=>createHash('sha256').update(JSON.stringify([
  job.id,job.promptId,job.clientId??null,job.studioScope??null,job.conversationId??null,job.comfyUrl??null,
  job.comfyEndpointInferred===true,job.status,job.createdAt,job.workflowId??null,job.workflowName,job.mode,
  job.outputNodes??null,job.paramsUsed??null,job.promptGraph??null,
])).digest('hex');
