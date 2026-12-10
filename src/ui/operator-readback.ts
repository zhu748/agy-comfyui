import type { UiLanguage } from "../shared/types.js";

export type OperatorAction = "cancel" | "clear_pending_queue" | "interrupt_current" | "clear_history";
type Receipt = {
  requestStatus: "not_sent" | "unconfirmed" | "acknowledged" | "rejected" | "not_needed";
  verificationStatus: "not_checked" | "confirmed" | "still_active" | "inconclusive" | "failed";
  jobId?: string;
};

type ControlReadback = { message: string; confirmed: boolean };

export function controlReceipt(result: unknown): Receipt | undefined {
  if(!result || typeof result!=="object" || !("receipt" in result))return;
  const receipt=result.receipt;
  if(!receipt || typeof receipt!=="object" || !("requestStatus" in receipt) || !("verificationStatus" in receipt))return;
  if(!["not_sent","unconfirmed","acknowledged","rejected","not_needed"].includes(String(receipt.requestStatus)) ||
    !["not_checked","confirmed","still_active","inconclusive","failed"].includes(String(receipt.verificationStatus)))return;
  return receipt as Receipt;
}

export function controlReadback(
  action: OperatorAction, result: unknown, lang: UiLanguage, jobId?: string,
): ControlReadback | undefined {
  const r=controlReceipt(result);
  if(!r)return;
  const text=(zh:string,en:string,confirmed=false)=>({message:lang==="en"?en:zh,confirmed});
  if(jobId && r.jobId!==undefined && r.jobId!==jobId)
    return text("回执任务编号不匹配；未确认操作结果。","The receipt names a different job; the result was not verified.");
  if(r.requestStatus==="not_sent")
    return text("未向 ComfyUI 发送控制请求。请先核对原设备和任务状态。","No control request was sent to ComfyUI. Check the original device and job first.");
  if(r.requestStatus==="rejected")
    return text("ComfyUI 拒绝了控制请求；未确认操作生效。","ComfyUI rejected the control request; its effect was not verified.");
  if(r.requestStatus==="unconfirmed")
    return text("没有收到明确的控制响应；请求可能已到达。请核对原设备或任务，不要直接重复操作。",
      "The control response is unconfirmed; the request may have reached the device. Check the original device or job before repeating it.");
  if(r.verificationStatus==="failed")
    return text("ComfyUI 已响应控制请求，但回读失败，不能确认操作结果。请核对原设备，不要直接重复操作。",
      "ComfyUI acknowledged the control request, but readback failed. Check the original device before repeating it.");
  if(r.verificationStatus==="still_active")
    return text("回读仍看到原目标排队或运行；未确认控制操作生效。","Readback still shows the original target queued or running; the effect is not confirmed.");
  if(r.verificationStatus!=="confirmed")
    return r.requestStatus==="not_needed"
      ? text("未发送控制请求；现有证据不足以确认结果。","No control request was needed; the existing evidence does not confirm the result.")
      : text("ComfyUI 已响应控制请求，但尚未确认操作结果。请查看原设备或任务。",
        "ComfyUI acknowledged the control request, but its effect is not yet confirmed. Check the original device or job.");
  if(action==="cancel"){
    const job=(result as {job?:{id?:string;status?:string}}).job;
    if(jobId && job?.id===jobId && job.status==="canceled") return text(r.requestStatus==="not_needed"?"原任务已是取消状态；未再次发送请求。":"已核实原任务为取消状态。",
      r.requestStatus==="not_needed"?"The original job was already canceled; no new request was sent.":"Readback confirmed the original job is canceled.",true);
    if(jobId && job?.id===jobId && job.status==="completed")
      return text("原任务已完成，不能视为本次取消成功。","The original job completed; that does not confirm this cancellation succeeded.",true);
    if(jobId && job?.id===jobId && job.status==="failed")
      return text("回读显示原任务已失败，不能视为本次取消成功。","Readback shows the original job failed; that does not confirm this cancellation succeeded.",true);
    return text("已核对原任务，但未确认其为取消状态。","The original job was checked but was not confirmed canceled.",true);
  }
  if(action==="clear_pending_queue")return r.requestStatus==="not_needed"
    ? text("核对时没有待移除的排队任务；未发送清空请求。","No pending targets were found during verification; no clear request was sent.",true)
    : text("回读确认本次选中的任务已不在待执行队列；之后新入队的任务不在此结论内。",
      "Readback confirmed that the targets of this action are no longer pending. This does not cover later queue submissions.",true);
  if(action==="interrupt_current"){
    const status=(result as {targetStatus?:string}).targetStatus;
    if(r.requestStatus==="not_needed")return text("核对时没有运行任务。","No job was running when checked.",true);
    if(status==="canceled")return text("回读确认原任务已取消。","Readback confirmed the original job is canceled.",true);
    if(status==="completed")return text("回读显示原任务已完成。","Readback shows the original job completed.",true);
    if(status==="failed")return text("回读显示原任务已失败。","Readback shows the original job failed.",true);
    return text("原任务已离开受检的活动队列。","The original job is no longer active in the queue checked.",true);
  }
  return text("已核对本次历史操作的结果。","Readback confirmed the result of this history action.",true);
}
