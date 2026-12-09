import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ComfyJob, WsStatusSnapshot } from "../shared/types.js";
import { formatDuration } from "./i18n.js";
import { callServerJson, connectStudioApp, createStudioApp } from "./rpc.js";
import { RetryJob,type RetryLedger } from "./job-tools.js";
import "./styles.css";

function InlineJobCard() {
  const [job, setJob] = useState<ComfyJob | null>(null);
  const [ws, setWs] = useState<WsStatusSnapshot | null>(null);
  const [outputPreviewUrl, setOutputPreviewUrl] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const appRef = useRef<ReturnType<typeof createStudioApp> | null>(null);
  const selectRef = useRef<(id: string, data?: ComfyJob) => void>(() => {});
  const targetRef = useRef('');
  const actionLock = useRef(false),rerunLedger=useRef<RetryLedger>(new Map());
  const [busy, setBusy] = useState(false),[canMessage,setCanMessage]=useState(false),[confirmOpen,setConfirmOpen]=useState(false);

  useEffect(() => {
    const app = createStudioApp("agy-comfyui-inline-card");
    appRef.current = app;
    let ready = false, closed = false, generation = 0;
    let controller: AbortController | undefined;
    let timer: number | undefined;
    let current: ComfyJob | undefined;
    const stopWatch = () => {
      generation++;
      controller?.abort();
      window.clearTimeout(timer);
    };
    const start = () => {
      stopWatch();
      const id = targetRef.current;
      if (!ready || closed || !id || document.hidden || (current?.id === id && current.status === 'unresolved')) return;
      const epoch = generation;
      controller = new AbortController();
      const signal = controller.signal;
      const alive = () => epoch === generation && !closed && !signal.aborted;
      const watch = async (first: boolean) => {
        try {
          // The card follows only the job specified by this invocation. A missing,
          // malformed or late host launch is never grounds to read "latest job".
          const res = await callServerJson<{ ws?: WsStatusSnapshot; job?: ComfyJob }>(
            app, "comfyui_watch_job", { jobId: id, includePreview: true, waitMs: first ? 0 : 12000 }, signal);
          if (!alive()) return;
          if (res.job?.id !== id) throw new Error("宿主返回了不同的任务编号；未展示该结果。");
          current = res.job;
          setJob(current);
          setErrorMsg(null);
          if (res.ws) setWs(res.ws);
          if (["completed","failed","canceled","unresolved"].includes(current.status)) {
            const image = current.outputs?.find(o => o.kind === 'image');
            if (current.status === 'completed' && image) {
              const media = await callServerJson<{dataUrl?: string}>(app, 'comfyui_ui_job_media',
                { assetId:image.id, jobId:id, mode:'asset' }, signal).catch(() => ({} as {dataUrl?:string}));
              if (alive() && media.dataUrl) setOutputPreviewUrl(media.dataUrl);
            }
            return;
          }
          // A broken/older host may ignore waitMs. Yield to the UI instead of spinning.
          if (alive()) timer = window.setTimeout(() => void watch(false), 120);
        } catch (e) {
          if (!alive()) return;
          setErrorMsg(e instanceof Error ? e.message : String(e));
          timer = window.setTimeout(() => void watch(true), 1500);
        }
      };
      void watch(true);
    };
    const select = (id:string, data?:ComfyJob) => {
      if (closed || typeof id !== 'string' || !id || id.length > 256 || data && data.id !== id) return;
      if (data) current = data;
      else if (targetRef.current !== id) current = undefined;
      if (targetRef.current !== id) {
        targetRef.current = id;
        setWs(null);setConfirmOpen(false);
        setOutputPreviewUrl(null);
        setErrorMsg(null);
        setJob(data || null);
      } else if (data) setJob(data);
      start();
    };
    selectRef.current = select;
    app.ontoolinput = ({arguments: args}) => {
      if (args && typeof args.jobId === 'string') select(args.jobId);
    };
    app.ontoolresult = (params) => {
      try {
        const text = params.content?.find((c) => c.type === "text")?.text;
        const data = params.structuredContent || JSON.parse(text || '{}');
        if (data.job?.id) select(data.job.id, data.job);
      } catch { /* No verified job to display yet. */ }
    };
    const close = () => {
      closed = true; ready = false; stopWatch();
      document.removeEventListener('visibilitychange', start);
      window.removeEventListener('pagehide',close);
    };
    app.onteardown = async () => { close(); return {}; };
    document.addEventListener('visibilitychange', start);
    window.addEventListener('pagehide',close);
    void connectStudioApp(app).then(() => { if (!closed) { ready = true; setCanMessage(!!app.getHostCapabilities()?.message?.text); start(); } })
      .catch(e => { if (!closed) setErrorMsg(String(e)); });
    return () => { close(); void app.close().catch(() => {}); };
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

  const handleAction = async (action: "cancel" | "retry" | "recheck") => {
    if (!appRef.current || !job || actionLock.current) return;
    actionLock.current = true; setBusy(true);
    const target = job.id;
    try {
      const res = action === "recheck"
        ? await callServerJson<{ job: ComfyJob }>(appRef.current, "comfyui_get_job", { jobId: target, reconcile: true })
        : await callServerJson<{ job: ComfyJob }>(appRef.current, "comfyui_ui_job_action", { action, jobId: target });
      if (action === "recheck" && res.job?.id !== target) throw Error("任务编号不匹配；未展示其他任务的结果。");
      if (action === "recheck" && targetRef.current === target) setErrorMsg(res.job.status === 'unresolved' ? "仍未取得可核实的历史记录；未重新提交任务。" : null);
      if (targetRef.current === target && res.job?.id) selectRef.current(res.job.id, res.job);
    } catch (err: any) {
      if (targetRef.current === target) setErrorMsg(err?.message || String(err));
    } finally { actionLock.current = false; setBusy(false); }
  };

  const pct = job?.status === "unresolved" ? null : job?.progress.percent;
  const imgSrc = outputPreviewUrl || job?.preview?.dataUrl;

  return (
    <div style={{ padding: "10px" }}>
      <div class="card">
        <div class="row">
          <div style={{ fontWeight: 700, fontSize: "14px" }}>
            {job?.workflowName || "ComfyUI 生成任务"}
          </div>
          <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
            {ws && (
              <span class="muted">
                <span class={`dot ${ws.connected ? "ok" : ws.reconnecting ? "warn" : "off"}`} />{" "}
                {ws.connected ? "WS 实时" : "离线"}
              </span>
            )}
            <span class={`pill ${job?.status || "queued"}`}>{statusText(job?.status)}</span>
          </div>
        </div>

        {job?.status !== "unresolved" && <div class="progress-track">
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
        </div>}

        <div class="row" style={{ marginTop: "4px" }}>
          <span class="muted">
            {job?.progress.label || "初始化中..."}
          </span>
          <span class="mono muted" style={{ fontSize: "11px" }}>
            {job?.durationMs ? formatDuration(job.durationMs) : ""}
            {pct !== null && pct !== undefined ? ` · ${pct}%` : ""}
          </span>
        </div>

        {imgSrc && (
          <div style={{ marginTop: "10px", textAlign: "center" }}>
            <img
              src={imgSrc}
              alt={job?.workflowName || "preview"}
              style={{ maxWidth: "100%", maxHeight: "280px", borderRadius: "8px", objectFit: "contain" }}
            />
          </div>
        )}

        {job?.error && (
          <div style={{ marginTop: "8px", color: "var(--agy-danger)", fontSize: "12px" }}>
            错误: {job.error.message}
          </div>
        )}

        {errorMsg && (
          <div style={{ marginTop: "6px", color: "var(--agy-danger)", fontSize: "11px" }}>{errorMsg}</div>
        )}

        {job && (
          <div class="row" style={{ marginTop: "10px", justifyContent: "flex-end" }}>
            {job.status === "unresolved" &&
              <button disabled={busy} class="btn sm" onClick={() => void handleAction("recheck")}>核对原任务结果</button>}
            {(job.status === "running" || job.status === "queued") && (
              <button disabled={busy} class="btn danger sm" onClick={() => void handleAction("cancel")}>
                取消任务
              </button>
            )}
            {(job.status === "failed" || job.status === "canceled" || job.status === "completed") && (
              <RetryJob key={job.id} id={job.id} ledger={rerunLedger.current} app={appRef.current} onSuccess={next=>{if(targetRef.current===job.id)selectRef.current(next.id);}}/>
            )}
            {canMessage?<span>{confirmOpen?<><small>将向当前对话请求打开 Studio，可能触发模型调用。</small>
              <button class="btn sm" onClick={()=>setConfirmOpen(false)}>返回</button>
              <button class="btn sm" onClick={async()=>{setConfirmOpen(false);try{const r=await appRef.current?.sendMessage({role:'user',content:[{type:'text',text:'请打开 ComfyUI Studio 查看任务 '+job.id+' 的详情。'}]});if(r?.isError)throw Error('宿主拒绝请求。');}catch(e){setErrorMsg(String(e));}}}>确认请求打开</button></>
              :<button class="btn primary sm" onClick={()=>setConfirmOpen(true)}>请求对话打开 Studio…</button>}</span>
              :<small>可从 Antigravity 插件菜单打开 ComfyUI Studio。</small>}
          </div>
        )}
      </div>
    </div>
  );
}

render(<InlineJobCard />, document.body);
