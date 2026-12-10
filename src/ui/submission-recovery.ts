/** A reserved job ID is not proof that a local job record exists (let alone that
 * ComfyUI accepted it). Only a materialized job/batch may resolve recovery. */
export interface SubmissionLookup {
  found?: boolean;
  ambiguous?: boolean;
  job?: { id?: string; status?: string; submissionStatus?: string; error?: { message?: string } };
  batch?: { id?: string };
  jobIds?: string[];
  pendingConfirmation?: boolean;
  code?: string;
  stopReason?: string;
  batchCount?: number;
  failedBatchIndex?: number;
  remainingUnattempted?: number;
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

export function refusedBeforeSubmission(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const result = data as Record<string, unknown>;
  return (result.code === "WORKFLOW_PLAN_CHANGED" || result.code === "INVALID_LOAD_AREA" ||
    result.code === "MODEL_INVENTORY_UNAVAILABLE" || result.code === "MISSING_MODEL") &&
    result.submitted === false && result.reservationRetained !== true && result.mediaUploadAttempted !== true &&
    result.pendingConfirmation !== true && result.jobIds === undefined;
}

export function jobSubmissionState(reply: SubmissionLookup): "recorded" | "unconfirmed" | "rejected" {
  if (reply.pendingConfirmation || reply.job?.submissionStatus === "unconfirmed" ||
      (!reply.job?.submissionStatus && reply.job?.status === "unresolved")) return "unconfirmed";
  return reply.job?.submissionStatus === "rejected" ? "rejected" : "recorded";
}

/** An immediate native batch may return a local job for its first entry
 * without dispatching the whole batch. Reserved IDs are not job evidence. */
export function nativeBatchStop(reply: SubmissionLookup, count: number) {
  const index = reply.failedBatchIndex;
  if (reply.code !== "BATCH_DISPATCH_INTERRUPTED" || reply.batch || reply.batchCount !== count ||
      count < 2 || count > 8 || typeof index !== "number" || !Number.isInteger(index) ||
      index < 0 || index >= count || reply.remainingUnattempted !== count - index - 1) return;
  return { entry: index + 1, remaining: reply.remainingUnattempted, reason: reply.stopReason };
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

export type LegacyBatchStop = {
  stoppedIndex: number;
  notAttempted: number;
  stoppedKey: string;
  stoppedJobId?: string;
  jobIds: string[];
};

/** A legacy batch submits sequentially and uses a distinct key for each
 * entry. Recover the stopped entry, never mistake entry zero for the batch. */
export function legacyBatchStop(data: unknown, key: string, count: number): LegacyBatchStop | undefined {
  if (!data || typeof data !== "object" || !Number.isInteger(count) || count < 2 || count > 8) return;
  const result = data as Record<string,unknown>, index = result.stoppedIndex;
  if (result.code !== "LEGACY_BATCH_STOPPED" || result.batchCount !== count ||
      typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count ||
      result.notAttemptedInThisCall !== count-index-1 || !Array.isArray(result.entries) || result.entries.length !== index+1) return;
  const ids:string[] = [];
  const entryKey = (i:number) => i ? `${key}:${i}` : key;
  for (let i=0;i<=index;i++) {
    const item=result.entries[i];
    if (!item || item.index !== i || item.idempotencyKey !== entryKey(i)) return;
    if (i===index && item.jobId===undefined) break;
    if (typeof item.jobId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(item.jobId) || ids.includes(item.jobId)) return;
    ids.push(item.jobId);
  }
  return {stoppedIndex:index,notAttempted:count-index-1,stoppedKey:entryKey(index),stoppedJobId:ids[index],jobIds:ids};
}
