/** A reserved job ID is not proof that a local job record exists (let alone that
 * ComfyUI accepted it). Only a materialized job/batch may resolve recovery. */
export interface SubmissionLookup {
  found?: boolean;
  ambiguous?: boolean;
  job?: { id?: string; status?: string; submissionStatus?: string; error?: { message?: string } };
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

export function recordedRejection(data: unknown): SubmissionLookup | undefined {
  if (!data || typeof data !== "object") return;
  const reply = data as SubmissionLookup;
  const result = classifySubmission(reply);
  return result.state === "recorded" && "jobId" in result && reply.job?.submissionStatus === "rejected"
    ? reply : undefined;
}

export function jobSubmissionState(reply: SubmissionLookup): "recorded" | "unconfirmed" | "rejected" {
  if (reply.pendingConfirmation || reply.job?.submissionStatus === "unconfirmed" ||
      (!reply.job?.submissionStatus && reply.job?.status === "unresolved")) return "unconfirmed";
  return reply.job?.submissionStatus === "rejected" ? "rejected" : "recorded";
}

/** This identity stays inside the mounted view. Compare the actual request,
 * including run options, template version and endpoint. Sort record keys so a
 * remove/re-add of the same override can recover the same submission. */
export function workflowIntentIdentity(
  runArguments: Record<string, unknown>, workflowRevision: string | undefined, endpoint: string | undefined,
): string {
  return JSON.stringify([workflowRevision, endpoint, runArguments], (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : value,
  );
}
