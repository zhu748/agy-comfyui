/** A reserved job ID is not proof that a local job record exists (let alone that
 * ComfyUI accepted it). Only a materialized job/batch may resolve recovery. */
export interface SubmissionLookup {
  found?: boolean;
  ambiguous?: boolean;
  job?: { id?: string; submissionStatus?: string; error?: { message?: string } };
  batch?: { id?: string };
  jobIds?: string[];
  pendingConfirmation?: boolean;
}

export type SubmissionRecovery =
  | { state: "recorded"; jobId: string }
  | { state: "recorded"; batchId: string }
  | { state: "ambiguous" | "pending" | "unrecorded" };

export function classifySubmission(reply: SubmissionLookup): SubmissionRecovery {
  if (reply.ambiguous) return { state: "ambiguous" };
  if (reply.found === false) return { state: "unrecorded" };
  if (typeof reply.job?.id === "string" && reply.job.id) {
    return { state: "recorded", jobId: reply.job.id };
  }
  if (typeof reply.batch?.id === "string" && reply.batch.id) {
    return { state: "recorded", batchId: reply.batch.id };
  }
  return { state: "pending" };
}
