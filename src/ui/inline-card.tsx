import { render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ComfyJob, WsStatusSnapshot } from "../shared/types.js";
import { formatDuration } from "./i18n.js";
import { callServerJson, connectStudioApp, createStudioApp } from "./rpc.js";
import "./styles.css";

interface UiSnapshotPayload {
  ws: WsStatusSnapshot;
  jobs: Array<ComfyJob>;
}

function InlineJobCard() {
  const [job, setJob] = useState<ComfyJob | null>(null);
  const [ws, setWs] = useState<WsStatusSnapshot | null>(null);
  const [outputPreviewUrl, setOutputPreviewUrl] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const appRef = useRef<ReturnType<typeof createStudioApp> | null>(null);
  const targetJobIdRef = useRef<string | null>(null);

  useEffect(() => {
    const app = createStudioApp("agy-comfyui-inline-card");
    appRef.current = app;

    app.ontoolresult = (params) => {
      const text = params.content?.find((c) => c.type === "text")?.text;
      if (!text) return;
      try {
        const parsed = JSON.parse(text);
        if (parsed?.job?.id) {
          targetJobIdRef.current = parsed.job.id;
          setJob(parsed.job);
        }
      } catch {
        // ignore non-json tool results
      }
    };

    app.ontoolinput = () => {
      // Trigger refresh when tool arguments finish arriving
      void refresh();
    };

    const refresh = async () => {
      try {
        const state = await callServerJson<UiSnapshotPayload>(app, "comfyui_ui_state", {
          jobLimit: 10,
          assetLimit: 5,
          includePreviews: true,
        });
        setWs(state.ws);
        const targetId = targetJobIdRef.current;
        const found = targetId
          ? state.jobs.find((j) => j.id === targetId)
          : state.jobs[0];
        if (found) {
          targetJobIdRef.current = found.id;
          setJob(found);
          if (found.status === "completed" && found.outputs?.[0] && !outputPreviewUrl) {
            try {
              const media = await callServerJson<{ dataUrl?: string }>(app, "comfyui_ui_job_media", {
                assetId: found.outputs[0].id,
                jobId: found.id,
                mode: "asset",
              });
              if (media.dataUrl) setOutputPreviewUrl(media.dataUrl);
            } catch {
              // ignore preview load failure
            }
          }
        }
      } catch (err: any) {
        setErrorMsg(err?.message || String(err));
      }
    };

    let timer: number | undefined;
    void connectStudioApp(app).then(async () => {
      await refresh();
      timer = window.setInterval(() => {
        const st = job?.status;
        if (st && (st === "completed" || st === "failed" || st === "canceled")) {
          return;
        }
        void refresh();
      }, 950);
    });

    return () => {
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [job?.status, outputPreviewUrl]);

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
      default:
        return "准备中";
    }
  };

  const handleAction = async (action: "cancel" | "retry") => {
    if (!appRef.current || !job) return;
    try {
      const res = await callServerJson<{ job: ComfyJob }>(appRef.current, "comfyui_ui_job_action", {
        action,
        jobId: job.id,
      });
      if (res.job) {
        targetJobIdRef.current = res.job.id;
        setJob(res.job);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || String(err));
    }
  };

  const pct = job?.progress.percent;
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

        <div class="progress-track">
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
            {(job.status === "running" || job.status === "queued") && (
              <button class="btn danger sm" onClick={() => void handleAction("cancel")}>
                取消任务
              </button>
            )}
            {(job.status === "failed" || job.status === "canceled" || job.status === "completed") && (
              <button class="btn sm" onClick={() => void handleAction("retry")}>
                重新运行
              </button>
            )}
            <button
              class="btn primary sm"
              onClick={() => {
                if (appRef.current) {
                  void appRef.current.sendMessage({
                    role: "user",
                    content: [{ type: "text", text: `请打开 ComfyUI Studio 查看任务 ${job.id} 的详情。` }],
                  });
                }
              }}
            >
              打开 Studio
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

render(<InlineJobCard />, document.body);
