import { isTerminal } from "../jobs/job-manager.js";
import type { ComfyJob } from "../shared/types.js";

/** A reservation says which IDs belong to the request, not whether each POST reached ComfyUI. */
export function localReservationEntries(jobIds: readonly string[], evidence: readonly (ComfyJob | undefined)[], stoppedIndex?: number) {
  return jobIds.map((jobId, index) => {
    const job = evidence[index], identity = { jobId, index };
    if (job?.id !== jobId) return { ...identity, submissionStatus:
      stoppedIndex!==undefined&&index>stoppedIndex ? "not_attempted" as const : "reservation_only" as const };
    if (job.pendingPromptAck && job.submissionStatus !== "rejected")
      return { ...identity, submissionStatus: "unconfirmed" as const };
    return {
      ...identity, submissionStatus: job.submissionStatus === "rejected" ? "rejected" as const : "accepted" as const,
      lastRecordedStatus: job.status, terminal: isTerminal(job.status),
      ...(job.archiveIndexOnly ? { archiveIndexOnly: true } : {}),
      ...(job.submissionIssues?.length ? { submissionIssueCount: job.submissionIssues.length } : {}),
    };
  });
}

/** Unlike a later archive lookup, the dispatching call knows which entries
 * were never reached by its loop, even if it reserved IDs for them. */
export function immediateBatchEntries(
  count: number, evidence: readonly ComfyJob[], reservedIds?: readonly string[], stoppedIndex = count - 1,
) {
  const jobIds = reservedIds ?? evidence.map(job => job.id);
  const recorded = localReservationEntries(jobIds, evidence);
  return Array.from({ length: count }, (_, index) => {
    const jobId = jobIds[index];
    const identity = { index, ...(jobId ? { jobId } : {}) };
    if (index > stoppedIndex) return { ...identity, submissionStatus: "not_attempted" as const };
    return recorded[index] ?? { ...identity, submissionStatus: "unconfirmed" as const };
  });
}
