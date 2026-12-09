import { render } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type {
  AssetRecord,
  ComfyJob,
  ComfySystemStats,
  ExternalExecutionSnapshot,
  LogEntry,
  PluginSettings,
  UiLanguage,
  WorkflowParamSpec,
  WorkflowRecord,
  WsStatusSnapshot,
} from "../shared/types.js";
import { formatBytesGb, formatDuration, t } from "./i18n.js";
import { callServerJson, connectStudioApp, createStudioApp } from "./rpc.js";
import "./styles.css";

interface UiWorkflowSummary {
  id: string;
  name: string;
  category: string;
  tags: string[];
  description: string;
  sourceFormat: WorkflowRecord["sourceFormat"];
  nodeCount: number;
  params: WorkflowParamSpec[];
  loadArea: WorkflowRecord["loadArea"];
  skillFiles: string[];
  verified?: boolean;
  updatedAt: string;
}

interface StudioStatePayload {
  ws: WsStatusSnapshot;
  systemStats?: ComfySystemStats | null;
  externalExecution?: ExternalExecutionSnapshot | null;
  settings: PluginSettings;
  jobs: ComfyJob[];
  workflows: UiWorkflowSummary[];
  assets: AssetRecord[];
  logs: LogEntry[];
}

type TabKey = "queue" | "workflows" | "assets" | "settings";

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(bin);
}

function toFileUri(localPath: string): string {
  const norm = localPath.replace(/\\/g, "/");
  return norm.startsWith("/") ? `file://${norm}` : `file:///${norm}`;
}

function StudioApp() {
  const [tab, setTab] = useState<TabKey>("queue");
  const [lang, setLang] = useState<UiLanguage>("zh-CN");
  const [state, setState] = useState<StudioStatePayload | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [supportsCurrentChatMessage, setSupportsCurrentChatMessage] = useState<boolean>(true);

  // Queue filter
  const [jobFilter, setJobFilter] = useState<"all" | ComfyJob["status"]>("all");

  // Workflow selection & editing
  const [wfSearch, setWfSearch] = useState("");
  const [wfCategory, setWfCategory] = useState("all");
  const [selectedWfId, setSelectedWfId] = useState<string | null>(null);
  const [paramDraft, setParamDraft] = useState<Record<string, unknown>>({});
  const [batchCount, setBatchCount] = useState<number>(1);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importName, setImportName] = useState("");
  const [importJsonText, setImportJsonText] = useState("");
  const [skillContent, setSkillContent] = useState("");
  const [skillOpen, setSkillOpen] = useState(false);

  // Assets gallery & lightbox
  const [assetFilter, setAssetFilter] = useState<"all" | "image" | "video" | "audio">("all");
  const [assetSearch, setAssetSearch] = useState("");
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const [lightboxAsset, setLightboxAsset] = useState<AssetRecord | null>(null);
  const [lightboxDataUrl, setLightboxDataUrl] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Settings draft
  const [settingsDraft, setSettingsDraft] = useState<Partial<PluginSettings>>({});

  const appRef = useRef<ReturnType<typeof createStudioApp> | null>(null);

  const loadSnapshot = async () => {
    if (!appRef.current) return;
    try {
      const next = await callServerJson<StudioStatePayload>(appRef.current, "comfyui_ui_state", {
        jobLimit: 40,
        assetLimit: 60,
        includePreviews: true,
      });
      setState(next);
      if (next.settings?.language && !settingsDraft.language) {
        setLang(next.settings.language);
      }
    } catch (err: any) {
      setStatusBanner(err?.message || String(err));
    }
  };

  useEffect(() => {
    const app = createStudioApp("agy-comfyui-studio");
    appRef.current = app;

    app.ontoolresult = (params) => {
      const text = params.content?.find((c) => c.type === "text")?.text;
      if (!text) return;
      try {
        const parsed = JSON.parse(text);
        if (parsed.initialTab) setTab(parsed.initialTab);
        if (parsed.focusWorkflowId) setSelectedWfId(parsed.focusWorkflowId);
      } catch {
        // ignore
      }
      void loadSnapshot();
    };

    let timer: number | undefined;
    void connectStudioApp(app).then(async () => {
      const caps = app.getHostCapabilities() as Record<string, any> | undefined;
      // In Antigravity `global` full-page sidebar mode, conversation-only `message` capability is omitted
      setSupportsCurrentChatMessage(Boolean(caps?.message));
      await loadSnapshot();
      timer = window.setInterval(() => {
        void loadSnapshot();
      }, 1500);
    });

    return () => {
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, []);

  const selectedWf = useMemo(
    () => state?.workflows.find((w) => w.id === selectedWfId) || state?.workflows[0] || null,
    [state?.workflows, selectedWfId],
  );

  useEffect(() => {
    if (!selectedWf) return;
    const draft: Record<string, unknown> = {};
    for (const p of selectedWf.params) {
      draft[p.key] = p.currentValue ?? p.defaultValue ?? "";
    }
    setParamDraft(draft);
  }, [selectedWf?.id]);

  // Lazy load thumbnails cleanly through max-2 RPC queue for visible image assets
  useEffect(() => {
    if (tab !== "assets" || !state?.assets || !appRef.current) return;
    for (const asset of state.assets.slice(0, 12)) {
      if (asset.kind !== "image" || thumbUrls[asset.id]) continue;
      void callServerJson<{ dataUrl?: string }>(appRef.current, "comfyui_ui_job_media", {
        assetId: asset.id,
        mode: "asset",
      })
        .then((res) => {
          if (res.dataUrl) {
            setThumbUrls((prev) => ({ ...prev, [asset.id]: res.dataUrl! }));
          }
        })
        .catch(() => {});
    }
  }, [tab, state?.assets]);

  const filteredJobs = useMemo(() => {
    const jobs = state?.jobs || [];
    if (jobFilter === "all") return jobs;
    return jobs.filter((j) => j.status === jobFilter);
  }, [state?.jobs, jobFilter]);

  const filteredWorkflows = useMemo(() => {
    let list = state?.workflows || [];
    if (wfCategory !== "all") list = list.filter((w) => w.category === wfCategory);
    if (wfSearch.trim()) {
      const q = wfSearch.toLowerCase();
      list = list.filter(
        (w) =>
          w.name.toLowerCase().includes(q) ||
          w.id.toLowerCase().includes(q) ||
          w.tags.some((tag) => tag.toLowerCase().includes(q)),
      );
    }
    return list;
  }, [state?.workflows, wfCategory, wfSearch]);

  const filteredAssets = useMemo(() => {
    let list = state?.assets || [];
    if (assetFilter !== "all") list = list.filter((a) => a.kind === assetFilter);
    if (assetSearch.trim()) {
      const q = assetSearch.toLowerCase();
      list = list.filter(
        (a) =>
          a.filename.toLowerCase().includes(q) ||
          a.workflowName.toLowerCase().includes(q) ||
          (a.modelSummary || "").toLowerCase().includes(q),
      );
    }
    return list;
  }, [state?.assets, assetFilter, assetSearch]);

  const runJobAction = async (
    action:
      | "cancel"
      | "retry"
      | "clear_pending_queue"
      | "interrupt_current"
      | "delete_asset"
      | "open_dir"
      | "free_memory"
      | "clear_logs",
    extraArgs: Record<string, unknown> = {},
  ) => {
    if (!appRef.current) return;
    try {
      await callServerJson(appRef.current, "comfyui_ui_job_action", { action, ...extraArgs });
      await loadSnapshot();
    } catch (err: any) {
      setStatusBanner(err?.message || String(err));
    }
  };

  const handleSendJobToAgent = async (job: ComfyJob, forceNewThread = false) => {
    if (!appRef.current) return;
    const text = `ComfyUI 任务 ${job.id} (${job.workflowName}) 已完成，输出: ${job.outputs
      .map((o) => o.localPath || o.filename)
      .join(", ")}。请查看结果并继续处理。`;
    const useNew = forceNewThread || !supportsCurrentChatMessage;
    try {
      const params: any = {
        role: "user",
        content: [{ type: "text", text }],
        ...(useNew ? { _meta: { "com.google.antigravity/message": { target: "new" } } } : {}),
      };
      const res = await appRef.current.sendMessage(params);
      if (res?.isError) {
        setStatusBanner("宿主拒绝了消息发送（请先复制文件路径或在对话中引用任务 ID）。");
      }
    } catch (err: any) {
      setStatusBanner(`当前界面不支持直接发消息：${err?.message || err}`);
    }
  };

  const handleOpenFileInAntigravity = async (localPath?: string) => {
    if (!appRef.current || !localPath) return;
    try {
      await (appRef.current as any).request({
        method: "com.google.antigravity/toggle-aux-pane",
        params: {
          tabType: "fileView",
          uri: toFileUri(localPath),
        },
      });
    } catch {
      // Fallback: open containing folder natively
      await runJobAction("open_dir");
    }
  };

  const handleImportJson = async () => {
    if (!appRef.current || !importJsonText.trim()) return;
    try {
      const res = await callServerJson<{ workflow: UiWorkflowSummary }>(
        appRef.current,
        "comfyui_ui_workflow_action",
        {
          action: "import_json",
          name: importName.trim() || "Imported Workflow",
          jsonText: importJsonText,
        },
      );
      setImportModalOpen(false);
      setImportJsonText("");
      setImportName("");
      if (res.workflow?.id) setSelectedWfId(res.workflow.id);
      await loadSnapshot();
    } catch (err: any) {
      setStatusBanner(err?.message || String(err));
    }
  };

  const handleSyncFromComfy = async () => {
    if (!appRef.current) return;
    try {
      const res = await callServerJson<{ found: number; importedCount: number; imported: string[] }>(
        appRef.current,
        "comfyui_ui_workflow_action",
        { action: "sync_all_comfy_userdata" },
      );
      setStatusBanner(
        res.importedCount > 0
          ? `已从 ComfyUI Desktop 同步 ${res.importedCount} 个新工作流：${res.imported.join("、")}`
          : `已检查 ComfyUI Desktop（共 ${res.found} 个文件，均已同步或为空）。`,
      );
      await loadSnapshot();
    } catch (err: any) {
      setStatusBanner(err?.message || String(err));
    }
  };

  const handleFileImport = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file || !appRef.current) return;
    try {
      if (file.name.endsWith(".zip")) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        await callServerJson(appRef.current, "comfyui_ui_workflow_action", {
          action: "import_zip",
          zipBase64: toBase64(bytes),
        });
      } else {
        const text = await file.text();
        await callServerJson(appRef.current, "comfyui_ui_workflow_action", {
          action: "import_json",
          name: file.name.replace(/\.json$/i, ""),
          jsonText: text,
        });
      }
      await loadSnapshot();
    } catch (err: any) {
      setStatusBanner(err?.message || String(err));
    } finally {
      input.value = "";
    }
  };

  const handleMediaParamUpload = async (paramKey: string, e: Event) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file || !appRef.current) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const res = await callServerJson<{ comfyRef: string }>(
        appRef.current,
        "comfyui_ui_workflow_action",
        {
          action: "upload_media",
          filename: file.name,
          mediaBase64: toBase64(bytes),
        },
      );
      setParamDraft((d) => ({ ...d, [paramKey]: res.comfyRef }));
      setStatusBanner(`已上传 ${file.name} 至 ComfyUI input (${res.comfyRef})`);
    } catch (err: any) {
      setStatusBanner(err?.message || String(err));
    } finally {
      input.value = "";
    }
  };

  const handleExportZip = async (workflowId: string) => {
    if (!appRef.current) return;
    try {
      const res = await callServerJson<{ filename: string; base64: string }>(
        appRef.current,
        "comfyui_ui_workflow_action",
        { action: "export_zip", workflowId },
      );
      await appRef.current.downloadFile({
        contents: [
          {
            type: "resource",
            resource: {
              uri: `file:///${res.filename}`,
              mimeType: "application/zip",
              blob: res.base64,
            },
          },
        ],
      });
    } catch (err: any) {
      setStatusBanner(err?.message || String(err));
    }
  };

  const handleOpenLightbox = async (asset: AssetRecord) => {
    setLightboxAsset(asset);
    setLightboxDataUrl(thumbUrls[asset.id] || null);
    if (!appRef.current) return;
    try {
      const res = await callServerJson<{ dataUrl?: string; tooLargeForInline?: boolean; sizeBytes?: number }>(
        appRef.current,
        "comfyui_ui_job_media",
        { assetId: asset.id, mode: "asset" },
      );
      if (res.dataUrl) {
        setLightboxDataUrl(res.dataUrl);
      } else if (res.tooLargeForInline) {
        setStatusBanner(
          `文件 ${asset.filename} 较大 (${Math.round((res.sizeBytes || 0) / 1024)} KB)，请点击「打开输出目录」查看本地文件。`,
        );
      }
    } catch (err: any) {
      setStatusBanner(err?.message || String(err));
    }
  };

  const wsConnected = state?.ws.connected;
  const activeSettings: PluginSettings = {
    ...(state?.settings || ({} as PluginSettings)),
    ...settingsDraft,
  };

  // GPU telemetry calculation
  const primaryGpu = state?.systemStats?.devices?.[0];
  const vramTotal = primaryGpu?.vram_total || 0;
  const vramFree = primaryGpu?.vram_free || 0;
  const vramUsed = Math.max(0, vramTotal - vramFree);
  const vramPct = vramTotal > 0 ? Math.min(100, Math.round((vramUsed / vramTotal) * 100)) : 0;

  return (
    <div class="studio-shell">
      <header class="topbar">
        <div class="brand">
          <span>{t(lang, "appTitle")}</span>
          <span class="pill" style={{ background: "var(--agy-surface-alt)" }}>
            <span class={`dot ${wsConnected ? "ok" : state?.ws.reconnecting ? "warn" : "off"}`} />
            {wsConnected
              ? t(lang, "connected")
              : state?.ws.reconnecting
                ? t(lang, "reconnecting")
                : t(lang, "disconnected")}
          </span>
          {state?.ws.queueRemaining ? (
            <span class="pill queued">队列: {state.ws.queueRemaining}</span>
          ) : null}
        </div>
        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
          <button
            class="btn sm"
            onClick={() =>
              void callServerJson(appRef.current!, "comfyui_ui_settings_action", {
                action: "auto_detect",
              }).then(loadSnapshot)
            }
          >
            {t(lang, "autoDetect")}
          </button>
          <button class="btn sm" onClick={() => void runJobAction("free_memory")}>
            {t(lang, "freeVram")}
          </button>
          <button class="btn danger sm" onClick={() => void runJobAction("interrupt_current")}>
            {t(lang, "interruptNow")}
          </button>
          <button class="btn sm" onClick={() => void runJobAction("clear_pending_queue")}>
            {t(lang, "clearQueue")}
          </button>
          <button
            class="btn sm"
            onClick={() => setLang(lang === "zh-CN" ? "en" : "zh-CN")}
          >
            {lang === "zh-CN" ? "EN" : "中文"}
          </button>
        </div>
      </header>

      {/* Live Hardware Telemetry Strip */}
      <div class="telemetry-bar">
        <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
          {primaryGpu ? (
            <>
              <span style={{ fontWeight: 600 }}>{primaryGpu.name}</span>
              <span class="vram-meter">
                <span class="muted">VRAM</span>
                <span class="vram-track">
                  <span
                    class={`vram-fill ${vramPct >= 85 ? "high" : ""}`}
                    style={{ width: `${vramPct}%` }}
                  />
                </span>
                <span class="mono">
                  {formatBytesGb(vramUsed)} / {formatBytesGb(vramTotal)} ({vramPct}%)
                </span>
              </span>
            </>
          ) : (
            <span class="muted">
              {wsConnected ? "已连接本地 ComfyUI" : `等待连接 ${state?.settings.comfyUrl || "http://127.0.0.1:8188"}`}
            </span>
          )}
          {state?.systemStats?.system?.comfyui_version && (
            <span class="muted mono">ComfyUI {state.systemStats.system.comfyui_version}</span>
          )}
        </div>
        <span class="muted mono" style={{ fontSize: "11px" }}>
          {state?.settings.comfyUrl}
        </span>
      </div>

      <nav class="tabs">
        {(
          [
            ["queue", t(lang, "tabQueue"), state?.jobs.filter((j) => j.status === "running" || j.status === "queued").length || 0],
            ["workflows", t(lang, "tabWorkflows"), state?.workflows.length || 0],
            ["assets", t(lang, "tabAssets"), state?.assets.length || 0],
            ["settings", t(lang, "tabSettings"), 0],
          ] as Array<[TabKey, string, number]>
        ).map(([k, label, count]) => (
          <button
            key={k}
            class={`tab-btn ${tab === k ? "active" : ""}`}
            onClick={() => setTab(k)}
          >
            {label}
            {count > 0 ? ` (${count})` : ""}
          </button>
        ))}
      </nav>

      {statusBanner && (
        <div class="main-area" style={{ paddingBottom: 0 }}>
          <div class="card row" style={{ borderColor: "var(--agy-warn)" }}>
            <span>{statusBanner}</span>
            <button class="btn sm" onClick={() => setStatusBanner(null)}>✕</button>
          </div>
        </div>
      )}

      <main class="main-area">
        {/* TAB 1: TASK QUEUE */}
        {tab === "queue" && (
          <>
            {state?.externalExecution && (
              <div class="card" style={{ borderColor: "var(--agy-accent)" }}>
                <div class="row">
                  <div>
                    <strong>ComfyUI Desktop 外部任务运行中</strong>
                    <span class="muted mono" style={{ marginLeft: "8px", fontSize: "11px" }}>
                      {state.externalExecution.promptId.slice(0, 12)}
                    </span>
                  </div>
                  <button class="btn danger sm" onClick={() => void runJobAction("interrupt_current")}>
                    {t(lang, "interruptNow")}
                  </button>
                </div>
                <div class="progress-track">
                  <div
                    class={`progress-fill ${state.externalExecution.percent === null ? "indeterminate" : ""}`}
                    style={{ width: `${state.externalExecution.percent ?? 0}%` }}
                  />
                </div>
                <div class="muted">{state.externalExecution.label}</div>
              </div>
            )}

            <div class="row">
              <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                {(["all", "running", "queued", "completed", "failed", "canceled"] as const).map((f) => (
                  <button
                    key={f}
                    class={`btn sm ${jobFilter === f ? "primary" : ""}`}
                    onClick={() => setJobFilter(f)}
                  >
                    {t(lang, f)}
                  </button>
                ))}
              </div>
            </div>

            {filteredJobs.length === 0 ? (
              <div class="card muted">{t(lang, "noJobs")}</div>
            ) : (
              <div class="jobs-grid">
                {filteredJobs.map((job) => (
                  <div class="card" key={job.id}>
                    <div class="row">
                      <div>
                        <strong>{job.workflowName}</strong>
                        <span class="muted mono" style={{ marginLeft: "8px", fontSize: "11px" }}>
                          {job.id}
                        </span>
                      </div>
                      <span class={`pill ${job.status}`}>{t(lang, job.status)}</span>
                    </div>

                    <div class="progress-track">
                      <div
                        class={`progress-fill ${
                          job.status === "completed"
                            ? "done"
                            : !job.progress.isDeterminate && job.status === "running"
                              ? "indeterminate"
                              : ""
                        }`}
                        style={{
                          width: `${job.status === "completed" ? 100 : (job.progress.percent ?? 0)}%`,
                        }}
                      />
                    </div>

                    <div class="row">
                      <span class="muted">
                        {job.status === "queued" && job.progress.queuePosition
                          ? `${t(lang, "waitingGpu")} (#${job.progress.queuePosition})`
                          : job.progress.label}
                      </span>
                      <span class="mono muted" style={{ fontSize: "11px" }}>
                        {job.progress.percent !== null ? `${job.progress.percent}%` : ""}
                        {job.durationMs ? ` · ${t(lang, "elapsed")} ${formatDuration(job.durationMs)}` : ""}
                      </span>
                    </div>

                    {job.preview?.dataUrl && job.status === "running" && (
                      <div style={{ marginTop: "8px" }}>
                        <img
                          src={job.preview.dataUrl}
                          alt="Live preview"
                          style={{ maxHeight: "180px", borderRadius: "6px" }}
                        />
                      </div>
                    )}

                    {job.error && (
                      <div style={{ marginTop: "6px", color: "var(--agy-danger)", fontSize: "12px" }}>
                        {job.error.nodeType ? `[${job.error.nodeType}] ` : ""}
                        {job.error.message}
                      </div>
                    )}

                    <div class="row" style={{ marginTop: "10px", justifyContent: "flex-end" }}>
                      {(job.status === "running" || job.status === "queued") && (
                        <button class="btn danger sm" onClick={() => void runJobAction("cancel", { jobId: job.id })}>
                          {t(lang, "cancel")}
                        </button>
                      )}
                      {(job.status === "failed" || job.status === "canceled" || job.status === "completed") && (
                        <button class="btn sm" onClick={() => void runJobAction("retry", { jobId: job.id })}>
                          {t(lang, "retry")}
                        </button>
                      )}
                      {job.status === "completed" && job.outputs?.[0]?.localPath && (
                        <button
                          class="btn sm"
                          onClick={() => void handleOpenFileInAntigravity(job.outputs[0].localPath)}
                        >
                          {t(lang, "openInSidePane")}
                        </button>
                      )}
                      {job.status === "completed" && job.outputs.length > 0 && (
                        <button
                          class="btn primary sm"
                          onClick={() => void handleSendJobToAgent(job)}
                        >
                          {supportsCurrentChatMessage ? t(lang, "sendToChat") : t(lang, "startNewChat")}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {/* TAB 2: WORKFLOWS */}
        {tab === "workflows" && (
          <>
            <div class="row">
              <div style={{ display: "flex", gap: "6px", flex: 1, minWidth: "220px" }}>
                <input
                  class="input"
                  placeholder="搜索工作流或标签..."
                  value={wfSearch}
                  onInput={(e) => setWfSearch((e.target as HTMLInputElement).value)}
                />
                <select
                  class="select"
                  style={{ width: "130px" }}
                  value={wfCategory}
                  onChange={(e) => setWfCategory((e.target as HTMLSelectElement).value)}
                >
                  <option value="all">{t(lang, "all")}</option>
                  <option value="txt2img">txt2img</option>
                  <option value="img2img">img2img</option>
                  <option value="video">video</option>
                  <option value="audio">audio</option>
                </select>
              </div>
              <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                <button class="btn primary sm" onClick={() => void handleSyncFromComfy()}>
                  {t(lang, "syncComfyWf")}
                </button>
                <button class="btn sm" onClick={() => setImportModalOpen(true)}>
                  {t(lang, "importJson")}
                </button>
                <label class="btn sm" style={{ cursor: "pointer" }}>
                  {t(lang, "importZip")}
                  <input
                    type="file"
                    accept=".json,.zip"
                    style={{ display: "none" }}
                    onChange={(e) => void handleFileImport(e)}
                  />
                </label>
              </div>
            </div>

            {filteredWorkflows.length === 0 ? (
              <div class="card muted">{t(lang, "noWorkflows")}</div>
            ) : (
              <div class="grid-2">
                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                  {filteredWorkflows.map((wf) => (
                    <div
                      key={wf.id}
                      class="card"
                      style={{
                        cursor: "pointer",
                        borderColor:
                          selectedWf?.id === wf.id ? "var(--agy-accent)" : "var(--agy-border)",
                      }}
                      onClick={() => setSelectedWfId(wf.id)}
                    >
                      <div class="row">
                        <strong>{wf.name}</strong>
                        <span class="pill">{wf.sourceFormat.toUpperCase()}</span>
                      </div>
                      <div class="muted" style={{ marginTop: "4px" }}>
                        {wf.category} · {wf.nodeCount} 节点 · {wf.params.length} 参数
                        {wf.verified ? " · 已验证" : ""}
                      </div>
                    </div>
                  ))}
                </div>

                {selectedWf && (
                  <div class="card">
                    <div class="row">
                      <strong>{selectedWf.name}</strong>
                      <div style={{ display: "flex", gap: "6px" }}>
                        <button
                          class="btn sm"
                          onClick={() =>
                            void callServerJson<any>(appRef.current!, "comfyui_ui_workflow_action", {
                              action: "validate",
                              workflowId: selectedWf.id,
                            }).then((res) =>
                              setStatusBanner(
                                res.validation.valid
                                  ? `工作流验证通过 (${res.validation.nodeCount} 节点)`
                                  : `发现问题: ${res.validation.issues.map((i: any) => i.message).join("; ")}`,
                              ),
                            )
                          }
                        >
                          {t(lang, "validate")}
                        </button>
                        <button class="btn sm" onClick={() => void handleExportZip(selectedWf.id)}>
                          {t(lang, "exportZip")}
                        </button>
                      </div>
                    </div>
                    <p class="muted">{selectedWf.description}</p>

                    <div style={{ fontWeight: 600, margin: "8px 0 6px" }}>{t(lang, "paramsTitle")}</div>
                    {selectedWf.params.map((p) => {
                      const isMedia = p.kind === "image" || p.kind === "video" || p.kind === "audio";
                      return (
                        <div key={p.key} style={{ marginBottom: "8px" }}>
                          <div class="row" style={{ marginBottom: "2px" }}>
                            <label class="muted">
                              {p.labelZh} <span class="mono">({p.key})</span>
                            </label>
                            {isMedia && (
                              <label class="btn sm" style={{ cursor: "pointer" }}>
                                {t(lang, "uploadMedia")}
                                <input
                                  type="file"
                                  accept={
                                    p.kind === "image"
                                      ? "image/*"
                                      : p.kind === "video"
                                        ? "video/*"
                                        : "audio/*"
                                  }
                                  style={{ display: "none" }}
                                  onChange={(e) => void handleMediaParamUpload(p.key, e)}
                                />
                              </label>
                            )}
                          </div>
                          {p.choices && p.choices.length > 0 ? (
                            <select
                              class="select"
                              value={String(paramDraft[p.key] ?? "")}
                              onChange={(e) =>
                                setParamDraft((d) => ({
                                  ...d,
                                  [p.key]: (e.target as HTMLSelectElement).value,
                                }))
                              }
                            >
                              {p.choices.map((c) => (
                                <option key={c} value={c}>{c}</option>
                              ))}
                            </select>
                          ) : p.kind === "positive_prompt" || p.kind === "negative_prompt" ? (
                            <textarea
                              class="textarea"
                              value={String(paramDraft[p.key] ?? "")}
                              onInput={(e) =>
                                setParamDraft((d) => ({
                                  ...d,
                                  [p.key]: (e.target as HTMLTextAreaElement).value,
                                }))
                              }
                            />
                          ) : (
                            <input
                              class="input"
                              value={String(paramDraft[p.key] ?? "")}
                              onInput={(e) =>
                                setParamDraft((d) => ({
                                  ...d,
                                  [p.key]: (e.target as HTMLInputElement).value,
                                }))
                              }
                            />
                          )}
                        </div>
                      );
                    })}

                    <div class="row" style={{ marginTop: "12px" }}>
                      <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                        <button
                          class="btn sm"
                          onClick={() =>
                            void callServerJson(appRef.current!, "comfyui_ui_workflow_action", {
                              action: "update_params",
                              workflowId: selectedWf.id,
                              params: paramDraft,
                            }).then(() => setStatusBanner("参数默认配置已保存"))
                          }
                        >
                          {t(lang, "saveParams")}
                        </button>
                        <button
                          class="btn sm"
                          onClick={() => {
                            void callServerJson<{ content: string }>(
                              appRef.current!,
                              "comfyui_ui_workflow_action",
                              { action: "read_skill", workflowId: selectedWf.id },
                            ).then((r) => {
                              setSkillContent(r.content || "");
                              setSkillOpen((v) => !v);
                            });
                          }}
                        >
                          {t(lang, "skillTitle")}
                        </button>
                      </div>
                      <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                        <span class="muted">{t(lang, "batchCount")}</span>
                        <select
                          class="select"
                          style={{ width: "62px", padding: "3px 6px" }}
                          value={String(batchCount)}
                          onChange={(e) => setBatchCount(Number((e.target as HTMLSelectElement).value) || 1)}
                        >
                          {[1, 2, 3, 4, 6, 8].map((n) => (
                            <option key={n} value={n}>{n}</option>
                          ))}
                        </select>
                        <button
                          class="btn primary sm"
                          onClick={() => {
                            void callServerJson(appRef.current!, "comfyui_ui_workflow_action", {
                              action: "run",
                              workflowId: selectedWf.id,
                              params: paramDraft,
                              batchCount,
                            }).then(async () => {
                              setTab("queue");
                              await loadSnapshot();
                            });
                          }}
                        >
                          {t(lang, "runNow")}
                        </button>
                      </div>
                    </div>

                    {skillOpen && (
                      <div style={{ marginTop: "10px" }}>
                        <textarea
                          class="textarea"
                          style={{ minHeight: "150px" }}
                          value={skillContent}
                          onInput={(e) => setSkillContent((e.target as HTMLTextAreaElement).value)}
                        />
                        <button
                          class="btn primary sm"
                          style={{ marginTop: "6px" }}
                          onClick={() =>
                            void callServerJson(appRef.current!, "comfyui_ui_workflow_action", {
                              action: "save_skill",
                              workflowId: selectedWf.id,
                              content: skillContent,
                            }).then(() => setStatusBanner("工作流 SKILL.md 已更新"))
                          }
                        >
                          {t(lang, "saveSkill")}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {/* TAB 3: ASSETS */}
        {tab === "assets" && (
          <>
            <div class="row">
              <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                {(["all", "image", "video", "audio"] as const).map((k) => (
                  <button
                    key={k}
                    class={`btn sm ${assetFilter === k ? "primary" : ""}`}
                    onClick={() => setAssetFilter(k)}
                  >
                    {k === "all" ? t(lang, "all") : k.toUpperCase()}
                  </button>
                ))}
              </div>
              <div style={{ display: "flex", gap: "6px", flex: 1, maxWidth: "340px" }}>
                <input
                  class="input"
                  placeholder="搜索文件名、模型或工作流..."
                  value={assetSearch}
                  onInput={(e) => setAssetSearch((e.target as HTMLInputElement).value)}
                />
                <button class="btn sm" onClick={() => void runJobAction("open_dir")}>
                  {t(lang, "openFolder")}
                </button>
              </div>
            </div>

            {filteredAssets.length === 0 ? (
              <div class="card muted">{t(lang, "noAssets")}</div>
            ) : (
              <div class="assets-grid">
                {filteredAssets.map((a) => (
                  <div class="card" key={a.id} style={{ padding: "8px" }}>
                    <div class="thumb-box" onClick={() => void handleOpenLightbox(a)}>
                      {a.kind === "image" && thumbUrls[a.id] ? (
                        <img src={thumbUrls[a.id]} alt={a.filename} />
                      ) : (
                        <span class="mono muted">{a.kind?.toUpperCase() || "FILE"}</span>
                      )}
                    </div>
                    <div
                      style={{
                        marginTop: "6px",
                        fontWeight: 600,
                        fontSize: "12px",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {a.filename}
                    </div>
                    <div class="muted" style={{ fontSize: "11px" }}>
                      {a.workflowName}
                    </div>
                    <div class="row" style={{ marginTop: "6px" }}>
                      {a.workflowId && (
                        <button
                          class="btn sm"
                          onClick={() => {
                            setSelectedWfId(a.workflowId!);
                            if (a.paramsSummary) {
                              setParamDraft({ ...a.paramsSummary });
                            }
                            setTab("workflows");
                          }}
                        >
                          {t(lang, "reuseParams")}
                        </button>
                      )}
                      {confirmDeleteId === a.id ? (
                        <button
                          class="btn danger sm"
                          onClick={() => {
                            setConfirmDeleteId(null);
                            void runJobAction("delete_asset", { assetId: a.id, confirm: true });
                          }}
                        >
                          {t(lang, "confirmDelete")}
                        </button>
                      ) : (
                        <button class="btn sm" onClick={() => setConfirmDeleteId(a.id)}>
                          {t(lang, "delete")}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {/* TAB 4: SETTINGS */}
        {tab === "settings" && (
          <div class="grid-2">
            <div class="card">
              <div style={{ fontWeight: 700, marginBottom: "8px" }}>{t(lang, "tabSettings")}</div>
              <div style={{ marginBottom: "8px" }}>
                <label class="muted">{t(lang, "settingsApiUrl")}</label>
                <input
                  class="input"
                  value={activeSettings.comfyUrl || ""}
                  onInput={(e) =>
                    setSettingsDraft((s) => ({ ...s, comfyUrl: (e.target as HTMLInputElement).value }))
                  }
                />
              </div>
              <div style={{ marginBottom: "8px" }}>
                <label class="muted">{t(lang, "settingsTimeout")}</label>
                <input
                  class="input"
                  type="number"
                  value={activeSettings.defaultTimeoutSec ?? 300}
                  onInput={(e) =>
                    setSettingsDraft((s) => ({
                      ...s,
                      defaultTimeoutSec: Number((e.target as HTMLInputElement).value) || 300,
                    }))
                  }
                />
              </div>
              <div style={{ marginBottom: "8px" }}>
                <label class="muted">{t(lang, "settingsNotify")}</label>
                <select
                  class="select"
                  value={activeSettings.notifyMode || "none"}
                  onChange={(e) =>
                    setSettingsDraft((s) => ({
                      ...s,
                      notifyMode: (e.target as HTMLSelectElement).value as PluginSettings["notifyMode"],
                    }))
                  }
                >
                  <option value="none">none — 仅后台记录与原生任务返回唤醒 (默认)</option>
                  <option value="sidecar_send_message">sidecar_send_message — Sidecar 通过 agentapi 续接原对话</option>
                  <option value="sidecar_new_conversation">sidecar_new_conversation — Sidecar 启动新会话汇报完成</option>
                </select>
              </div>
              <label style={{ display: "flex", gap: "8px", alignItems: "center", marginBottom: "10px" }}>
                <input
                  type="checkbox"
                  checked={Boolean(activeSettings.debugLogging)}
                  onChange={(e) =>
                    setSettingsDraft((s) => ({
                      ...s,
                      debugLogging: (e.target as HTMLInputElement).checked,
                    }))
                  }
                />
                <span>{t(lang, "settingsDebug")}</span>
              </label>
              <div style={{ display: "flex", gap: "8px" }}>
                <button
                  class="btn primary sm"
                  onClick={() =>
                    void callServerJson(appRef.current!, "comfyui_ui_settings_action", {
                      action: "save",
                      settings: settingsDraft,
                    }).then(() => {
                      setSettingsDraft({});
                      setStatusBanner("设置已保存");
                      return loadSnapshot();
                    })
                  }
                >
                  {t(lang, "settingsSave")}
                </button>
                <button
                  class="btn sm"
                  onClick={() =>
                    void callServerJson(appRef.current!, "comfyui_ui_settings_action", {
                      action: "reconnect_ws",
                    }).then(loadSnapshot)
                  }
                >
                  {t(lang, "reconnectWs")}
                </button>
              </div>
            </div>

            <div class="card">
              <div class="row" style={{ marginBottom: "8px" }}>
                <strong>{t(lang, "wsStatus")}</strong>
                <span class="mono muted">v0.1.0</span>
              </div>
              <div class="muted mono" style={{ fontSize: "11px" }}>
                <div>URL: {state?.ws.url}</div>
                <div>ClientId: {state?.ws.clientId}</div>
                <div>Last Event: {state?.ws.lastEventAt || "—"}</div>
                <div>Reconnect Attempt: {state?.ws.reconnectAttempt ?? 0}</div>
                <div>Output Archive: {state?.settings.outputArchiveDir}</div>
              </div>
              <div class="row" style={{ margin: "12px 0 6px" }}>
                <strong>{t(lang, "logsTitle")}</strong>
                <button class="btn sm" onClick={() => void runJobAction("clear_logs")}>
                  {t(lang, "clearLogs")}
                </button>
              </div>
              <pre
                class="mono muted"
                style={{
                  maxHeight: "180px",
                  overflow: "auto",
                  background: "var(--agy-surface-alt)",
                  padding: "8px",
                  borderRadius: "6px",
                  fontSize: "11px",
                }}
              >
                {(state?.logs || [])
                  .slice(-30)
                  .map((l) => `${l.ts.slice(11, 19)} [${l.level}] ${l.scope}: ${l.message}`)
                  .join("\n") || "—"}
              </pre>
            </div>
          </div>
        )}
      </main>

      {/* Import Workflow Modal */}
      {importModalOpen && (
        <div class="modal-backdrop" onClick={() => setImportModalOpen(false)}>
          <div class="modal-card" onClick={(e) => e.stopPropagation()}>
            <div class="row" style={{ marginBottom: "8px" }}>
              <strong>导入 ComfyUI 工作流 JSON</strong>
              <button class="btn sm" onClick={() => setImportModalOpen(false)}>✕</button>
            </div>
            <input
              class="input"
              placeholder="工作流名称 (例如 FLUX 产品摄影)"
              value={importName}
              onInput={(e) => setImportName((e.target as HTMLInputElement).value)}
              style={{ marginBottom: "8px" }}
            />
            <textarea
              class="textarea"
              style={{ minHeight: "180px" }}
              placeholder="粘贴 ComfyUI UI 导出 JSON 或 API Prompt JSON..."
              value={importJsonText}
              onInput={(e) => setImportJsonText((e.target as HTMLTextAreaElement).value)}
            />
            <div class="row" style={{ marginTop: "10px", justifyContent: "flex-end" }}>
              <button class="btn primary sm" onClick={() => void handleImportJson()}>
                导入并提取参数
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Asset Lightbox Modal */}
      {lightboxAsset && (
        <div class="modal-backdrop" onClick={() => setLightboxAsset(null)}>
          <div class="modal-card" onClick={(e) => e.stopPropagation()}>
            <div class="row" style={{ marginBottom: "8px" }}>
              <strong>{lightboxAsset.filename}</strong>
              <button class="btn sm" onClick={() => setLightboxAsset(null)}>✕</button>
            </div>
            {lightboxAsset.kind === "image" && lightboxDataUrl && (
              <img
                src={lightboxDataUrl}
                alt={lightboxAsset.filename}
                style={{ width: "100%", maxHeight: "420px", objectFit: "contain", borderRadius: "8px" }}
              />
            )}
            {lightboxAsset.kind === "video" && lightboxDataUrl && (
              <video src={lightboxDataUrl} controls style={{ width: "100%", borderRadius: "8px" }} />
            )}
            {lightboxAsset.kind === "audio" && lightboxDataUrl && (
              <audio src={lightboxDataUrl} controls style={{ width: "100%" }} />
            )}
            <div class="muted mono" style={{ marginTop: "8px", fontSize: "11px" }}>
              <div>工作流: {lightboxAsset.workflowName}</div>
              <div>时间: {lightboxAsset.createdAt}</div>
              {lightboxAsset.modelSummary && <div>模型: {lightboxAsset.modelSummary}</div>}
              {lightboxAsset.localPath && <div>本地路径: {lightboxAsset.localPath}</div>}
            </div>
            <div class="row" style={{ marginTop: "10px", justifyContent: "flex-end" }}>
              {lightboxAsset.localPath && (
                <button
                  class="btn sm"
                  onClick={() => void handleOpenFileInAntigravity(lightboxAsset.localPath)}
                >
                  {t(lang, "openInSidePane")}
                </button>
              )}
              {lightboxDataUrl && (
                <button
                  class="btn sm"
                  onClick={() => {
                    const b64 = lightboxDataUrl.split(",")[1];
                    if (appRef.current && b64) {
                      void appRef.current.downloadFile({
                        contents: [
                          {
                            type: "resource",
                            resource: {
                              uri: `file:///${lightboxAsset.filename}`,
                              mimeType: lightboxAsset.mimeType,
                              blob: b64,
                            },
                          },
                        ],
                      });
                    }
                  }}
                >
                  {t(lang, "download")}
                </button>
              )}
              <button
                class="btn primary sm"
                onClick={() => void runJobAction("open_dir", { assetId: lightboxAsset.id })}
              >
                {t(lang, "openFolder")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

render(<StudioApp />, document.body);
