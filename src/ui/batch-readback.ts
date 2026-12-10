import type { UiLanguage } from "../shared/types.js";

type BatchDiagnostic = {
  state: "canceled" | "done" | "paused" | "wrong_endpoint" | "missing_ws" | "active_job" | "unconfirmed" | "dispatchable";
  reason: "batch_canceled" | "all_entries_terminal" | "batch_paused" | "endpoint_mismatch" |
    "websocket_disconnected" | "job_in_flight" | "claim_without_job" | "submission_unresolved" | "ready_to_dispatch";
  nextAction: "none" | "resume_batch" | "switch_endpoint" | "restore_websocket" | "wait_for_job" |
    "verify_submission" | "wait_for_dispatch";
  blockingJobId?: string;
  nextJobId?: string;
};

export type BatchView = {
  id: string; name: string; paused: boolean; canceled: boolean; waitingForDevice: boolean;
  createdAt?: string;
  entries: { index?: number; jobId: string; status: string; skipped?: boolean; problem?: string; params?: Record<string, unknown> }[];
  diagnostics?: BatchDiagnostic;
};

const messages = {
  batch_canceled: ["已停止", "Canceled", "不再派发新条目；此前已提交的任务仍需单独查看。", "No new entries will be dispatched. Check earlier jobs separately.", "canceled"],
  all_entries_terminal: ["已结束", "Finished", "没有待提交或运行中的条目。请查看各项结果。", "No staged or active entries remain. Check individual results.", "completed"],
  batch_paused: ["已暂停", "Paused", "已暂停后续派发。准备好时可手动恢复提交。", "Dispatch is paused. Resume it manually when ready.", "queued"],
  endpoint_mismatch: ["等待原设备", "Waiting for original device", "此批次绑定原 ComfyUI 设备。如需继续，请在设置中手动连接原设备。", "This batch is pinned to its original ComfyUI device. Select that device manually in Settings to continue.", "unresolved"],
  websocket_disconnected: ["等待实时连接", "Waiting for live connection", "此批次尚未继续派发：原设备的 WebSocket 未连接。请检查原设备的连接状态。", "Dispatch is waiting for the original device’s WebSocket. Check that device’s connection.", "unresolved"],
  job_in_flight: ["等待当前任务", "Waiting for current job", "原任务正在排队或运行。请等待，勿再次提交。", "The original job is queued or running. Wait; do not submit it again.", "running"],
  claim_without_job: ["提交待核实", "Submission needs verification", "此条目已有派发登记，但尚无可读取的任务记录。不能据此认定未入队。请核对原设备的队列和历史，勿重新提交。", "A dispatch claim exists but no readable job record is available. This does not prove it was never queued. Check the original device’s queue and history; do not resubmit.", "unresolved"],
  submission_unresolved: ["结果待核实", "Result needs verification", "原任务仍待核实。请核对该任务，勿重新提交。", "The original job is not yet verified. Check that job; do not resubmit.", "unresolved"],
  ready_to_dispatch: ["等待派发", "Waiting for dispatch", "待提交条目将由批次管理器派发；就绪不代表已经入队。", "The batch manager can dispatch the staged entry. Ready does not mean queued.", "queued"],
} as const satisfies Record<BatchDiagnostic["reason"], readonly [string, string, string, string, string]>;

const idOk = (id?: string): id is string => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id);

export type BatchConfirmationAction = "cancel" | "retry_failed";

/** Tie UI approval to the currently displayed targets, not just a count.
 * This is a local visit fence, not a server-side revision token. */
export function batchConfirmationTarget(batch: BatchView, action: BatchConfirmationAction): string | undefined {
  const target = action==="retry_failed"
    ? !batch.waitingForDevice && !batchReadback(batch,"en").hasUnconfirmed && batch.entries.filter(e=>e.status==="failed")
    : !batch.canceled && batch.entries.some(e=>["staged","queued","running","unresolved","unconfirmed"].includes(e.status)) && batch.entries;
  if(!target || !target.length || !idOk(batch.id))return;
  const ids=target.map(entry=>entry.jobId);
  if(ids.some(id=>!idOk(id)) || new Set(ids).size!==ids.length)return;
  return JSON.stringify([batch.id,batch.createdAt,action,ids.sort()]);
}

export function batchReadback(batch: BatchView, lang: UiLanguage) {
  const en = lang==="en";
  const uncertain = batch.entries.find(entry=>entry.status==="unconfirmed" || entry.status==="unresolved");
  const live = batch.entries.find(entry=>entry.status==="queued" || entry.status==="running");
  const staged = batch.entries.find(entry=>entry.status==="staged");
  const d = batch.diagnostics;
  const established = d && Object.hasOwn(messages,d.reason);
  // Older backends don't report the live connection/dispatcher diagnostic.
  // Fall back to known entry/flag evidence, never infer a WS or admission fact.
  const reason = established ? d.reason
    : batch.canceled ? "batch_canceled"
    : batch.waitingForDevice && !!(staged || uncertain || live) ? "endpoint_mismatch"
    : uncertain?.status==="unconfirmed" ? "claim_without_job"
    : uncertain ? "submission_unresolved"
    : batch.paused && staged ? "batch_paused"
    : live ? "job_in_flight"
    : staged ? undefined : "all_entries_terminal";
  const primary = reason ? messages[reason] : undefined;
  const verify = d?.nextAction==="verify_submission" || !!uncertain;
  const wanted = d?.blockingJobId ??
    (verify ? uncertain?.jobId : reason==="job_in_flight" ? live?.jobId : undefined);
  const blocking = idOk(wanted) ? batch.entries.find(entry=>entry.jobId===wanted) : undefined;
  const next = reason==="ready_to_dispatch" && idOk(d?.nextJobId) && batch.entries.some(
    entry=>entry.jobId===d.nextJobId && entry.status==="staged") ? d.nextJobId : undefined;
  const noJobRecord = !!blocking && (d?.reason==="claim_without_job" || blocking.status==="unconfirmed");
  const blockingReadable = !noJobRecord && blocking &&
    ["queued","running","unresolved"].includes(blocking.status) ? blocking.jobId : undefined;
  return {
    label: primary?.[en?1:0] ?? (en ? "In progress" : "进行中"),
    guidance: primary?.[en?3:2],
    pill: primary?.[4] ?? "running",
    hasUnconfirmed: verify,
    secondaryWarning: !!uncertain && reason!=="claim_without_job" && reason!=="submission_unresolved"
      ? messages[uncertain.status==="unconfirmed"?"claim_without_job":"submission_unresolved"][en?3:2] : undefined,
    nextJobId: next,
    blockingJobId: blocking?.jobId,
    blockingReadable,
    canRecheck: blockingReadable!==undefined && verify && !batch.waitingForDevice && reason!=="endpoint_mismatch",
  };
}
