import type { ComfyJob } from "../shared/types.js";

const labels: Record<ComfyJob["status"], string> = {
  queued: "等待 GPU / 排队中…",
  running: "生成中…",
  completed: "已完成",
  failed: "生成失败",
  canceled: "已取消",
  unresolved: "结果待确认",
};

/** A card grant exposes only the exact job's state and bounded counters. */
export function readOnlyJobProgress({ id, status, durationMs, progress }: ComfyJob) {
  const { percent, isDeterminate, step, maxSteps, queuePosition, executedNodeCount, totalNodes } = progress;
  const label = status === "running" && maxSteps && step !== undefined ? `当前节点 · ${step}/${maxSteps} 步` : labels[status];
  return { id, status, durationMs,
    progress: { percent, isDeterminate, step, maxSteps, queuePosition, executedNodeCount, totalNodes, label } };
}
