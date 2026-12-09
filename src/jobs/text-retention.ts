import { captureTextOutput, isTextOutputNodeId, TEXT_OUTPUT_LIMITS, type CapturedTextOutput } from "../shared/text-output.js";
import type { ComfyJob, JobNodeText, JobTextRetention } from "../shared/types.js";

export const newTextRetention = (): JobTextRetention => ({ version: 1, evictedNodeIds: [], olderEvictions: false });

function retentionOf(job: ComfyJob): JobTextRetention {
  const state = job.textRetention;
  if (state?.version !== 1 || !Array.isArray(state.evictedNodeIds))
    return { ...newTextRetention(), legacyUnknown: true };
  return {
    version: 1,
    evictedNodeIds: state.evictedNodeIds.slice(-TEXT_OUTPUT_LIMITS.maxNodes).filter(isTextOutputNodeId),
    olderEvictions: state.olderEvictions === true || state.evictedNodeIds.length > TEXT_OUTPUT_LIMITS.maxNodes,
    ...(state.legacyUnknown ? { legacyUnknown: true as const } : {}),
  };
}

function recordEviction(state: JobTextRetention, nodeId: string) {
  if (!isTextOutputNodeId(nodeId)) {
    state.olderEvictions = true; // Exact ID cannot be exposed in the reader.
    return;
  }
  if (state.evictedNodeIds.includes(nodeId)) return;
  if (state.evictedNodeIds.length >= TEXT_OUTPUT_LIMITS.maxNodes) {
    state.evictedNodeIds.shift();
    state.olderEvictions = true;
  }
  state.evictedNodeIds.push(nodeId);
}

/** Archive-only jobs no longer own full text. Keep only bounded loss evidence. */
export function archiveJobText(job: ComfyJob): JobTextRetention | undefined {
  if (!job.textOutputs?.length && !job.textRetention) return;
  const state = retentionOf(job);
  for (const entry of job.textOutputs?.slice(0, TEXT_OUTPUT_LIMITS.maxNodes) ?? [])
    recordEviction(state, entry.nodeId);
  if ((job.textOutputs?.length ?? 0) > TEXT_OUTPUT_LIMITS.maxNodes) state.olderEvictions = true;
  return state;
}

function mergeSameNode(prior: JobNodeText, next: JobNodeText): JobNodeText {
  if (prior.text === next.text) {
    // Same prefix isn't evidence that previously lost material never existed.
    // A history/WS replay of the same text should not advance updatedAt.
    const completeness = prior.completeness === "truncated" || next.completeness === "truncated" ? "truncated" : prior.completeness;
    const longest = Math.max(prior.sourceUnits ?? 0, next.sourceUnits ?? 0);
    const sourceUnits = completeness === "truncated"
      ? longest > prior.text.length ? longest : undefined
      : prior.sourceUnits;
    if (completeness === prior.completeness && sourceUnits === prior.sourceUnits) return prior;
    return { ...prior, completeness, sourceUnits };
  }
  if (prior.text.startsWith(next.text)) {
    // Keep the fuller prefix, but don't claim it accounts for other
    // documented material beyond that prefix.
    if (next.completeness !== "truncated" ||
        (next.sourceUnits !== undefined && next.sourceUnits <= prior.text.length)) return prior;
    const longest = Math.max(prior.sourceUnits ?? 0, next.sourceUnits ?? 0);
    const sourceUnits = longest > prior.text.length ? longest : undefined;
    if (prior.completeness === "truncated" && prior.sourceUnits === sourceUnits) return prior;
    return { ...prior, completeness: "truncated", sourceUnits };
  }
  if (next.text.startsWith(prior.text)) {
    // The new prefix gives us more text. Keep evidence of still-missing units
    // if a prior proven source was even longer.
    const stillMissing = prior.completeness === "truncated" &&
      (prior.sourceUnits === undefined || prior.sourceUnits > next.text.length);
    const sourceUnits = Math.max(prior.sourceUnits ?? 0, next.sourceUnits ?? 0);
    return { ...next,
      ...(stillMissing ? { completeness: "truncated" as const,
        sourceUnits: sourceUnits > next.text.length ? sourceUnits : undefined } : {}),
      ...(prior.conflictingSnapshot ? { conflictingSnapshot: true as const } : {}),
    };
  }
  if (next.source === "history") {
    // The history record and a live value disagree without a proven extension.
    // Preserve the observed value and disclose the discrepancy.
    return prior.conflictingSnapshot ? prior : { ...prior, conflictingSnapshot: true };
  }
  return next;
}

export function mergeJobText(job: ComfyJob, nodeId: string, captured: CapturedTextOutput, source: "websocket" | "history"): boolean {
  if (!isTextOutputNodeId(nodeId)) return false;
  const list = job.textOutputs?.slice(0, TEXT_OUTPUT_LIMITS.maxNodes) ?? [];
  const existing = list.findIndex(row => row.nodeId === nodeId);
  const meta = job.promptGraph?.[nodeId];
  const title = typeof meta?._meta?.title === "string" ? meta._meta.title :
    typeof meta?.class_type === "string" ? meta.class_type : undefined;
  const next: JobNodeText = { ...captured, nodeId, source, ...(title ? { nodeTitle: title.slice(0, 240) } : {}), updatedAt: new Date().toISOString() };
  if (existing >= 0) {
    const merged = mergeSameNode(list[existing], next);
    if (merged === list[existing]) return false;
    list[existing] = merged;
  } else {
    const retention = retentionOf(job);
    if (list.length >= TEXT_OUTPUT_LIMITS.maxNodes) {
      // History may replay earlier nodes in arbitrary order. Don't let it evict
      // a live node or re-add a just-retired ID purely because it was replayed.
      const evictAt = source === "history" ? list.findIndex(row => row.source === "history") : 0;
      if (evictAt < 0 || (source === "history" && retention.evictedNodeIds.includes(nodeId))) {
        if (retention.evictedNodeIds.includes(nodeId)) return false;
        recordEviction(retention, nodeId);
        job.textRetention = retention;
        return true;
      }
      recordEviction(retention, list.splice(evictAt, 1)[0].nodeId);
    }
    retention.evictedNodeIds = retention.evictedNodeIds.filter(id => id !== nodeId);
    job.textRetention = retention;
    list.push(next);
  }
  job.textOutputs = list;
  job.textRetention ??= retentionOf(job);
  return true;
}

export function mergeHistoryText(job: ComfyJob, outputs: unknown) {
  if (!outputs || typeof outputs !== "object" || Array.isArray(outputs)) return;
  const rows = outputs as Record<string, { text?: unknown } | undefined>;
  for (const nodeId in rows) {
    if (!Object.hasOwn(rows, nodeId) || !isTextOutputNodeId(nodeId)) continue;
    const captured = captureTextOutput(rows[nodeId]?.text);
    if (captured) mergeJobText(job, nodeId, captured, "history");
  }
}
