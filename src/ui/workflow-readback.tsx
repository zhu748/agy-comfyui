import type { UiLanguage } from "../shared/types.js";

type ItemEvidence = {
  index: number;
  valid: boolean;
  staticValid: boolean;
  liveValidated: boolean;
  issueCodes?: string[];
  nodeCountAfterSelection?: number;
};

type BatchEvidence = {
  count: number;
  seedStatus: "not_requested" | "bounded" | "unverified" | "invalid";
  items: ItemEvidence[];
};

export type ValidationReply = {
  validation: {
    valid: boolean;
    liveValidated?: boolean;
    issues?: { severity?: string; message: string }[];
    nodeCandidates?: unknown;
    executionPlan?: { batch?: BatchEvidence; workflowUpdatedAt?: string; comfyUrl?: string; planRevision?: string };
  };
};

export type DraftReadback = { message: string; batch?: BatchEvidence };

export function draftReadback(
  validation: ValidationReply["validation"], lang: UiLanguage, intendedCount: number,
): DraftReadback {
  const en = lang==="en";
  if(typeof validation?.valid!=="boolean") throw Error(en?"No usable validation result.":"未取得可核实的验证结果。");
  const notes = (validation.issues??[]).map(issue=>issue.message).filter(Boolean).slice(0,8).join("; ");
  const plan = validation.executionPlan?.batch;
  const batch = intendedCount>1 && plan?.count===intendedCount && Array.isArray(plan.items) && plan.items.length<=intendedCount
    && plan.items.every(item=>Number.isSafeInteger(item?.index) && item.index>=0 && item.index<intendedCount)
    ? plan : undefined;
  const checkedEveryItem = batch && batch.items.length===intendedCount &&
    new Set(batch.items.map(item=>item.index)).size===intendedCount &&
    batch.items.every(item=>item.valid===true && item.liveValidated===true);
  let message = !validation.valid
    ? (en?"Workflow validation failed.":"工作流验证失败。")
    : validation.liveValidated===true
      ? (en?"Draft passed validation against the connected ComfyUI.":"当前草稿已通过连接设备的验证。")
      : (en?"Draft passed available checks; live device verification not confirmed.":"当前草稿通过可用检查，但未确认连接设备验证。");
  if(intendedCount>1){
    message = !validation.valid
      ? (en?"Batch validation did not pass.":"批次未通过验证。")
      : checkedEveryItem
        ? (en?"All batch items passed checks against the connected ComfyUI.":"当前批次各项已通过连接设备的检查。")
        : (en?"No complete per-item live evidence was returned. The full batch is not verified.":"未取得完整的逐项实时验证证据，不能确认整个批次。");
  }
  return {message:notes?`${message} ${notes}`:message,batch};
}

export function BatchPreview({ batch, lang }: { batch: BatchEvidence; lang: UiLanguage }) {
  const en = lang==="en";
  const seed = batch.seedStatus==="bounded"
    ? (en?"Seed bounds checked; this preview does not reserve Seed values.":"已检查种子边界；预演不锁定种子值。")
    : batch.seedStatus==="invalid"
      ? (en?"The Seed strategy or range is invalid.":"种子策略或范围无效。")
      : batch.seedStatus==="unverified"
      ? (en?"Seed bounds not verified.":"种子边界尚未核实。")
      : (en?"No explicit batch Seed strategy to check.":"未指定需核对的批量种子策略。");
  return (
    <details class="panel-section" open>
      <summary>{en?`Batch preview · ${batch.count} items`:`批次预演 · ${batch.count} 项`}</summary>
      <p class="muted">{seed} {en
        ? "This preview does not submit a job. Run revalidates the plan."
        : "预演不会提交任务；运行时会重新校验。"}</p>
      {!!batch.items.length && (
        <ol class="batch-preview-items">
          {batch.items.map(item=>(
            <li key={item.index} value={item.index+1}>
              {item.valid && item.liveValidated ? (en?"Checked on device":"已由设备检查")
                : item.valid || item.staticValid && !item.liveValidated ? (en?"Live verification incomplete":"未完成实时检查")
                : (en?"Validation did not pass":"未通过检查")}
              {Number.isSafeInteger(item.nodeCountAfterSelection) && (
                <span class="muted"> · {item.nodeCountAfterSelection} {en?"nodes":"节点"}</span>
              )}
              {!!item.issueCodes?.length && (
                <code class="muted"> · {item.issueCodes.slice(0,6).join(", ")}</code>
              )}
            </li>
          ))}
        </ol>
      )}
    </details>
  );
}
