// The original Studio and inline card share the same rerun/recovery control.
// A transport error is not evidence that a GPU submission failed.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ComfyJob, AssetRecord, UiLanguage } from "../shared/types.js";
import { callServerJson, ServerToolError, type createStudioApp } from "./rpc.js";
import { classifySubmission, jobSubmissionState, recordedRejection, type SubmissionLookup } from "./submission-recovery.js";
import { t, formatDuration } from "./i18n.js";
import { IconRefresh, IconAssets } from "./icons.js";
import { JobTextPreviews, JobTextReader } from "./job-text-output.js";
import { jobReadbackFeedback } from "./job-readback.js";

type App = ReturnType<typeof createStudioApp>;
type RetryStage = "ready" | "confirm" | "pending" | "unknown" | "unrecorded";
export type RetryLedger = Map<string, { key: string }>;

export function RetryJob({
  app,
  id,
  lang = "zh-CN",
  onRecorded,
  ledger,
  currentTarget,
}: {
  app: App | null;
  id: string;
  ledger: RetryLedger;
  lang?: UiLanguage;
  onRecorded: (job: { id: string; outcome: ReturnType<typeof jobSubmissionState>; error?: string }) => void;
  currentTarget: () => boolean;
}) {
  const [stage, setStage] = useState<RetryStage>(() => (ledger.has(id) ? "unknown" : "ready"));
  const [error, setError] = useState("");
  const intent = useRef(ledger.get(id)?.key || "");
  const busy = useRef(false);
  const alive = useRef(true);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const en = lang === "en";
  const request = async (lookup = false) => {
    if (!app || busy.current || !intent.current || !currentTarget()) return;
    const key = intent.current;
    const existing = ledger.get(id);
    busy.current = true;
    setStage("pending");
    setError("");
    try {
      const r = await callServerJson<SubmissionLookup>(
        app,
        lookup ? "comfyui_find_submission" : "comfyui_ui_job_action",
        lookup
          ? { idempotencyKey: key }
          : { action: "retry", jobId: id, idempotencyKey: key },
        undefined,
        () => {
          if (!alive.current || !currentTarget() || ledger.get(id) !== existing) {
            throw Error(en ? "The original job view changed; nothing was sent." : "原任务视图已切换；未发送请求。");
          }
          // Record only dispatched keys. Losing the view while waiting for a
          // slot must not create a misleading "possibly submitted" attempt.
          if (!lookup && !existing) ledger.set(id, {key});
        },
      ).catch((error: unknown) => {
        // The MCP retry tool can report a proven ComfyUI rejection as a tool
        // error. Recover the actual newly recorded job, not a second submission.
        const recorded = !lookup && error instanceof ServerToolError && recordedRejection(error.data);
        if (recorded) return recorded;
        throw error;
      });
      const result = classifySubmission(r);
      if (result.state === "recorded" && "jobId" in result) {
        if (ledger.get(id)?.key === key) ledger.delete(id);
        if (alive.current && currentTarget()) {
          intent.current = "";
          setStage("ready");
          onRecorded({ id: result.jobId, outcome: jobSubmissionState(r), error: r.job?.error?.message });
        }
        return;
      }
      if (!alive.current || !currentTarget()) return;
      if (lookup && result.state === "unrecorded") {
        setStage("unrecorded");
        return;
      }
      throw Error(result.state === "ambiguous"
        ? (en ? "Two authorized records use this key. Check the exact job ID." : "两份已授权记录使用同一个提交键，请核对具体任务 ID。")
        : (en ? "No actual job record yet. Keep this key and check again." : "尚无实际任务记录，请保留原键并重新核对。"));
    } catch (e) {
      if (alive.current) {
        setError(e instanceof Error ? e.message : String(e));
        setStage(ledger.get(id)?.key === key ? "unknown" : "ready");
      }
    } finally {
      busy.current = false;
    }
  };
  if (stage === "ready") {
    return (
      <button
        class="btn sm"
        onClick={() => {
          intent.current ||= crypto.randomUUID();
          setStage("confirm");
        }}
      >
        <IconRefresh size={12} />
        {t(lang, "retry")}
      </button>
    );
  }
  if (stage === "confirm") {
    return (
      <span role="group" style={{ display: "inline-flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
        <span class="muted" style={{ fontSize: "11.5px" }}>
          {en ? "Create another GPU job? " : "这会创建一个新的 GPU 任务。"}
        </span>
        <button class="btn sm" onClick={() => setStage("ready")}>
          {t(lang, "goBack")}
        </button>
        <button class="btn primary sm" onClick={() => void request()}>
          {en ? "Confirm rerun" : "确认重新运行"}
        </button>
      </span>
    );
  }
  return (
    <div role="status" class="panel-section" style={{ width: "100%", marginTop: "6px", padding: "8px 10px" }}>
      <small style={{ display: "block", marginBottom: "5px" }}>
        {en ? "Rerun intent: " : "重新运行的提交键："}
        <code class="mono">{intent.current}</code> {error}
      </small>
      <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
        <button class="btn sm" disabled={stage === "pending"} onClick={() => void request(true)}>
          {en ? "Find original rerun" : "找回原重新运行任务"}
        </button>
        {stage === "unrecorded" && (
          <button class="btn sm" onClick={() => setStage("confirm")}>
            {en ? "I checked the queue; allow the same key again" : "我已核实未入队，允许使用原键重试"}
          </button>
        )}
      </div>
    </div>
  );
}

type JobResponse = { job: ComfyJob; notificationDelivery?: string; readback?:unknown };
export const partialTerminal = (job?: ComfyJob | null) => job?.status === "failed" || job?.status === "canceled";
export const completedLinkedJob = (job?: (ComfyJob & {guarded?:boolean}) | null) =>
  job?.guarded === true && job.status === "completed";
const settled = (job: ComfyJob) => job.status === "completed" || partialTerminal(job);
function displayedJob(summary: ComfyJob | undefined, exact: ComfyJob | undefined) {
  if (!summary || !exact) return exact ?? summary;
  // Native revisions are comparable. For older/legacy rows, an exact
  // terminal or unresolved observation is more useful than cached progress.
  if (Number.isSafeInteger(summary.revision) && Number.isSafeInteger(exact.revision)) {
    return summary.revision! > exact.revision! ? summary : exact;
  }
  if (settled(exact)) return exact;
  if (settled(summary)) return summary;
  if (exact.status === "unresolved" || summary.status === "unresolved") return exact;
  return summary.status === "running" && exact.status === "running" ? summary : exact;
}
type DetailProps = {
  app: App;
  id: string;
  summary?: ComfyJob;
  deviceView: string;
  lang: UiLanguage;
  onClose: () => void;
  onAsset: (a: AssetRecord) => void;
};

export function JobDetails({ app, id, summary, deviceView, lang, onClose, onAsset }: DetailProps) {
  const [reply, setReply] = useState<JobResponse | null>(null);
  const [assets, setAssets] = useState<AssetRecord[]>([]);
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);
  const [deviceRead, setDeviceRead] = useState<string>();
  const liveDeviceView = useRef(deviceView);
  liveDeviceView.current = deviceView;
  const [revision, setRevision] = useState(0);
  const [n, setN] = useState(30);
  const close = useRef<HTMLButtonElement>(null);
  const request = useRef<{controller: AbortController; reconcile: boolean}>();
  useEffect(() => {
    close.current?.focus();
  }, []);
  useLayoutEffect(() => {
    if (request.current?.reconcile) {
      request.current.controller.abort();
      request.current = undefined;
    }
    setChecking(false);
    setDeviceRead(undefined);
  }, [deviceView]);
  const read = async (observedStatus?: ComfyJob["status"]) => {
    if (request.current?.reconcile) return;
    request.current?.controller.abort();
    const current = {controller: new AbortController(), reconcile: observedStatus !== undefined};
    request.current = current;
    const {signal} = current.controller;
    const fresh = () => !signal.aborted && (!current.reconcile || liveDeviceView.current === deviceView);
    setError("");
    setChecking(current.reconcile);
    if (current.reconcile) setDeviceRead(undefined);
    try {
      const r = await callServerJson<JobResponse>(app, "comfyui_get_job",
        { jobId: id, ...(current.reconcile ? {reconcile: true} : {}) }, signal, () => {
          if (!fresh()) throw Error(t(lang, "readbackDeviceChanged"));
        });
      if (current.reconcile && (r.job?.id !== id ||
        observedStatus !== "unresolved" && r.job.status !== observedStatus))
        throw Error(t(lang, "terminalOutputMismatch"));
      if (r.job?.id !== id) throw Error("返回任务与所选任务不符。");
      if (!fresh()) return;
      setReply(r);
      setAssets([]);
      if (current.reconcile) setDeviceRead(jobReadbackFeedback(r.readback, r.job, observedStatus !== "unresolved", lang));
      if (r.job.status === "completed" || r.job.outputs?.length) {
        const x = await callServerJson<{ jobId?: string; assets?: AssetRecord[] }>(
          app,
          "comfyui_get_outputs",
          { jobId: id, includeImage: false, limit: 50 },
          signal,
        );
        if (fresh() && (!x.jobId || x.jobId === id)) {
          setAssets((x.assets ?? []).filter((a) => a.jobId === id));
        }
      }
    } catch (e) {
      if (fresh()) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (current === request.current) {
        request.current = undefined;
        if (fresh()) setChecking(false);
      }
    }
  };
  useEffect(() => () => {
    request.current?.controller.abort();
    request.current = undefined;
  }, [app, id]);
  useEffect(() => {void read();}, [
    app, id, revision,
    summary?.status === "completed", summary?.status === "failed", summary?.status === "canceled", summary?.status === "unresolved",
  ]);
  const job = displayedJob(summary?.id===id ? summary : undefined, reply?.job);
  // Only an exact local job read may advertise this operation; it is never
  // inferred from a failed status or started by opening or refreshing details.
  const readbackJob = reply?.job?.id === id && partialTerminal(reply.job) ? reply.job : undefined;
  const textJob=reply?.job?.id===id && reply.job.textOutputs?.length ? reply.job : job;
  const show = lang === "en";
  const p = job?.progress;
  const all = new Map<string, AssetRecord>();
  for (const o of reply?.job.outputs ?? []) {
    if (o.id) {
      all.set(o.id, {
        ...o,
        jobId: id,
        promptId: reply!.job.promptId,
        workflowName: reply!.job.workflowName,
        workflowId: reply!.job.workflowId,
      });
    }
  }
  for (const a of assets) all.set(a.id, a);
  const evidence = job?.notificationDelivery ?? reply?.job.notificationDelivery;
  const projected: Record<string, string> = {
    attempted: "claimed",
    accepted: "accepted-by-agentapi",
    unknown: "failed-or-uncertain",
    not_sent: "not-sent",
  };
  const outcome = evidence ? projected[evidence.status] : reply?.notificationDelivery || "none";
  const messages: Record<string, [string, string]> = {
    "not-sent": [
      "未发送（未获授权或本机投递不可用）",
      "Not sent (authorization or local delivery unavailable)",
    ],
    claimed: ["已登记发送意图；投递尚未核实", "Delivery intent recorded; not confirmed"],
    "accepted-by-agentapi": [
      "宿主已接受；不代表 Agent 已继续执行",
      "Host accepted; agent continuation not proven",
    ],
    "failed-or-uncertain": [
      "投递失败或未能确认，不自动重发",
      "Delivery failed or uncertain; no automatic resend",
    ],
  };

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <section
        class="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label={show ? "Job details" : "任务详情"}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
        }}
      >
        <header class="modal-header">
          <div style={{ minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <strong style={{ fontSize: "15px" }}>{job?.workflowName || id}</strong>
              {job && <span class={`pill ${job.status}`}>{t(lang, job.status)}</span>}
            </div>
            <div class="mono muted" style={{ fontSize: "11px", marginTop: "3px" }}>
              {id}
            </div>
          </div>
          <button ref={close} class="btn sm" onClick={onClose}>
            {show ? "Close" : "关闭任务详情"}
          </button>
        </header>

        {error && (
          <div class="error-callout" role="status" style={{ marginBottom: "10px" }}>
            {error}
          </div>
        )}

        {job && (
          <>
            <div class="detail-stats">
              <span>
                {t(lang, job.status)} · {p?.label}
              </span>
              {(p?.currentNodeType || p?.currentNodeTitle || p?.currentNodeId) && (
                <span class="mono muted">
                  {p?.currentNodeType || p?.currentNodeTitle || p?.currentNodeId}
                </span>
              )}
              {job.durationMs !== undefined && (
                <span class="mono muted">{formatDuration(job.durationMs)}</span>
              )}
            </div>

            {job.status === "running" && !!p?.maxSteps && (
              <p style={{ display: "flex", alignItems: "center", gap: "8px", margin: "8px 0" }}>
                <progress max={p.maxSteps} value={p.step ?? 0} style={{ flex: 1 }} />
                <span class="mono" style={{ fontSize: "12px" }}>
                  {p.step}/{p.maxSteps} {show ? "steps (this node)" : "步（当前节点）"}
                </span>
              </p>
            )}

            {p?.nodeStates && Object.keys(p.nodeStates).length > 0 && (
              <details class="migration" style={{ marginTop: "10px" }}>
                <summary>
                  {show ? "Node execution states" : "节点执行状态"} ({p.executedNodeCount ?? 0}/
                  {p.totalNodes ?? Object.keys(p.nodeStates).length})
                </summary>
                <div class="node-state-grid">
                  {Object.entries(p.nodeStates)
                    .slice(0, 24)
                    .map(([nid, st]) => (
                      <span
                        key={nid}
                        class={`node-chip ${
                          st.state === "finished"
                            ? "finished"
                            : st.state === "running"
                              ? "running"
                              : st.state === "error"
                                ? "error"
                                : ""
                        }`}
                      >
                        #{nid} {st.state}
                        {st.max ? ` ${st.value}/${st.max}` : ""}
                      </span>
                    ))}
                </div>
              </details>
            )}

            <JobTextPreviews items={textJob?.textOutputs} status={job.status==="completed" ? textJob?.status??job.status : job.status}
              lang={lang} maxItems={20} maxUnits={400} legacyPages />
            <JobTextReader key={id} app={app} id={id} status={job.status} lang={lang} />

            {job.error && <div class="error-callout">{job.error.message}</div>}

            <div class="modal-meta">
              <div class="kv-grid">
                <span class="kv-key">{show ? "Timestamps" : "时间记录"}</span>
                <span class="kv-val">
                  {[job.createdAt, job.startedAt, job.completedAt].filter(Boolean).join(" · ") || "—"}
                </span>
                <span class="kv-key">{show ? "Notification" : "完成通知"}</span>
                <span style={{ fontSize: "12px" }}>
                  {show ? "Notification: " : "完成通知："}
                  {messages[outcome]?.[show ? 1 : 0] ||
                    (show ? "No confirmed delivery record" : "没有可核实的投递记录")}
                </span>
              </div>
              {(reply?.job.paramsUsed || summary?.paramsUsed) && (
                <details style={{ marginTop: "8px" }}>
                  <summary class="muted" style={{ cursor: "pointer" }}>
                    {show ? "Submitted parameters" : "本次提交的参数"}
                  </summary>
                  <pre style={{ marginTop: "6px" }}>
                    {JSON.stringify(reply?.job.paramsUsed ?? summary?.paramsUsed, null, 2).slice(
                      0,
                      16000,
                    )}
                  </pre>
                </details>
              )}
            </div>

            {all.size > 0 && (
              <div style={{ marginTop: "12px" }}>
                <div class="section-heading" style={{ marginTop: 0, marginBottom: "6px" }}>
                  <span>
                    {partialTerminal(job) ? t(lang, "partialOutputs") : show ? "Outputs" : "生成输出"} ({all.size})
                  </span>
                </div>
                <div class="detail-outputs">
                  {[...all.values()].slice(0, n).map((a) => (
                    <button key={a.id} class="btn sm" onClick={() => onAsset(a)}>
                      <IconAssets size={12} />
                      {show ? "View " : "查看 "}
                      {a.filename}
                    </button>
                  ))}
                </div>
                {all.size > n && (
                  <button class="btn sm" onClick={() => setN((x) => x + 30)}>
                    {show ? "Show more outputs" : "显示更多输出"}
                  </button>
                )}
              </div>
            )}

            <div class="modal-footer">
              <button class="btn sm" disabled={checking} onClick={() => {setDeviceRead(undefined);setRevision((x) => x + 1);}}>
                <IconRefresh size={12} />
                {show ? "Refresh outputs and delivery status" : "重新读取输出及投递状态"}
              </button>
              {readbackJob?.pendingTerminalOutputs === true && (
                <button class="btn sm" disabled={checking}
                  onClick={() => void read(readbackJob.status)}>
                  {t(lang, checking ? "checkingPartialOutputs" : "checkPartialOutputs")}
                </button>
              )}
              {reply?.job?.id === id && reply.job.status === "unresolved" && job.status === "unresolved" && (
                <button class="btn sm" disabled={checking} onClick={() => void read("unresolved")}>
                  {t(lang, "recheckResult")}
                </button>
              )}
            </div>
            {deviceRead && <p role="status">{deviceRead}</p>}
          </>
        )}
      </section>
    </div>
  );
}
