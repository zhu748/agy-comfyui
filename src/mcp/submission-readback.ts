import { isTerminal } from "../jobs/job-manager.js";
import type { ComfyJob } from "../shared/types.js";

/** A reservation says which IDs belong to the request, not whether each POST reached ComfyUI. */
export function localReservationEntries(jobIds: readonly string[], evidence: readonly (ComfyJob | undefined)[]) {
  return jobIds.map((jobId, index) => {
    const job = evidence[index], identity = { jobId, index };
    if (job?.id !== jobId) return { ...identity, submissionStatus: "reservation_only" as const };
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
