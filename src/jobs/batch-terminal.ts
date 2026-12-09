import fs from "node:fs";
import path from "node:path";
import { atomicWriteJson } from "../config/paths.js";
import type { ComfyJob } from "../shared/types.js";

export const batchIdPattern = /^batch_[a-f0-9]{32}$/;
export const managedJobIdPattern = /^job_[a-f0-9]{32}$/;
export const isBatchJobTerminal = (status: unknown): status is "completed" | "failed" | "canceled" =>
  status === "completed" || status === "failed" || status === "canceled";

const maxProofBytes = 4096;
type Identity = { batchId: string; jobId: string; scope: string; endpoint: string };

function evidencePath(dataDir: string, id: Identity, create: boolean) {
  if (!batchIdPattern.test(id.batchId) || !managedJobIdPattern.test(id.jobId) ||
    !id.scope || !id.endpoint)
    throw Error("Invalid managed batch job identity.");
  // Evidence is internal plugin data, not a shared/media directory. Resolve
  // the configured root once, then require ordinary descendants.
  let dir = fs.realpathSync(dataDir);
  for (const segment of ["managed-batch-terminal", id.batchId]) {
    dir = path.join(dir, segment);
    if (create) {
      try { fs.mkdirSync(dir, { mode: 0o700 }); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    }
    if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir)
      throw Error("Invalid managed batch evidence directory.");
  }
  return path.join(dir, id.jobId + ".json");
}

/** Bounded, read-only lookup for a known entry. A missing or invalid proof is never terminal evidence. */
export function readBatchTerminal(dataDir: string, id: Identity) {
  try {
    const file = evidencePath(dataDir, id, false);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > maxProofBytes) return;
    const proof = JSON.parse(fs.readFileSync(file, "utf8"));
    if (proof?.version === 1 && proof.batchId === id.batchId && proof.jobId === id.jobId &&
      proof.scope === id.scope && proof.endpoint === id.endpoint && isBatchJobTerminal(proof.status))
      return proof.status;
  } catch {
    // No claim may advance (or become retryable) solely on absent evidence.
  }
}

/** Called under the store lock before pruning an already-durable terminal row.
 * Evidence is one compact file per managed entry with no prompt, output or error payload. */
export function persistBatchTerminal(dataDir: string, job: ComfyJob): boolean {
  if (!job.managedBatchId) return true; // Older jobs and single submissions have no linkage to preserve.
  if (!job.studioScope || !job.comfyUrl || !isBatchJobTerminal(job.status)) return false;
  const id: Identity = { batchId: job.managedBatchId, jobId: job.id, scope: job.studioScope, endpoint: job.comfyUrl };
  try {
    const proof = { version: 1, ...id, status: job.status };
    if (Buffer.byteLength(JSON.stringify(proof, null, 2)) > maxProofBytes) return false;
    atomicWriteJson(evidencePath(dataDir, id, true), proof);
    return true;
  } catch {
    // The store retains compact terminal metadata if this proof could not be written.
    return false;
  }
}
