import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ComfyJob, MediaKind, WsStatusSnapshot } from "../shared/types.js";
import { formatDuration, t } from "./i18n.js";
import { callServerJson, connectStudioApp, createStudioApp, retireStudioApp, ServerToolError } from "./rpc.js";
import { inlineMediaDataUrl } from "./media.js";
import { controlReadback, controlReceipt } from "./operator-readback.js";
import { jobReadbackFeedback } from "./job-readback.js";
import { JobTextPreviews } from "./job-text-output.js";
import { completedLinkedJob, partialTerminal, RetryJob, type RetryLedger } from "./job-tools.js";
import { IconStudio, IconStop, IconSend } from "./icons.js";
import "./styles.css";

const jobIdOk = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;
const isFinalJobStatus = (status: ComfyJob["status"]) =>
  status === "completed" || status === "failed" || status === "canceled";
function isJobSnapshot(value: unknown): value is ComfyJob {
  if (!value || typeof value !== "object") return false;
  const job = value as Partial<ComfyJob>;
  return jobIdOk(job.id) &&
    ["running", "queued", "completed", "failed", "canceled", "unresolved"].includes(job.status ?? "") &&
    !!job.progress && typeof job.progress === "object" &&
    (job.outputs === undefined || Array.isArray(job.outputs));
}
function resultFields(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}
function batchIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 8 &&
    value.every(jobIdOk) && new Set(value).size === value.length;
}
const watchGrant = (value: unknown) =>
  typeof value === "string" && /^[1-9][0-9]{12}\.[a-f0-9]{64}$/.test(value) ? value : undefined;
const sameJobs = (left: string[], right: string[]) =>
  left.length === right.length && left.every((id,index) => id === right[index]);
type BatchCard = { ids: string[]; jobs?: ComfyJob[]; timedOut?: boolean };
const hasPendingBatchJob = (card?: BatchCard) => card?.jobs?.some(job => !isFinalJobStatus(job.status)) === true;
const batchRefreshMs = 1000;
function displayableOutput(job?: ComfyJob | null) {
  if (job?.status !== "completed" && !partialTerminal(job)) return;
  return job?.outputs?.find(
    (o) => !!o && jobIdOk(o.id) && (o.kind === "image" || o.kind === "video" || o.kind === "audio"),
  );
}

function InlineJobCard() {
  const [job, setJob] = useState<ComfyJob | null>(null);
  const [batch, setBatch] = useState<BatchCard | null>(null);
  const [ws, setWs] = useState<WsStatusSnapshot | null>(null);
  const [outputMedia, setOutputMedia] = useState<{ dataUrl: string; kind: MediaKind; outputId: string } | null>(null);
  const [progressOnly, setProgressOnly] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [actionMessage,setActionMessage] = useState<string|null>(null);
  const appRef = useRef<ReturnType<typeof createStudioApp> | null>(null);
  const selectRef = useRef<(id: string, data?: ComfyJob, watchProof?: string, initialProgressOnly?:boolean, localRerun?:boolean) => void>(() => {});
  const targetRef = useRef("");
  const targetVisit = useRef(0);
  // A result from an action started before a restricted watch response may
  // arrive later. Do not let it update the progress-only surface.
  const access = useRef({ progressOnly: false, epoch: 0 });
  const actionLock = useRef(false);
  const rerunLedger = useRef<RetryLedger>(new Map());
  const [busy, setBusy] = useState(false);
  const [canMessage, setCanMessage] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  useEffect(() => {
    const app = createStudioApp("agy-comfyui-inline-card", undefined, {
      surface: "inline",
      maxWidth: 460,
      maxHeight: 620,
    });
    appRef.current = app;
    let ready = false;
    let closed = false;
    let generation = 0;
    let controller: AbortController | undefined;
    let timer: number | undefined;
    let current: ComfyJob | undefined;
    let proof: string | undefined;
    let progressProof: string | undefined;
    let batchTarget: { card: BatchCard; proof?: string; observed?: boolean } | undefined;
    let revision: number | undefined;
    let failures = 0;
    let explicitHostTarget: string | undefined;
    let explicitBatch: string[] | undefined;
    let followingLocalRerun = false;
    let observedByWatch = false;
    const setWatchAccess = (limited: boolean) => {
      if (limited !== access.current.progressOnly) {
        access.current = { progressOnly: limited, epoch: access.current.epoch + 1 };
      }
      setProgressOnly(limited);
      if (limited) {
        setOutputMedia(null);
        setActionMessage(null);
      }
    };
    const stopWatch = () => {
      generation++;
      controller?.abort();
      window.clearTimeout(timer);
    };
    const start = () => {
      stopWatch();
      const id = targetRef.current;
      const group = batchTarget;
      if (
        !ready ||
        closed ||
        (!id && !hasPendingBatchJob(group?.card)) ||
        document.hidden ||
        (current?.id === id && current.status === "unresolved")
      ) {
        return;
      }
      const epoch = generation;
      controller = new AbortController();
      const signal = controller.signal;
      const alive = () => epoch === generation && !closed && !signal.aborted;
      if (group) {
        const watchBatch = async () => {
          try {
            // Short reads leave the host bridge free while wait_job runs in the background.
            const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(7000)]);
            const res = await callServerJson<{ jobs?: ComfyJob[] }>(app, "comfyui_ui_batch_progress", {
              jobIds: group.card.ids,
              ...(group.proof ? { progressView: group.proof } : {}),
            }, requestSignal);
            if (!alive()) return;
            if (!Array.isArray(res.jobs) || !sameJobs(group.card.ids,res.jobs.map(job=>job?.id)) ||
                !res.jobs.every(isJobSnapshot))
              throw Error("宿主未返回这组任务的进度。");
            group.observed = true;
            failures = 0;
            const jobs = res.jobs.map((job, index) => {
              const prior = group.card.jobs?.[index];
              if (prior && isFinalJobStatus(prior.status) && prior.status !== job.status) return prior;
              return { ...job, workflowName: prior?.workflowName ?? "" };
            });
            group.card = { ...group.card, jobs,
              timedOut: group.card.timedOut && !jobs.every(job => isFinalJobStatus(job.status)) };
            setBatch(group.card);
            setErrorMsg(null);
            if (hasPendingBatchJob(group.card)) {
              const active = jobs.some(job => job.status === "running" || job.status === "queued");
              timer = window.setTimeout(watchBatch, active ? batchRefreshMs : 5000);
            }
          } catch (error) {
            if (!alive()) return;
            if (error instanceof ServerToolError && resultFields(error.data)?.code === "JOB_PROGRESS_GRANT_INVALID") {
              setErrorMsg("批量进度凭证无效或已过期。请从原对话重新打开进度。");
              return;
            }
            // AGY may label temporary bridge failures permission_denied. A host
            // error never discards the snapshot or changes the jobs we read.
            setErrorMsg("批量进度暂时中断，正在重连…");
            timer = window.setTimeout(watchBatch, batchRefreshMs * 2 ** Math.min(failures++, 3));
          }
        };
        void watchBatch();
        return;
      }
      const loadMedia = async (snapshot: ComfyJob) => {
        const output = displayableOutput(snapshot);
        const kind=output?.kind;
        if (!output || (kind!=="image" && kind!=="video" && kind!=="audio"))return;
        const value = await callServerJson<{ dataUrl?: string }>(
          app, "comfyui_ui_job_media", { assetId: output.id, jobId: id, mode: "asset" }, signal,
        ).catch(() => ({} as { dataUrl?: string }));
        const dataUrl=inlineMediaDataUrl(value.dataUrl,kind);
        if (alive() && dataUrl) setOutputMedia({ dataUrl, kind, outputId: output.id });
      };
      // The invocation can already have delivered a verified terminal result.
      // No progress call is needed and a callback error must not imply it failed.
      if (current?.id === id && isFinalJobStatus(current.status)) {
        if (!access.current.progressOnly) void loadMedia(current);
        return;
      }
      const watch = async (first: boolean) => {
        try {
          // The card follows only the job specified by this invocation. A missing,
          // malformed or late host launch is never grounds to read "latest job".
          const res = await callServerJson<{
            ws?: WsStatusSnapshot;
            job?: ComfyJob;
            revision?: number;
            progressOnly?: boolean;
          }>(
            app,
            "comfyui_watch_job",
            { jobId: id, includePreview: true, waitMs: first ? 0 : 12000,
              ...(revision === undefined ? {} : { afterRevision: revision }),
              ...(progressProof ? { progressView: progressProof } : proof ? { inlineWatch: proof } : {}) },
            signal,
          );
          if (!alive()) return;
          if (res.job?.id !== id) throw new Error("宿主返回了不同的任务编号；未展示该结果。");
          if (!isJobSnapshot(res.job)) throw new Error("宿主未返回可显示的任务快照。");
          failures = 0;
          observedByWatch = true;
          setWatchAccess(res.progressOnly === true);
          revision = Number.isInteger(res.revision) ? res.revision : undefined;
          // A job-scoped result can refresh the meter, not replace the original
          // job data or confer access to previews, assets or controls.
          current = res.progressOnly ? { ...res.job, workflowName: current?.workflowName || "" } : res.job;
          setJob(current);
          setErrorMsg(null);
          if (res.ws) setWs(res.ws);
          if (isFinalJobStatus(current.status) || current.status === "unresolved") {
            if (!res.progressOnly) await loadMedia(current);
            return;
          }
          // A broken/older host may ignore waitMs. Yield to the UI instead of spinning.
          if (alive()) timer = window.setTimeout(() => void watch(false), 120);
        } catch (e) {
          if (!alive()) return;
          const message = e instanceof Error ? e.message : String(e);
          if (/MCP_SERVER_STATUS_ERROR/i.test(message) && /not ready/i.test(message)) {
            // AGY can report this as permission_denied while the MCP service
            // starts/restarts. Retry the same read on the same route, no bypass.
            setErrorMsg("Antigravity 的 ComfyUI MCP 服务未就绪，暂时无法刷新此卡片。生成可能仍在继续；请勿重复提交。");
            timer = window.setTimeout(() => void watch(true), Math.min(8000, 750 * 2 ** Math.min(failures++, 4)));
          } else if (/permission_denied|当前(?:卡片无权刷新|上下文没有)此任务|宿主没有(?:提供可恢复|传递此任务)/i.test(message)) {
            setWatchAccess(true);
            setErrorMsg("当前卡片无法读取此任务的实时进度。可在原对话或原 Studio 核对任务。");
          } else {
            setErrorMsg(message);
            timer = window.setTimeout(() => void watch(true), Math.min(8000, 1500 * 2 ** Math.min(failures++, 3)));
          }
        }
      };
      void watch(true);
    };
    const select = (id: string, data?: ComfyJob, watchProof?: string, initialProgressOnly=false, localRerun=false, fallbackProof?: string) => {
      if (closed || !jobIdOk(id) || (data && (!isJobSnapshot(data) || data.id !== id))) {
        return;
      }
      if (localRerun) followingLocalRerun = true;
      batchTarget = undefined;
      if (data) current = data;
      else if (targetRef.current !== id) current = undefined;
      if (targetRef.current !== id) {
        targetVisit.current++;
        proof = undefined;
        progressProof = undefined;
        revision = undefined;
        failures = 0;
        observedByWatch = false;
        setWatchAccess(false);
        targetRef.current = id;
        setWs(null);
        setConfirmOpen(false);
        setOutputMedia(null);
        setErrorMsg(null);
        setActionMessage(null);
        setJob(data || null);
      } else if (data) {
        setJob(data);
        if (!displayableOutput(data)) setOutputMedia(null);
      }
      if (initialProgressOnly) setWatchAccess(true);
      if (watchProof) proof = watchProof;
      if (fallbackProof) progressProof = fallbackProof;
      start();
    };
    selectRef.current = select;
    app.ontoolinput = ({ arguments: args }) => {
      if (closed) return;
      if (args?.jobId === undefined && batchIds(args?.jobIds)) {
        followingLocalRerun = false;
        explicitBatch = args.jobIds;
        explicitHostTarget = undefined;
        if (batchTarget && sameJobs(batchTarget.card.ids, explicitBatch)) return;
        targetRef.current = "";
        targetVisit.current++;
        current = undefined;
        observedByWatch = false;
        batchTarget = {card:{ids:explicitBatch}};
        stopWatch();
        setErrorMsg(null);
        setBatch({ ids: explicitBatch });
      } else if (jobIdOk(args?.jobId)) {
        setBatch(null);
        explicitBatch = undefined;
        explicitHostTarget = args.jobId;
        followingLocalRerun = false;
        select(args.jobId);
      }
    };
    app.ontoolresult = (params) => {
      // After a local rerun, only its watch or a newer exact input may update the view.
      if (closed || followingLocalRerun) return;
      const text = params.content?.find((c) => c.type === "text")?.text;
      let data = resultFields(params.structuredContent);
      if (!isJobSnapshot(data?.job) && !Array.isArray(data?.jobs) &&
          typeof data?.error !== "string" && text) {
        try { data = resultFields(JSON.parse(text)) ?? data; } catch { /* Plain-text tool errors are valid. */ }
      }
      const fallbackProof = watchGrant(data?.progressView);
      if (!explicitHostTarget && batchIds(data?.jobIds) && Array.isArray(data.jobs) &&
          (typeof data.allTerminal === "boolean" || data.jobs.length>1)) {
        const snapshots=data.jobs;
        const ids=snapshots.map(item=>item?.id);
        if (batchIds(ids) && sameJobs(data.jobIds.filter(id=>ids.includes(id)),ids) &&
            (!explicitBatch || sameJobs(explicitBatch,ids)) && snapshots.every(isJobSnapshot)) {
          const previous=batchTarget&&sameJobs(batchTarget.card.ids,ids)?batchTarget:undefined;
          const jobs=snapshots.map((item:ComfyJob,index:number)=>{
            const prior=previous?.card.jobs?.[index];
            return prior&&(isFinalJobStatus(prior.status)||previous?.observed&&!isFinalJobStatus(item.status))
              ? prior : item;
          });
          targetRef.current = "";
          targetVisit.current++;
          current=undefined;
          observedByWatch=false;
          failures=0;
          setErrorMsg(null);
          const card={ids,jobs,timedOut:data.timedOut===true};
          batchTarget={card,proof:fallbackProof??previous?.proof,observed:previous?.observed};
          setBatch(card);
          start();
        }
        return;
      }
      const incoming = data?.job;
      if (!isJobSnapshot(incoming)) {
        if (params.isError && !observedByWatch) {
          const message = typeof data?.error === "string" ? data.error : text;
          setErrorMsg(message?.slice(0, 600) || "插件调用未返回可显示的任务。");
        }
        return;
      }
      if (explicitBatch) return;
      if (explicitHostTarget && (incoming.id !== explicitHostTarget || incoming.id !== targetRef.current)) return;
      const nextProof = watchGrant(params._meta?.["agy-comfyui/inline-watch"]);
      if (incoming.id === targetRef.current && observedByWatch) {
        // Keep an existing terminal readback. If a watch stopped at
        // unresolved, an exact host reply can finish the meter without
        // granting the progress-only card access to media or actions.
        if (current && !isFinalJobStatus(current.status) && isFinalJobStatus(incoming.status)) {
          const limited = access.current.progressOnly || data?.progressOnly === true;
          const completed = incoming.status === "completed";
          const snapshot = limited ? {
            ...current, status: incoming.status,
            durationMs: incoming.durationMs,
            progress: {
              isDeterminate: completed, percent: completed ? 100 : null,
              label: statusText(incoming.status),
            },
          } : incoming;
          setErrorMsg(null);
          select(incoming.id, snapshot, undefined, limited);
        } else if ((fallbackProof && fallbackProof !== progressProof) || (nextProof && nextProof !== proof)) {
          progressProof = fallbackProof ?? progressProof;
          proof = nextProof ?? proof;
          if (current?.status === "queued" || current?.status === "running") start();
        }
        return;
      }
      setErrorMsg(null);
      setBatch(null);
      select(incoming.id, incoming, nextProof, data?.progressOnly === true,false,fallbackProof);
    };
    const resumeBatch = () => {
      if (batchTarget && !document.hidden) start();
    };
    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) stopWatch();
      else close();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) start();
    };
    const close = () => {
      retireStudioApp(app);
      closed = true;
      ready = false;
      targetVisit.current++;
      stopWatch();
      appRef.current = null;
      document.removeEventListener("visibilitychange", start);
      window.removeEventListener("focus", resumeBatch);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    };
    app.onteardown = async () => {
      close();
      return {};
    };
    document.addEventListener("visibilitychange", start);
    window.addEventListener("focus", resumeBatch);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    void connectStudioApp(app)
      .then(() => {
        if (!closed) {
          ready = true;
          setCanMessage(!!app.getHostCapabilities()?.message?.text);
          start();
        }
      })
      .catch((e) => {
        if (!closed) setErrorMsg(String(e));
      });
    return () => {
      close();
      void app.close().catch(() => {});
    };
  }, []);

  const statusText = (s?: ComfyJob["status"]) => {
    switch (s) {
      case "running":
        return "生成中";
      case "queued":
        return "排队中";
      case "completed":
        return "已完成";
      case "failed":
        return "已失败";
      case "canceled":
        return "已取消";
      case "unresolved":
        return "结果待确认";
      default:
        return "准备中";
    }
  };

  const handleAction = async (action: "cancel" | "recheck") => {
    if (!appRef.current || !job || targetRef.current !== job.id || access.current.progressOnly || actionLock.current) return;
    const app = appRef.current;
    actionLock.current = true;
    setBusy(true);
    const target = job.id;
    const terminalStatus = action === "recheck" && partialTerminal(job) ? job.status : undefined;
    const visit = targetVisit.current, epoch = access.current.epoch;
    const isCurrent = () => appRef.current === app && targetRef.current === target &&
      targetVisit.current === visit && access.current.epoch === epoch && !access.current.progressOnly;
    const beforeDispatch = () => {
      if (!isCurrent()) throw Error("原任务或访问范围已切换；未发送请求。");
    };
    setActionMessage(null);
    try {
      const res =
        action === "recheck"
          ? await callServerJson<{ job: ComfyJob; readback?:unknown }>(app, "comfyui_get_job", {
              jobId: target,
              reconcile: true,
            }, undefined, beforeDispatch)
          : await callServerJson<{ job?: ComfyJob }>(app, "comfyui_ui_job_action", {
              action,
              jobId: target,
            }, undefined, beforeDispatch).catch((error:unknown)=>{
              if(error instanceof ServerToolError && controlReceipt(error.data))return error.data as {job?:ComfyJob};
              throw error;
            });
      if (!isCurrent()) return;
      if (action === "cancel") {
        const readback = controlReadback("cancel",res,"zh-CN",target);
        if(readback){
          setActionMessage(readback.message);
          if(readback.confirmed && isJobSnapshot(res.job) && res.job.id===target)selectRef.current(target,res.job);
          return;
        }
      }
      if (res.job?.id !== target) {
        throw Error("任务编号不匹配；未展示其他任务的结果。");
      }
      if (!isJobSnapshot(res.job)) throw Error("宿主未返回可显示的任务快照。");
      if (terminalStatus && res.job.status !== terminalStatus)
        throw Error(t("zh-CN", "terminalOutputMismatch"));
      if (action === "recheck") {
        setErrorMsg(null);
        setActionMessage(jobReadbackFeedback("readback" in res ? res.readback : undefined, res.job, !!terminalStatus, "zh-CN"));
      }
      selectRef.current(target, res.job);
    } catch (err: any) {
      if (isCurrent()) setErrorMsg(err?.message || String(err));
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
  };

  const pct = job?.status === "unresolved" ? null : job?.progress.percent;
  const expectedOutput = displayableOutput(job);
  const actionVisit = targetVisit.current, actionEpoch = access.current.epoch, actionApp = appRef.current;
  const visibleMedia = !progressOnly && expectedOutput && outputMedia?.outputId === expectedOutput.id &&
    outputMedia.kind === expectedOutput.kind ? outputMedia : null;
  const imgSrc = progressOnly ? null : (visibleMedia?.kind === "image" ? visibleMedia.dataUrl : null) || inlineMediaDataUrl(job?.preview?.dataUrl,"image");

  if (batch) return (
    <div class="inline-wrap" data-mcp-content="">
      <div class="card inline-card">
        <div class="job-card-name">ComfyUI 批量任务 · {batch.ids.length} 项</div>
        {errorMsg && <p class="muted" role="status">{errorMsg}</p>}
        {!batch.jobs && !errorMsg && <p class="muted" role="status">正在等待各项结果…</p>}
        {batch.timedOut && <p class="muted" role="status">等待已超时，未完成的任务可能仍在运行。</p>}
        {batch.jobs?.map((item,index) => (
          <div class="batch-progress-row" key={item.id}>
            <div class="job-metrics">
              <span class="job-card-id" title={item.id}>{item.workflowName || item.id}</span>
              <span class={`pill ${item.status}`}>{statusText(item.status)}</span>
            </div>
            <div class="progress-track" role="progressbar" aria-label={`任务 ${index + 1} 进度`}
              aria-valuenow={item.progress.isDeterminate ? item.progress.percent??undefined : undefined}>
              <div class={`progress-fill ${item.status==="completed"?"done":item.status==="running"&&!item.progress.isDeterminate?"indeterminate":""}`}
                style={{width:`${item.progress.percent??0}%`}} />
            </div>
            <div class="job-metrics">
              <small class="muted">{item.progress.label}
                {isFinalJobStatus(item.status) && item.durationMs != null && ` · 耗时 ${formatDuration(item.durationMs)}`}
              </small>
              <small class="muted mono">
                {item.progress.totalNodes && item.progress.executedNodeCount !== undefined &&
                  <span>{item.progress.executedNodeCount}/{item.progress.totalNodes} 节点 </span>}
                {item.progress.isDeterminate && item.progress.percent != null && <span>{item.progress.percent}%</span>}
              </small>
            </div>
          </div>
        ))}
      </div>
    </div>
  );

  return (
    <div class="inline-wrap" data-mcp-content="">
      <div class="card inline-card">
        <div class="job-card-head">
          <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
            <span class="brand-mark" style={{ width: "22px", height: "22px", borderRadius: "6px" }}>
              <IconStudio size={13} />
            </span>
            <div style={{ minWidth: 0 }}>
              <div class="job-card-name">{job?.workflowName || "ComfyUI 生成任务"}</div>
              {job?.id && <span class="job-card-id">{job.id}</span>}
            </div>
          </div>
          <div style={{ display: "flex", gap: "6px", alignItems: "center", flexShrink: 0 }}>
            {ws && (
              <span class="conn-pill">
                <span class={`dot ${ws.connected ? "ok" : ws.reconnecting ? "warn" : "off"}`} />
                {ws.connected ? "WS 实时" : "离线"}
              </span>
            )}
            <span class={`pill ${job?.status || "queued"}`}>{statusText(job?.status)}</span>
          </div>
        </div>

        {job?.status !== "unresolved" && (job || !errorMsg) && (
          <div class="progress-track" role="progressbar"
            aria-label={job?.status === "running" ? "当前节点进度" : "生成任务进度"}
            aria-valuenow={job?.status === "completed" ? 100 : job?.progress.isDeterminate ? pct ?? undefined : undefined}
          >
            <div
              class={`progress-fill ${
                job?.status === "completed"
                  ? "done"
                  : !job?.progress.isDeterminate && job?.status === "running"
                    ? "indeterminate"
                    : ""
              }`}
              style={{ width: `${job?.status === "completed" ? 100 : (pct ?? 0)}%` }}
            />
          </div>
        )}

        <div class="job-metrics" style={{ marginTop: "4px" }}>
          <span class="muted">{job?.progress.label || (errorMsg ? "" : "初始化中...")}</span>
          <span class="mono muted" style={{ fontSize: "11px" }}>
            {job?.progress.totalNodes && job?.progress.executedNodeCount !== undefined ? (
              <span>
                {job.progress.executedNodeCount}/{job.progress.totalNodes} 节点 ·{" "}
              </span>
            ) : null}
            {job?.durationMs ? (
              <span>
                {formatDuration(job.durationMs)}
                {pct !== null && pct !== undefined ? " · " : ""}
              </span>
            ) : null}
            {pct !== null && pct !== undefined ? <span>{pct}%</span> : null}
          </span>
        </div>

        {visibleMedia && partialTerminal(job) && (
          <p class="muted">{t("zh-CN", "partialOutputs")}</p>
        )}
        {visibleMedia?.kind === "video" && (
          <div class="inline-media-stage">
            <video src={visibleMedia.dataUrl} controls />
          </div>
        )}
        {visibleMedia?.kind === "audio" && (
          <div class="panel-section" style={{ marginTop: "10px", padding: "8px 10px" }}>
            <audio src={visibleMedia.dataUrl} controls style={{ width: "100%" }} />
          </div>
        )}
        {imgSrc && visibleMedia?.kind !== "video" && visibleMedia?.kind !== "audio" && (
          <div class="inline-media-stage">
            <img src={imgSrc} alt={job?.workflowName || "preview"} />
          </div>
        )}

        {job && !progressOnly && <JobTextPreviews items={job.textOutputs} status={job.status} maxItems={20} maxUnits={500} />}

        {!progressOnly && job?.error && <div class="error-callout">错误: {job.error.message}</div>}

        {actionMessage && <div class="panel-section" role="status">{actionMessage}</div>}
        {errorMsg && (
          <div class="error-callout" style={{ fontSize: "11.5px" }}>
            {errorMsg}
          </div>
        )}

        {job && (
          <div class="job-card-footer">
            {!progressOnly && job.status === "unresolved" && (
              <button disabled={busy} class="btn sm" onClick={() => void handleAction("recheck")}>
                核对原任务结果
              </button>
            )}
            {!progressOnly && partialTerminal(job) && job.pendingTerminalOutputs === true && (
              <button disabled={busy} class="btn sm" onClick={() => void handleAction("recheck")}>
                {t("zh-CN", busy ? "checkingPartialOutputs" : "checkPartialOutputs")}
              </button>
            )}
            {!progressOnly && (job.status === "running" || job.status === "queued") && (
              <button
                disabled={busy}
                class="btn danger sm"
                onClick={() => void handleAction("cancel")}
              >
                <IconStop size={11} />
                取消任务
              </button>
            )}
            {!progressOnly && completedLinkedJob(job) && (
              <small class="muted">旧版已完成任务不能原样重跑。请在 Studio 核对工作流、参数与设备后另行提交。</small>
            )}
            {!progressOnly && !completedLinkedJob(job) && (job.status === "failed" ||
              job.status === "canceled" ||
              job.status === "completed") && (
              <RetryJob
                key={job.id}
                id={job.id}
                ledger={rerunLedger.current}
                app={actionApp}
                currentTarget={() => appRef.current === actionApp && targetRef.current === job.id &&
                  targetVisit.current === actionVisit && access.current.epoch === actionEpoch && !access.current.progressOnly}
                onRecorded={(next) => {
                  if (targetRef.current === job.id) selectRef.current(next.id, undefined, undefined, false, true);
                }}
              />
            )}
            {canMessage ? (
              <span style={{ display: "inline-flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                {confirmOpen ? (
                  <>
                    <small class="muted">将向当前对话请求打开 Studio，可能触发模型调用。</small>
                    <button class="btn sm" onClick={() => setConfirmOpen(false)}>
                      返回
                    </button>
                    <button
                      class="btn primary sm"
                      onClick={async () => {
                        const visit=targetVisit.current;
                        setConfirmOpen(false);
                        try {
                          const r = await appRef.current?.sendMessage({
                            role: "user",
                            content: [
                              {
                                type: "text",
                                text: "请打开 ComfyUI Studio 查看任务 " + job.id + " 的详情。",
                              },
                            ],
                          });
                          if (r?.isError) throw Error("宿主拒绝请求。");
                        } catch (e) {
                          if(targetVisit.current===visit)setErrorMsg(String(e));
                        }
                      }}
                    >
                      确认请求打开
                    </button>
                  </>
                ) : (
                  <button class="btn primary sm" onClick={() => setConfirmOpen(true)}>
                    <IconSend size={12} />
                    请求对话打开 Studio…
                  </button>
                )}
              </span>
            ) : (
              <small class="muted">可从 Antigravity 插件菜单打开 ComfyUI Studio。</small>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

render(<InlineJobCard />, document.body);
