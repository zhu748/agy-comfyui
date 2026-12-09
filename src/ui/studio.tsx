import { version } from "../../package.json";
import { render } from "preact";
import { z } from "zod";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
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
import { callServerJson, connectStudioApp, createStudioApp, revealViewCode, resumeViewCode } from "./rpc.js";
import { LiveFrame, readBlob } from "./media.js";
import { JobDetails,RetryJob,type RetryLedger } from "./job-tools.js";
import "./styles.css";

interface UiWorkflowSummary {
  guarded?: boolean;
  lazyDetails?:boolean;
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
  outputNodes?: { id: string; title: string }[];
  updatedAt: string;
}

type BatchView = {
  id: string; name: string; paused: boolean; canceled: boolean; waitingForDevice: boolean;
  entries: { jobId: string; status: string; problem?: string; params?: Record<string, unknown> }[];
};

interface StudioStatePayload {
  revision?: string;
  linkedLegacy?: boolean;
  assetTotal?:number; assetOffset?:number; jobTotal?:number; jobOffset?:number;
  viewRecoveryAvailable?:boolean;
  truncated?:Record<string,number>;
  ws: WsStatusSnapshot;
  systemStats?: ComfySystemStats | null;
  externalExecution?: ExternalExecutionSnapshot | null;
  settings: PluginSettings;
  jobs: (ComfyJob & {hasPreview?:boolean;previewRevision?:string|number;guarded?:boolean})[];
  workflows: UiWorkflowSummary[];
  batches?: BatchView[];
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
  const encoded=norm.split('/').map((part,i)=>i===0 && /^[A-Za-z]:$/.test(part)?part:encodeURIComponent(part)).join('/');
  return norm.startsWith("/") ? `file://${encoded}` : `file:///${encoded}`;
}

function StudioApp({bridge,onResume}:{bridge:ReturnType<typeof createStudioApp>;onResume:()=>void}) {
  const [showCode,setShowCode]=useState(false),[restoreEntry,setRestoreEntry]=useState(false),restoreInput=useRef<HTMLInputElement>(null);

  const [tab, setTab] = useState<TabKey>("queue");
  const languageTouched = useRef(false);
  const [lang, setLang] = useState<UiLanguage>("zh-CN");
  const [state, setState] = useState<StudioStatePayload | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [detailJob,setDetailJob]=useState<string|null>(null),[copyFallback,setCopyFallback]=useState(''),[assetAttach,setAssetAttach]=useState(false);
  const lightboxIdentity=useRef(''),rerunLedger=useRef<RetryLedger>(new Map());
  const [attachJob,setAttachJob]=useState<string|null>(null), sending=useRef(false);
  const [supportsCurrentChatMessage, setSupportsCurrentChatMessage] = useState<boolean>(true);

  // Queue filter
  const pendingRechecks = useRef(new Set<string>());
  const [jobOffset,setJobOffset]=useState(0),[assetOffset,setAssetOffset]=useState(0);
  const [jobFilter, setJobFilter] = useState<"all" | ComfyJob["status"]>("all");

  // Workflow selection & editing
  const [wfSearch, setWfSearch] = useState("");
  const [wfCategory, setWfCategory] = useState("all");
  const scopeEpoch=useRef(0);
  const skillRead=useRef(0);
  const [flowDetail,setFlowDetail]=useState<UiWorkflowSummary|null>(null);
  const [selectedWfId, setSelectedWfId] = useState<string | null>(null);
  const [draftIdentity,setDraftIdentity]=useState('');
  const [paramDraft, setParamDraft] = useState<Record<string, unknown>>({});
  const [batchCount, setBatchCount] = useState<number>(1);
  const [seedStrategy, setSeedStrategy] = useState<"" | "fixed" | "increment" | "random">("");
  const [seedKey, setSeedKey] = useState("");
  const [startPaused, setStartPaused] = useState(false);
  const [outputNodes,setOutputNodes] = useState<string[]>([]);
  const [availableOutputs,setAvailableOutputs] = useState<{id:string;title:string}[]>([]);
  const [externalId,setExternalId] = useState("");
  const [externalCancel,setExternalCancel] = useState("");
  const [batchConfirm,setBatchConfirm] = useState("");
  const batchKeys = useRef(new Map<string,string>());
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importCategory,setImportCategory]=useState(''),[importTags,setImportTags]=useState(''),[importNotes,setImportNotes]=useState('');
  const applyAssetParams=useRef<{id:string;values:Record<string,unknown>}|null>(null);
  const [assetParamEpoch,setAssetParamEpoch]=useState(0);
  const [importName, setImportName] = useState("");
  const [importJsonText, setImportJsonText] = useState("");
  const [skillPath,setSkillPath]=useState("SKILL.md");
  const [working,setWorking]=useState(false), runLock=useRef(false);
  const [uploadBlocks,setUploadBlocks]=useState<Record<string,string>>({});
  const uploading=useRef(new Map<string,symbol>());
  const uploadEpoch=useRef(0), editEpoch=useRef(0), attempt=useRef(new Map<string,string>());
  const [uncertain,setUncertain]=useState(''),[checkedAbsent,setCheckedAbsent]=useState('');
  const retryKey=useRef(new Map<string,string>());
  const [skillContent, setSkillContent] = useState("");
  const [skillLoaded,setSkillLoaded]=useState(false);
  const [skillOpen, setSkillOpen] = useState(false);

  // Assets gallery & lightbox
  const [assetFilter, setAssetFilter] = useState<"all" | "image" | "video" | "audio">("all");
  const [assetSearch, setAssetSearch] = useState("");
  const [thumbUrls, setThumbUrls] = useState<Record<string, string>>({});
  const [lightboxAsset, setLightboxAsset] = useState<AssetRecord | null>(null);
  const [lightboxDataUrl, setLightboxDataUrl] = useState<string | null>(null);
  type DeviceAction = 'clear_pending_queue' | 'interrupt_current';
  const [deviceAction, setDeviceAction] = useState<DeviceAction | null>(null);
  const deviceDialog = useRef<HTMLDialogElement>(null);
  const deviceBusy = useRef(false);
  useEffect(() => {
    const dialog = deviceDialog.current;
    if (!dialog) return;
    if (deviceAction && !dialog.open) dialog.showModal();
    else if (!deviceAction && dialog.open) dialog.close();
  }, [deviceAction]);
  const [forgetId,setForgetId]=useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Settings draft
  const legacyKey = useRef<HTMLInputElement>(null);
  const [migrationBusy, setMigrationBusy] = useState(false);
  const [notifyApproval,setNotifyApproval]=useState(false);
  const [settingsDraft, setSettingsDraft] = useState<Partial<PluginSettings>>({});

  const appRef = useRef<ReturnType<typeof createStudioApp> | null>(null);

  const resetWatch=useRef<(restart:boolean)=>void>(()=>{});
  const snapshotFlight = useRef<Promise<void> | null>(null);
  const telemetry = useRef<StudioStatePayload | null>(null);
  const jobWindow = useRef(40), assetWindow = useRef(60);
  const issued = useRef(0), accepted = useRef(0);
  type ListQuery={jobOffset?:number;assetOffset?:number;assetSearch?:string;jobStatus?:string;assetKind?:string};
  const listQuery=useRef<ListQuery>({}),listQueryKey=useRef('');
  const requestState = async (app:ReturnType<typeof createStudioApp>, wait = false, signal?:AbortSignal) => {
    const n=++issued.current, queryKey=listQueryKey.current,revision=telemetry.current?.revision;
    const next=await callServerJson<StudioStatePayload>(app, "comfyui_ui_state", {
      jobLimit:jobWindow.current, assetLimit:assetWindow.current, includePreviews:true,...listQuery.current,
      ...(wait && revision ? {afterRevision:revision,watchMs:18000} : {}),
    },signal);
    if(signal?.aborted || appRef.current!==app || n<accepted.current || queryKey!==listQueryKey.current)return;
    if(telemetry.current?.linkedLegacy && !next.linkedLegacy){
      scopeEpoch.current++;lightboxIdentity.current='';rerunLedger.current.clear(); setDetailJob(null);setAssetAttach(false);setCopyFallback('');applyAssetParams.current=null;retryKey.current.clear();setLightboxAsset(null);setLightboxDataUrl(null);setThumbUrls({});setFlowDetail(null);
      setSkillContent('');setSkillOpen(false);setSelectedWfId(null);setParamDraft({});setUncertain('');attempt.current.clear();
    }
    accepted.current=n;telemetry.current=next;setState(next);
    if(!languageTouched.current && next.settings?.language)setLang(next.settings.language);
  };
  const loadSnapshot = (): Promise<void> => {
    const app = appRef.current;
    if (!app) return Promise.resolve();
    if (snapshotFlight.current) return snapshotFlight.current;
    // A mutation (especially link/unlink) can invalidate which event stream was
    // being awaited. Never leave an old 18s wait in front of a fresh queue.
    resetWatch.current(false);
    const request = requestState(app).then(()=>{if(appRef.current===app)resetWatch.current(true);}).catch(err => {
      if (appRef.current === app) setStatusBanner(err?.message || String(err));
    }).finally(() => { if (snapshotFlight.current === request) snapshotFlight.current = null; });
    snapshotFlight.current = request;
    return request;
  };

  useEffect(() => {
    const app = bridge;
    appRef.current = app;
    let closed = false, ready = false, timer: number | undefined, epoch = 0;
    let watch:AbortController|undefined;
    let failures=0;
    const refresh = async () => {
      window.clearTimeout(timer);
      const tick = ++epoch;
      if (closed || !ready || document.hidden) {watch?.abort();return;}
      const revision=telemetry.current?.revision, started=Date.now();
      watch?.abort();const ac=watch=new AbortController();
      try { await requestState(app, !!revision, ac.signal); failures=0; }
      catch(e) {
        if(ac.signal.aborted || closed)return;
        failures++; if(failures===1)setStatusBanner("任务状态连接中断，正在恢复；不会重新提交生成。");
      }
      if (closed || document.hidden || tick !== epoch) return;
      const delay=failures ? Math.min(10000,500*2**Math.min(failures,4)) :
        !telemetry.current?.revision ? 1500 : revision===telemetry.current?.revision && Date.now()-started<120 ? 160 : 30;
      timer=window.setTimeout(refresh,delay);
    };
    resetWatch.current=(restart:boolean)=>{
      epoch++;window.clearTimeout(timer);watch?.abort();
      if(restart && !closed && ready && !document.hidden)timer=window.setTimeout(refresh,0);
    };
    const navigate=(raw:unknown)=>{
      if (!raw||typeof raw!=='object') return;
      const d=raw as Record<string,unknown>;
      if (typeof d.initialTab==='string' && ['queue','workflows','assets','settings'].includes(d.initialTab))setTab(d.initialTab as TabKey);
      if(typeof d.focusWorkflowId==='string'&&d.focusWorkflowId.length<=256)setSelectedWfId(d.focusWorkflowId);
      if(typeof d.focusJobId==='string'&&d.focusJobId.length>0&&d.focusJobId.length<=256){setDetailJob(d.focusJobId);setTab('queue');}
    };
    app.ontoolinput=({arguments:a})=>{if(a)navigate({...a,focusWorkflowId:a.workflowId,focusJobId:a.jobId});};
    app.ontoolresult=params=>{
      if(params.isError)return;
      if(params.structuredContent)navigate(params.structuredContent);
      else{try{navigate(JSON.parse(params.content?.find(c=>c.type==='text')?.text||'{}'));}catch{/* not a launch payload */}}
      void refresh();
    };
    const close = () => {
      closed = true; ready = false; epoch++; watch?.abort(); window.clearTimeout(timer);
      appRef.current = null;resetWatch.current=()=>{};
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('pagehide', close);
    };
    app.onteardown = async () => { close(); return {}; };
    document.addEventListener('visibilitychange',refresh);
    window.addEventListener('pagehide',close);
    void connectStudioApp(app).then(() => {
      if (closed) return;
      ready = true;
      const caps = app.getHostCapabilities();
      setSupportsCurrentChatMessage(Boolean(caps?.message?.text));
      void refresh();
    }).catch(err => { if (!closed) setStatusBanner(err?.message || String(err)); });
    return () => { close(); };
  }, []);

  useEffect(()=>{
    const query:ListQuery={
      ...(tab==='queue'&&jobOffset?{jobOffset}:{}),...(tab==='queue'&&jobFilter!=='all'?{jobStatus:jobFilter}:{}),
      ...(tab==='assets'&&assetOffset?{assetOffset}:{}),...(tab==='assets'&&assetFilter!=='all'?{assetKind:assetFilter}:{}),
      ...(tab==='assets'&&assetSearch.trim()?{assetSearch:assetSearch.trim().slice(0,256)}:{})};
    const key=JSON.stringify(query);if(key===listQueryKey.current || (!listQueryKey.current && key==='{}'))return;
    const timer=window.setTimeout(()=>{
      const app=appRef.current;if(!app)return;
      listQuery.current=query;listQueryKey.current=key;resetWatch.current(false);
      void requestState(app).catch(e=>{if(appRef.current===app)setStatusBanner(String(e));})
        .finally(()=>{if(appRef.current===app && listQueryKey.current===key)resetWatch.current(true);});
    },assetSearch.trim()?180:0);
    return ()=>clearTimeout(timer);
  },[tab,jobOffset,jobFilter,assetFilter,assetSearch,assetOffset]);

  const listedWf = useMemo(
    () => state?.workflows.find((w) => w.id === selectedWfId) || state?.workflows[0] || null,
    [state?.workflows, selectedWfId],
  );

  const selectedWf = (listedWf?.guarded||listedWf?.lazyDetails) && flowDetail?.id===listedWf.id ? flowDetail : listedWf;
  useEffect(()=>{
    if(!appRef.current || !(listedWf?.guarded||listedWf?.lazyDetails) || tab!=='workflows')return;
    const ac=new AbortController();
    void callServerJson<UiWorkflowSummary>(appRef.current,'comfyui_get_workflow',{workflowId:listedWf.id,...(!listedWf.guarded?{includeOutputNodes:true}:{})},ac.signal)
      .then(w=>{if(!ac.signal.aborted && w.id===listedWf.id)setFlowDetail({...listedWf,...w});})
      .catch(e=>{if(!ac.signal.aborted)setStatusBanner(String(e));});
    return()=>ac.abort();
  },[listedWf?.id,listedWf?.guarded,listedWf?.lazyDetails,tab]);

  useEffect(() => {
    setOutputNodes([]); setAvailableOutputs([]); setStartPaused(false); setSeedStrategy(""); setSeedKey("");
  }, [listedWf?.id]);

  // The catalog can render a summary before the detail tool returns. A tab
  // transition must not expose inputs from the previous flow or accept a run
  // with an empty/default override set while archived values are hydrating.
  const detailsPending=!!listedWf && !!(listedWf.guarded||listedWf.lazyDetails) && flowDetail?.id!==listedWf.id;
  const formIdentity=selectedWf && !detailsPending ? JSON.stringify([selectedWf.id,assetParamEpoch]) : '';
  const formReady=!!formIdentity && draftIdentity===formIdentity;
  useLayoutEffect(() => {
    if (!selectedWf || !formIdentity) {setDraftIdentity('');return;}
    skillRead.current++;setSkillLoaded(false);uploadEpoch.current++;editEpoch.current++;setUploadBlocks({});setSkillOpen(false);setSkillPath("SKILL.md");setSkillContent('');
    setUncertain(attempt.current.get(selectedWf.id)||'');
    const draft: Record<string, unknown> = {};
    for (const p of selectedWf.params) {
      draft[p.key] = p.currentValue ?? p.defaultValue ?? "";
    }
    const restore=applyAssetParams.current;
    if(restore?.id===selectedWf.id){
      for(const p of selectedWf.params)if(Object.hasOwn(restore.values,p.key))draft[p.key]=restore.values[p.key];
      if(!(selectedWf.guarded||selectedWf.lazyDetails)||flowDetail?.id===selectedWf.id)applyAssetParams.current=null;
    }
    setParamDraft(draft);setDraftIdentity(formIdentity);
  }, [formIdentity]);

  const thumbSeen=useRef(new Map<string,number>()), thumbBusy=useRef(new Set<string>());
  // Bounded lazy image fetches; a missing or oversized thumbnail is not polled at each progress update.
  useEffect(() => {
    if (tab !== "assets" || !state?.assets || !appRef.current) return;
    for (const asset of state.assets.slice(0, 12)) {
      if (asset.kind !== "image" || thumbUrls[asset.id] || thumbBusy.current.has(asset.id) || Date.now()-(thumbSeen.current.get(asset.id)||0)<60000) continue;
      if(thumbBusy.current.size>=2)break;thumbBusy.current.add(asset.id);thumbSeen.current.set(asset.id,Date.now());
      if(thumbSeen.current.size>100)thumbSeen.current.delete(thumbSeen.current.keys().next().value!);
      const scope=scopeEpoch.current;
      void callServerJson<{ dataUrl?: string }>(appRef.current, "comfyui_ui_job_media", {
        assetId: asset.id,
        mode: "asset",
      })
        .then((res) => {
          if (res.dataUrl && scope===scopeEpoch.current) {
            setThumbUrls((prev) => Object.fromEntries([...Object.entries(prev).slice(-11),[asset.id,res.dataUrl!]]));
          }
        })
        .catch(() => {}).finally(()=>thumbBusy.current.delete(asset.id));
    }
  }, [tab, state?.assets,thumbUrls]);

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
    if (assetSearch.trim() && !(state?.assetTotal!==undefined && listQuery.current.assetSearch===assetSearch.trim())) {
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

  const recheckResult = async (jobId: string) => {
    const app = appRef.current;
    if (!app || pendingRechecks.current.has(jobId)) return;
    pendingRechecks.current.add(jobId);
    try {
      const result = await callServerJson<{job: ComfyJob}>(app, "comfyui_get_job", {jobId, reconcile: true});
      if (result.job?.id !== jobId) throw Error("Unexpected job ID");
      await loadSnapshot();
      setStatusBanner(t(lang, result.job.status === "unresolved" ? "stillUnresolved" : "reconciled"));
    } catch(e) { setStatusBanner(e instanceof Error ? e.message : String(e)); }
    finally { pendingRechecks.current.delete(jobId); }
  };

  const handleSendJobToAgent = async (job: Pick<ComfyJob,'id'|'outputs'>, forceNewThread = false, image=false, selectedOutput?:string) => {
    if (!appRef.current) return;
    if(!/^[a-zA-Z0-9._:-]{1,128}$/.test(job.id))return;
    if(sending.current)return;sending.current=true;setAttachJob(null);
    const app=appRef.current;
    const scope=scopeEpoch.current;
    const permitted=()=>appRef.current===app && scopeEpoch.current===scope && (!selectedOutput || lightboxIdentity.current===selectedOutput);
    const useNew = forceNewThread || !supportsCurrentChatMessage;
    try {
      let text='ComfyUI 任务 '+job.id+' 已完成。请在原 Studio 中查看结果，不要重复生成。';
      try {
        const r=await callServerJson<{receipt?:string}>(app,'comfyui_create_receipt',{jobId:job.id});
        if(/^[a-f0-9]{48}$/.test(r.receipt||''))text='ComfyUI 任务 '+job.id+' 已完成。可用 comfyui_read_completion 查看这个任务的只读回执：'+r.receipt+'。不要重复生成。';
      }catch{/* Older host: send the informational ID only, not filesystem paths or a write capability. */}
      if(!permitted())return;
      const content:any[]=[{type:'text',text}];
      if(image){
        if(useNew || !app.getHostCapabilities()?.message?.image)throw Error('当前对话不支持附图。');
        const out=job.outputs.find(o=>o.kind==='image' && (!selectedOutput || o.id===selectedOutput)) as (ComfyJob["outputs"][number]&{outputId?:string})|undefined;
        if(!out)throw Error('此任务没有可发送的图片。');
        const blob=await readBlob(app,job.id,out.outputId||out.id,undefined,650*1024);
        if(!blob.type.startsWith('image/'))throw Error('输出不是可附加图片。');
        const data=toBase64(new Uint8Array(await blob.arrayBuffer()));
        if(!permitted())return;
        content.push({type:'image',mimeType:blob.type,data});
      }
      const params: any = {
        role: "user",content,
        ...(useNew ? { _meta: { "com.google.antigravity/message": { target: "new" } } } : {}),
      };
      const res = await app.sendMessage(params);
      if (res?.isError) {
        setStatusBanner("宿主拒绝了消息发送（请先复制文件路径或在对话中引用任务 ID）。");
      }
    } catch (err: any) {
      setStatusBanner(`无法发送消息：${err?.message || err}`);
    }finally{sending.current=false;}
  };

  const handleOpenFileInAntigravity = async (localPath?: string,assetId?: string) => {
    if (!appRef.current || !localPath) return;
    try {
      await (appRef.current as any).request({
        method: "com.google.antigravity/toggle-aux-pane",
        params: {
          tabType: "fileView",
          uri: toFileUri(localPath),
        },
      },z.object({}).passthrough());
    } catch {
      // Fallback: open containing folder natively
      await runJobAction("open_dir",assetId?{assetId}:{});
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
          jsonText: importJsonText, category:importCategory.trim()||undefined,
          tags:[...new Set(importTags.split(/[,，]/).map(x=>x.trim()).filter(Boolean))].slice(0,24),
          description:importNotes.trim()||undefined, overwrite:false,
        },
      );
      setImportModalOpen(false);
      setImportJsonText("");
      setImportName("");setImportCategory('');setImportTags('');setImportNotes('');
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

  const mediaRead=useRef<AbortController|null>(null), currentBlob=useRef<Blob|null>(null);
  useEffect(()=>()=>{mediaRead.current?.abort();currentBlob.current=null;},[lightboxAsset?.id]);
  useEffect(()=>()=>{if(lightboxDataUrl?.startsWith('blob:'))URL.revokeObjectURL(lightboxDataUrl);},[lightboxDataUrl]);
  const handleFileImport = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file || !appRef.current) return;
    try {
      if(!file.size || file.size>12*1024*1024)throw Error("文件为空或超过 12 MiB。");
      if (file.name.toLowerCase().endsWith(".zip")) {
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
    if (!file || !appRef.current || !selectedWf) return;
    const op=uploadEpoch.current, token=Symbol();uploading.current.set(paramKey,token);
    const fresh=()=>op===uploadEpoch.current && uploading.current.get(paramKey)===token;
    setUploadBlocks(prev=>({...prev,[paramKey]:'正在上传…'}));editEpoch.current++;
    try {
      if(!file.size||file.size>2*1024*1024)throw Error("文件为空或超过 2 MiB。");
      const bytes = new Uint8Array(await file.arrayBuffer());
      const res = await callServerJson<{ comfyRef: string }>(
        appRef.current,
        "comfyui_ui_workflow_action",
        {
          action: "upload_media",
          filename: file.name,
          workflowId:selectedWf.id,
          mediaBase64: toBase64(bytes),
        },
      );
      if(!fresh())return;
      if(!res.comfyRef)throw Error("服务未返回有效的 ComfyUI 输入文件名。");
      setParamDraft((d) => ({ ...d, [paramKey]: res.comfyRef }));
      setUploadBlocks(prev=>{const n={...prev};delete n[paramKey];return n;});
      setStatusBanner(`已上传 ${file.name} 至 ComfyUI input (${res.comfyRef})`);
    } catch (err: any) {
      if(fresh()){setUploadBlocks(prev=>({...prev,[paramKey]:'上传失败；请重新选择或恢复原输入。'}));setStatusBanner(err?.message || String(err));}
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
              uri: `ui://agy-comfyui/exports/${encodeURIComponent(res.filename)}`,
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

  const handleOpenLightbox = async (asset: AssetRecord) => {lightboxIdentity.current=asset.id;setLightboxAsset(asset);setCopyFallback('');setAssetAttach(false);setForgetId('');};
  const closeLightbox=()=>{lightboxIdentity.current='';setLightboxAsset(null);setAssetAttach(false);setCopyFallback('');};
  const copyAssetPath=async(asset:AssetRecord)=>{
    if(!appRef.current)return;
    try{
      const r=await callServerJson<{path?:string}>(appRef.current,'comfyui_output_path',{jobId:asset.jobId,outputId:(asset as AssetRecord&{outputId?:string}).outputId??asset.id,openDirectory:false});
      if(lightboxIdentity.current!==asset.id || !appRef.current)return;
      if(!r.path)throw Error('服务未返回已授权的本地路径。');
      try{await navigator.clipboard.writeText(r.path);if(lightboxIdentity.current===asset.id)setStatusBanner('已复制本地路径。');}
      catch{if(lightboxIdentity.current===asset.id)setCopyFallback(r.path);}
    }catch(e){if(lightboxIdentity.current===asset.id)setStatusBanner(String(e));}
  };
  useEffect(()=>{
    const app=appRef.current, asset=lightboxAsset;
    setLightboxDataUrl(null);currentBlob.current=null;
    if(!app||!asset)return;
    const ac=mediaRead.current=new AbortController();
    // UI archive IDs are global. The chunk reader also checks the exact
    // parent job and its own output ID; no filenames or filesystem paths.
    const outputId=(asset as AssetRecord & {outputId?:string}).outputId || asset.id;
    void readBlob(app,asset.jobId,outputId,ac.signal).then(blob=>{
      if(ac.signal.aborted)return;currentBlob.current=blob;setLightboxDataUrl(URL.createObjectURL(blob));
    }).catch(e=>{if(!ac.signal.aborted)setStatusBanner(e instanceof Error?e.message:String(e));});
    return()=>ac.abort();
  },[lightboxAsset?.id]);

  const doRun = async () => {
    const app=appRef.current,w=selectedWf;
    if(!app||!w||!formReady||runLock.current||Object.keys(uploadBlocks).length||attempt.current.has(w.id))return;
    const before=editEpoch.current,key=retryKey.current.get(w.id)||crypto.randomUUID();setCheckedAbsent('');
    let invoked=false;
    try {
      runLock.current=true;setWorking(true);
      const params:Record<string,unknown>={};
      for(const p of w.params){
        let val=paramDraft[p.key]??p.currentValue??p.defaultValue;
        if(p.kind==='seed' && !w.guarded){
          if(typeof val==='string' && !/^(?:[0-9]{1,20}|-1|random)$/.test(val))throw Error(p.labelZh+' 需要精确的十进制种子');
        }else if(p.valueType==='number'||p.valueType==='integer'){
          if(typeof val!=='number' && (typeof val!=='string'||!val.trim())) throw Error(p.labelZh+' 需要有效数字');
          val=Number(val);const n=val as number;
          if(!Number.isFinite(n)||p.valueType==='integer'&&!Number.isSafeInteger(n)||p.min!==undefined&&n<p.min||p.max!==undefined&&n>p.max)throw Error(p.labelZh+' 数值无效');
        }
        if(!Object.is(val,p.currentValue??p.defaultValue))params[p.key]=val;
      }
      const targets = !w.guarded && outputNodes.length ? {outputNodes} : {};
      const managed = !w.guarded && (batchCount > 1 || startPaused);
      const checked=await callServerJson<{validation:{valid:boolean;issues?:{message:string}[]}}>(app,'comfyui_ui_workflow_action',{action:'validate',workflowId:w.id,params,...targets});
      if(!checked.validation.valid)throw Error('工作流校验失败：'+(checked.validation.issues||[]).map(x=>x.message).join('；'));
      if(before!==editEpoch.current)throw Error('验证期间输入已修改；未提交，请确认当前参数。');
      invoked=true;retryKey.current.delete(w.id);attempt.current.set(w.id,key);
      const r=await callServerJson<{job?:{id:string;submissionStatus?:string;error?:{message:string}};batch?:BatchView;pendingConfirmation?:boolean}>(
        app,'comfyui_ui_workflow_action',{action:'run',workflowId:w.id,params,batchCount,idempotencyKey:key,...targets,
          ...(managed ? {managedBatch:true,startPaused,...(seedStrategy?{seedStrategy}:{}),...(seedKey?{seedKey}:{})} : {})});
      if(!r.job?.id && !r.batch?.id)throw Error('没有收到可确认的任务或批次 ID');
      attempt.current.delete(w.id);setUncertain('');setTab('queue');
      setStatusBanner(r.batch ? '已创建本地批次。' : r.job?.submissionStatus==='rejected' ? 'ComfyUI 拒绝提交：'+(r.job.error?.message||r.job.id)
        : r.pendingConfirmation || r.job?.submissionStatus==='unconfirmed' ? '提交待确认，按原任务 ID 核对。' : '已提交任务：'+r.job?.id);
      await loadSnapshot();
    }catch(e){
      if(invoked){setUncertain(key);setStatusBanner('提交结果待确认，请按原提交键找回，不要重复生成。');}
      else setStatusBanner(e instanceof Error?e.message:String(e));
    }finally{runLock.current=false;setWorking(false);}
  };
  const chooseOutputs = async () => {
    const app = appRef.current, flow = selectedWf, before = editEpoch.current;
    if (!app || !flow || flow.guarded) return;
    try {
      const result = await callServerJson<UiWorkflowSummary>(app, "comfyui_get_workflow", {workflowId:flow.id,includeOutputNodes:true});
      if (before !== editEpoch.current || result.id!==flow.id) return;
      setAvailableOutputs(result.outputNodes || []);
      if (!result.outputNodes?.length) setStatusBanner("当前设备没有返回已声明的输出节点。");
    } catch(error) { setStatusBanner(String(error)); }
  };
  const manageBatch = async (action: "pause" | "resume" | "cancel" | "retry_failed", batchId: string) => {
    const app = appRef.current;
    if (!app) return;
    const confirm = action === "cancel" || action === "retry_failed";
    const key = confirm ? action + ":" + batchId : "";
    if (confirm && batchConfirm !== key) { setBatchConfirm(key); return; }
    const retryKey = action === "retry_failed" ? batchKeys.current.get(batchId) || crypto.randomUUID() : undefined;
    if (retryKey) batchKeys.current.set(batchId, retryKey);
    try {
      await callServerJson(app, "comfyui_batch_control", {action,batchId,...(confirm?{confirm:true}:{}),...(retryKey?{idempotencyKey:retryKey}:{})});
      setBatchConfirm(""); batchKeys.current.delete(batchId);
      await loadSnapshot();
    } catch(error) { setStatusBanner(String(error)); }
  };
  const attachExternal = async () => {
    const app = appRef.current, promptId = externalId.trim();
    if (!app || !promptId) return;
    try {
      const result=await callServerJson<{job:ComfyJob}>(app,"comfyui_attach_job",{promptId});
      setExternalId(""); setDetailJob(result.job.id);
      await loadSnapshot();
    } catch(error) { setStatusBanner(String(error)); }
  };
  const saveSettings=async(confirmed=false)=>{
    const app=appRef.current;if(!app)return;
    const wait=settingsDraft.defaultTimeoutSec;
    if(wait!==undefined && (!Number.isSafeInteger(wait)||wait<1||wait>86400)){setStatusBanner('等待超时须为 1–86400 的整数秒。');return;}
    if(!confirmed && settingsDraft.notifyMode && settingsDraft.notifyMode!=='none' && settingsDraft.notifyMode!==state?.settings.notifyMode){setNotifyApproval(true);return;}
    try{await callServerJson(app,'comfyui_ui_settings_action',{action:'save',settings:settingsDraft});setSettingsDraft({});setNotifyApproval(false);setStatusBanner('设置已保存。');await loadSnapshot();}
    catch(e){setStatusBanner(String(e));setNotifyApproval(false);}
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
      <dialog ref={deviceDialog} class="device-dialog" aria-labelledby="device-action-title" onCancel={() => setDeviceAction(null)}>
        {deviceAction && <>
          <h2 id="device-action-title">{t(lang, deviceAction === 'clear_pending_queue' ? 'confirmClear' : 'confirmInterrupt')}</h2>
          <p>{t(lang, deviceAction === 'clear_pending_queue' ? 'clearRisk' : 'interruptRisk')}</p>
          <div class="row">
            <button class="btn" autoFocus onClick={() => setDeviceAction(null)}>{t(lang, 'goBack')}</button>
            <button class="btn danger" onClick={async () => {
              if (deviceBusy.current || !deviceAction) return;
              const action = deviceAction;
              deviceBusy.current = true;
              setDeviceAction(null);
              try { await runJobAction(action, {confirm: true}); }
              finally { deviceBusy.current = false; }
            }}>{t(lang, deviceAction === 'clear_pending_queue' ? 'doClear' : 'doInterrupt')}</button>
          </div>
        </>}
      </dialog>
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
          <button class="btn danger sm" onClick={() => setDeviceAction("interrupt_current")}>
            {t(lang, "interruptNow")}
          </button>
          <button class="btn sm" onClick={() => setDeviceAction("clear_pending_queue")}>
            {t(lang, "clearQueue")}
          </button>
          <button
            class="btn sm"
            onClick={() => { languageTouched.current = true; setLang(lang === "zh-CN" ? "en" : "zh-CN"); }}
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
        {state?.truncated && Object.values(state.truncated).some(n=>n>0) && <small role="status">当前为有界预览；完整历史或模板可用列表工具分页查询。</small>}
        {/* TAB 1: TASK QUEUE */}
        {tab === "queue" && (
          <>
            <div class="row">
              <input class="input" aria-label="ComfyUI prompt_id" placeholder="ComfyUI prompt_id" value={externalId}
                onInput={e=>setExternalId(e.currentTarget.value)}/>
              <button class="btn sm" disabled={!externalId.trim()} onClick={()=>void attachExternal()}>
                {lang==="en"?"Attach existing job":"接管现有任务"}
              </button>
            </div>
            {state?.batches?.map(batch=>{
              const remaining=batch.entries.filter(entry=>entry.status==="staged").length;
              const failures=batch.entries.filter(entry=>entry.status==="failed").length;
              const active=batch.entries.some(entry=>["queued","running","unresolved","unconfirmed"].includes(entry.status));
              return <div class="card" key={batch.id}>
                <div class="row"><strong>{batch.name}</strong><span class="muted">
                  {batch.canceled?"已停止":batch.paused?"已暂停":batch.waitingForDevice?"等待原设备":remaining||active?"进行中":"已结束"} · {remaining} 待提交 · {failures} 失败
                </span></div>
                <div class="row">
                  {!batch.canceled&&remaining>0&&<button class="btn sm" onClick={()=>void manageBatch(batch.paused?"resume":"pause",batch.id)}>{batch.paused?"恢复提交":"暂停提交"}</button>}
                  {(remaining>0||active)&&<button class="btn danger sm" onClick={()=>void manageBatch("cancel",batch.id)}>{batchConfirm==="cancel:"+batch.id?"确认取消批次":"取消批次"}</button>}
                  {failures>0&&<button class="btn sm" onClick={()=>void manageBatch("retry_failed",batch.id)}>{batchConfirm==="retry_failed:"+batch.id?"确认重跑失败项":"重跑失败项"}</button>}
                </div>
                {batch.entries.some(entry=>entry.problem)&&<small>{batch.entries.find(entry=>entry.problem)?.problem}</small>}
              </div>;
            })}
            {state?.externalExecution && (
              <div class="card" style={{ borderColor: "var(--agy-accent)" }}>
                <div class="row">
                  <div>
                    <strong>ComfyUI Desktop 外部任务运行中</strong>
                    <span class="muted mono" style={{ marginLeft: "8px", fontSize: "11px" }}>
                      {state.externalExecution.promptId.slice(0, 12)}
                    </span>
                  </div>
                  <button class="btn danger sm" onClick={() => setDeviceAction("interrupt_current")}>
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
                {(["all", "running", "queued", "completed", "failed", "canceled", "unresolved"] as const).map((f) => (
                  <button
                    key={f}
                    class={`btn sm ${jobFilter === f ? "primary" : ""}`}
                    onClick={() => {setJobOffset(0);setJobFilter(f);}}
                  >
                    {t(lang, f)}
                  </button>
                ))}
              </div>
            </div>

            {((state?.jobTotal??0)>jobWindow.current || jobOffset>0) && <nav class="pager" aria-label="任务历史翻页">
              <button class="btn sm" disabled={!jobOffset} onClick={()=>setJobOffset(Math.max(0,jobOffset-jobWindow.current))}>上一页任务</button>
              <small>{jobOffset+1}–{Math.min(jobOffset+jobWindow.current,state?.jobTotal??0)} / {state?.jobTotal}</small>
              <button class="btn sm" disabled={jobOffset+jobWindow.current>=(state?.jobTotal??0)} onClick={()=>setJobOffset(jobOffset+jobWindow.current)}>下一页任务</button>
            </nav>}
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

                    {job.status !== "unresolved" && <div class="progress-track">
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
                    </div>}

                    <div class="row">
                      <span class="muted">
                        {job.status === "queued" && job.progress.queuePosition
                          ? `${t(lang, "waitingGpu")} (#${job.progress.queuePosition})`
                          : job.progress.label}
                      </span>
                      <span class="mono muted" style={{ fontSize: "11px" }}>
                        {job.status !== "unresolved" && job.progress.percent !== null ? `${job.progress.percent}%` : ""}
                        {job.durationMs ? ` · ${t(lang, "elapsed")} ${formatDuration(job.durationMs)}` : ""}
                      </span>
                    </div>

                    {job.status==="running" && (job.hasPreview || job.preview?.dataUrl) &&
                      <LiveFrame app={appRef.current} jobId={job.id} marker={job.previewRevision ?? job.preview?.updatedAt} embedded={job.preview?.dataUrl}/>}

                    {job.status === "running" && !!job.progress.maxSteps && <small class="muted">
                      {job.progress.currentNodeType || job.progress.currentNodeTitle || job.progress.currentNodeId} · {job.progress.step}/{job.progress.maxSteps} Steps（当前节点）
                    </small>}
                    {job.error && (
                      <div style={{ marginTop: "6px", color: "var(--agy-danger)", fontSize: "12px" }}>
                        {job.error.nodeType ? `[${job.error.nodeType}] ` : ""}
                        {job.error.message}
                      </div>
                    )}

                    <div class="row" style={{ marginTop: "10px", justifyContent: "flex-end" }}>
                      <button class="btn sm" onClick={()=>setDetailJob(job.id)}>{lang==='en'?'Job details':'任务详情'}</button>
                      {job.status === "unresolved" &&
                        <button class="btn sm" onClick={() => void recheckResult(job.id)}>{t(lang, "recheckResult")}</button>}
                      {(job.status === "running" || job.status === "queued") && (
                        <button class="btn danger sm" onClick={() => {
                          if (job.origin==="external" && externalCancel!==job.id) {setExternalCancel(job.id);return;}
                          setExternalCancel(""); void runJobAction("cancel", { jobId: job.id, ...(job.origin==="external"?{confirm:true}:{}) });
                        }}>
                          {job.origin==="external" && externalCancel===job.id ? "确认取消外部任务" : t(lang, "cancel")}
                        </button>
                      )}
                      {job.origin!=="external" && (job.status === "failed" || job.status === "canceled" || job.status === "completed") && (
                        <RetryJob key={job.id} id={job.id} ledger={rerunLedger.current} app={appRef.current} lang={lang} onSuccess={()=>void loadSnapshot()}/>
                      )}
                      {job.status === "completed" && job.outputs?.[0]?.localPath && (
                        <button
                          class="btn sm"
                          onClick={() => void handleOpenFileInAntigravity(job.outputs[0].localPath,job.outputs[0].id)}
                        >
                          {t(lang, "openInSidePane")}
                        </button>
                      )}
                      {job.status==="completed" && supportsCurrentChatMessage && appRef.current?.getHostCapabilities()?.message?.image && job.outputs.some(o=>o.kind==='image') &&
                        (attachJob===job.id ? <div role="group" aria-label="确认将图片发送到当前对话">
                          <button class="btn sm" onClick={()=>setAttachJob(null)}>返回，不发送</button>
                          <button class="btn sm" onClick={()=>void handleSendJobToAgent(job,false,true)}>确认附图发送</button>
                        </div> : <button class="btn sm" onClick={()=>setAttachJob(job.id)}>将图片附到当前对话…</button>)}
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
                    <div onInput={()=>{editEpoch.current++;}} onChange={()=>{editEpoch.current++;}}>
                    {selectedWf.params.length>256 && <p class="muted">仅展示前 256 项可编辑参数，未显示项保留原值。</p>}
                    {!formReady && <p role="status">{lang==='en'?'Loading workflow parameters…':'正在加载工作流参数…'}</p>}
                    {formReady && selectedWf.params.slice(0,256).map((p) => {
                      const isMedia = p.kind === "image" || p.kind === "video" || p.kind === "audio";
                      return (
                        <div key={p.key} style={{ marginBottom: "8px" }}>
                          <div class="row" style={{ marginBottom: "2px" }}>
                            <label class="muted">
                              {p.labelZh} <span class="mono">({p.key})</span>
                            </label>
                            {uploadBlocks[p.key] && <span role="status">{uploadBlocks[p.key]} <button class="btn sm" onClick={()=>{
                              uploading.current.delete(p.key); editEpoch.current++;setUploadBlocks(prev=>{const n={...prev};delete n[p.key];return n;});setParamDraft(prev=>({...prev,[p.key]:p.currentValue??p.defaultValue}));
                            }}>恢复原输入</button></span>}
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
                              {isMedia && typeof paramDraft[p.key]==='string' && !p.choices.includes(String(paramDraft[p.key])) &&
                                <option value={String(paramDraft[p.key])}>{String(paramDraft[p.key])}</option>}
                              {p.choices.map((c) => (
                                <option key={c} value={c}>{c}</option>
                              ))}
                            </select>
                          ) : p.valueType==="boolean" ? <input type="checkbox" aria-label={p.labelZh} checked={paramDraft[p.key]===true} onChange={e=>{const v=e.currentTarget.checked;setParamDraft(d=>({...d,[p.key]:v}));}}/>
                          : p.kind === "positive_prompt" || p.kind === "negative_prompt" ? (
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
                              aria-label={p.labelZh}
                              type={p.kind!=="seed" && (p.valueType==="integer"||p.valueType==="number")?"number":"text"}
                              inputMode={p.kind==="seed"?"numeric":undefined}
                              min={p.min} max={p.max} step={p.step??(p.valueType==="integer"?1:"any")}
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

                    </div>
                    <div class="row" style={{ marginTop: "12px" }}>
                      <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                        <button disabled={!formReady||selectedWf.guarded} title={selectedWf.guarded?'原版本模板为只读，可以调整本次参数运行。':undefined}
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
                            const seq=++skillRead.current;
                            if(skillOpen){setSkillOpen(false);setSkillLoaded(false);return;}
                            setSkillPath('SKILL.md');setSkillOpen(true);setSkillLoaded(false);setSkillContent('');
                            void callServerJson<{content:string}>(appRef.current!,'comfyui_ui_workflow_action',{action:'read_skill',workflowId:selectedWf.id,relPath:'SKILL.md'})
                              .then(r=>{if(seq===skillRead.current){setSkillContent(r.content||'');setSkillLoaded(true);}})
                              .catch(e=>{if(seq===skillRead.current)setStatusBanner(String(e));});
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
                          aria-label={lang==="en"?"Batch count":"批次数量"}
                          value={String(batchCount)}
                          onChange={(e) => setBatchCount(Number((e.target as HTMLSelectElement).value) || 1)}
                        >
                          {[1, 2, 3, 4, 6, 8].map((n) => (
                            <option key={n} value={n}>{n}</option>
                          ))}
                        </select>
                        <button class="btn primary sm" disabled={!formReady || working || !!uncertain || Object.keys(uploadBlocks).length>0}
                          onClick={()=>void doRun()}>
                          {t(lang, "runNow")}
                        </button>
                      </div>
                    </div>

                    {!selectedWf.guarded && <div class="card">
                      <button class="btn sm" type="button" onClick={()=>void chooseOutputs()}>选择输出节点</button>
                      {!!availableOutputs.length && <fieldset><legend>输出节点（留空运行全部）</legend>
                        {availableOutputs.map(node=><label key={node.id}>
                          <input type="checkbox" checked={outputNodes.includes(node.id)} onChange={e=>{
                            const checked=e.currentTarget.checked;editEpoch.current++;
                            setOutputNodes(value=>checked?[...value,node.id]:value.filter(id=>id!==node.id));
                          }}/>{node.title} · {node.id}
                        </label>)}</fieldset>}
                      {batchCount>1&&<div class="row">
                        <label><input type="checkbox" checked={startPaused} onChange={e=>{editEpoch.current++;setStartPaused(e.currentTarget.checked);}}/>先暂停提交</label>
                        {!!selectedWf.params.some(p=>p.kind==="seed")&&<label>批量 Seed
                          <select class="select" value={seedStrategy} onChange={e=>{editEpoch.current++;setSeedStrategy(e.currentTarget.value as typeof seedStrategy);}}>
                            <option value="">自动</option><option value="fixed">固定</option><option value="increment">递增</option><option value="random">随机</option>
                          </select></label>}
                        {["random","increment"].includes(seedStrategy)&&selectedWf.params.filter(p=>p.kind==="seed").length>1&&<label>Seed 输入
                          <select class="select" value={seedKey} onChange={e=>{editEpoch.current++;setSeedKey(e.currentTarget.value);}}>
                            <option value="">选择节点</option>{selectedWf.params.filter(p=>p.kind==="seed").map(p=><option key={p.key} value={p.key}>{p.nodeTitle||p.nodeType} · {p.nodeId}</option>)}
                          </select></label>}
                      </div>}
                    </div>}
                    {uncertain && <div class="card" role="status">提交键：<code>{uncertain}</code>
                      <button class="btn sm" onClick={async()=>{
                        try{const r=await callServerJson<any>(appRef.current!,'comfyui_find_submission',{idempotencyKey:uncertain});
                          if(r.found && (r.job?.id||r.jobIds?.length)){attempt.current.delete(selectedWf.id);setUncertain('');setTab('queue');await loadSnapshot();}
                          else if(r.found===false){setCheckedAbsent(uncertain);setStatusBanner('没有找到登记记录；这不代表 ComfyUI 未接收，先核对原队列。');}
                        }catch(e){setStatusBanner(String(e));}
                      }}>按原提交键找回</button>
                      {checkedAbsent===uncertain && <button class="btn sm" onClick={()=>{if(attempt.current.get(selectedWf.id)!==uncertain)return;
                        attempt.current.delete(selectedWf.id);retryKey.current.set(selectedWf.id,uncertain);setCheckedAbsent('');setUncertain('');setStatusBanner('未自动提交。再次点击运行将复用原键；如参数变更被拒绝，请核对原记录。');}}>我已核实未提交，允许使用原键重试</button>}</div>}
                    {skillOpen && (
                      <div style={{ marginTop: "10px" }}>
                        <label>按需读取 Skill 文件 <select value={skillPath} onChange={async e=>{
                          const rel=e.currentTarget.value,wid=selectedWf.id,seq=++skillRead.current;setSkillPath(rel);setSkillLoaded(false);setSkillContent('');
                          try{const r=await callServerJson<{content:string}>(appRef.current!,'comfyui_ui_workflow_action',{action:'read_skill',workflowId:wid,relPath:rel});if(seq===skillRead.current){setSkillContent(r.content||'');setSkillLoaded(true);}}
                          catch(e){setStatusBanner(String(e));}
                        }}>{[...new Set(['SKILL.md',...selectedWf.skillFiles])].map(x=><option value={x}>{x}</option>)}</select></label>
                        <textarea readOnly={selectedWf.guarded || !skillLoaded}
                          class="textarea"
                          style={{ minHeight: "150px" }}
                          value={skillContent}
                          onInput={(e) => setSkillContent((e.target as HTMLTextAreaElement).value)}
                        />
                        <button
                          class="btn primary sm"
                          disabled={selectedWf.guarded || !skillLoaded}
                          style={{ marginTop: "6px" }}
                          onClick={() =>
                            void callServerJson(appRef.current!, "comfyui_ui_workflow_action", {
                              action: "save_skill",relPath:skillPath,
                              workflowId: selectedWf.id,
                              content: skillContent,
                            }).then(() => setStatusBanner("工作流资料已更新：" + skillPath)).catch(e=>setStatusBanner(String(e)))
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
                    onClick={() => {setAssetOffset(0);setAssetFilter(k);}}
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
                  maxLength={256} onInput={(e) => {setAssetOffset(0);setAssetSearch(e.currentTarget.value);}}
                />
                <button class="btn sm" onClick={() => void runJobAction("open_dir")}>
                  {t(lang, "openFolder")}
                </button>
              </div>
            </div>

            {((state?.assetTotal??0)>assetWindow.current || assetOffset>0) && <nav class="pager" aria-label="生成资产翻页">
              <button class="btn sm" disabled={!assetOffset} onClick={()=>setAssetOffset(Math.max(0,assetOffset-assetWindow.current))}>上一页资产</button>
              <small>{assetOffset+1}–{Math.min(assetOffset+assetWindow.current,state?.assetTotal??0)} / {state?.assetTotal}</small>
              <button class="btn sm" disabled={assetOffset+assetWindow.current>=(state?.assetTotal??0)} onClick={()=>setAssetOffset(assetOffset+assetWindow.current)}>下一页资产</button>
            </nav>}
            {filteredAssets.length === 0 ? (
              <div class="card muted">{t(lang, "noAssets")}</div>
            ) : (
              <div class="assets-grid">
                {filteredAssets.map((a) => (
                  <div class="card" key={a.id} style={{ padding: "8px" }}>
                    <button type="button" class="thumb-box" aria-label={a.filename} onClick={() => void handleOpenLightbox(a)}>
                      {a.kind === "image" && thumbUrls[a.id] ? (
                        <img src={thumbUrls[a.id]} alt={a.filename} />
                      ) : (
                        <span class="mono muted">{a.kind?.toUpperCase() || "FILE"}</span>
                      )}
                    </button>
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
                            if(a.paramsSummary){applyAssetParams.current={id:a.workflowId!,values:a.paramsSummary};setAssetParamEpoch(n=>n+1);}
                            setSelectedWfId(a.workflowId!);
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
              {state?.viewRecoveryAvailable===true && <details class="migration" onToggle={e=>{if(!e.currentTarget.open){setShowCode(false);setRestoreEntry(false);}}}>
                <summary>无宿主会话标识的视图恢复码</summary>
                <p>此页面未绑定原对话。关闭前可保存自己的恢复码；在同一台设备、本地配置下重新打开同一 Studio 后，可找回此视图以前提交的任务。持码者也能访问这些记录。不要发到对话中；本页不自动保存或发送它。</p>
                <button class="btn sm" onClick={()=>setShowCode(!showCode)}>{showCode?'隐藏我的恢复码':'显示我的视图恢复码'}</button>
                {showCode && <label>我的视图恢复码<input aria-label="我的视图恢复码" readOnly class="input mono" value={revealViewCode()} onFocus={e=>e.currentTarget.select()}/>
                  <button class="btn sm" onClick={async()=>{try{await navigator.clipboard.writeText(revealViewCode());setStatusBanner('已复制到本机剪贴板。');}catch{setStatusBanner('宿主不允许写剪贴板，请手动选中恢复码复制。');}}}>复制视图恢复码</button></label>}
                <button class="btn sm" onClick={()=>{setRestoreEntry(!restoreEntry);setShowCode(false);}}>使用已保存的视图恢复码</button>
                {restoreEntry && <div><label>输入已保存的视图恢复码<input ref={restoreInput} type="password" class="input" autoComplete="off" spellcheck={false} maxLength={64}/></label>
                  <p>将清除本页当前的表单、预览和选择，已有任务继续在后台运行。若希望稍后返回，请先保存当前码。不会转移旧版数据授权。</p>
                  <button class="btn" onClick={()=>{try{resumeViewCode(restoreInput.current?.value||'');onResume();}catch(e){setStatusBanner(e instanceof Error?e.message:'无法恢复视图。');}}}>确认恢复此视图</button></div>}
              </details>}
              <details class="migration">
                <summary>恢复旧版数据（可选）</summary>
                <p>如曾使用 0.1.x 安装包，可用原会话码将获授权的任务、模板与资产直接显示在本 Studio；不会复制文件或启动生成。</p>
                {state?.linkedLegacy ? <span>已关联旧记录。</span> : <label>旧版会话码
                  <input class="input" ref={legacyKey} type="password" autoComplete="off" spellcheck={false} maxLength={32} />
                </label>}
                <button class="btn sm" disabled={migrationBusy} onClick={async()=>{
                  const app=appRef.current; if(!app || migrationBusy)return;
                  const linked=!!state?.linkedLegacy, key=legacyKey.current?.value.trim();
                  if(!linked && !/^[0-9a-f]{32}$/i.test(key||'')){setStatusBanner('请输入有效的 32 位旧版会话码。');return;}
                  setMigrationBusy(true);
                  try{
                    await callServerJson(app,"comfyui_ui_settings_action",linked?{action:'unlink_legacy',confirm:true}:{action:'link_legacy',sessionKey:key,confirm:true});
                    if(legacyKey.current)legacyKey.current.value='';
                    await loadSnapshot();
                    setStatusBanner(linked?'已解除关联，未删除任何旧记录。':'旧记录已在同一套列表中显示；未重新运行任务。');
                  }catch {setStatusBanner("未能恢复或解除关联。请检查会话码、旧数据目录和宿主版本。");}
                  finally{setMigrationBusy(false);}
                }}>{state?.linkedLegacy?'解除关联（不删除）':'恢复此会话的记录'}</button>
              </details>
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
                  aria-label={t(lang,"settingsTimeout")} min={1} max={86400} step={1} value={Number.isNaN(activeSettings.defaultTimeoutSec)?'':activeSettings.defaultTimeoutSec ?? 300}
                  onInput={(e) =>
                    setSettingsDraft((s) => ({
                      ...s,
                      defaultTimeoutSec:e.currentTarget.valueAsNumber,
                    }))
                  }
                />
              </div>
              <div style={{ marginBottom: "8px" }}>
                <label class="muted">{t(lang, "settingsNotify")}</label>
                <select
                  class="select"
                  aria-label={t(lang,"settingsNotify")} value={activeSettings.notifyMode || "none"}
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
                {notifyApproval && <div role="group" aria-label="开启 Agent 完成通知"><p>完成后可能唤起模型或启动额外对话。仍需本机操作人授权和有效绑定，已保存不等于已投递。</p>
                  <button class="btn sm" onClick={()=>setNotifyApproval(false)}>暂不开启</button>
                  <button class="btn sm" onClick={()=>void saveSettings(true)}>确认保存完成通知策略</button></div>}
                <button class="btn primary sm" disabled={notifyApproval} onClick={()=>void saveSettings()}>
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
                <span class="mono muted">v{version}</span>
              </div>
              <div class="muted mono" style={{ fontSize: "11px" }}>
                <div>URL: {state?.ws.url}</div>
                <div>ClientId: {state?.ws.clientId}</div>
                <div>Last Event: {state?.ws.lastEventAt || "—"}</div>
                <div>Reconnect Attempt: {state?.ws.reconnectAttempt ?? 0}</div>
                <div>Output Archive: {state?.settings.outputArchiveDir}</div>
                <details><summary>操作人已授权的本地目录</summary><div>工作流：{state?.settings.comfyWorkflowsDir||'未配置'}</div>
                  <div>模型：{state?.settings.comfyModelsDir||'未配置'}</div><div>ComfyUI 输出：{state?.settings.comfyOutputDir||'未配置'}</div>
                  <small>修改授权目录请使用本机操作人配置入口；面板不能扩大文件权限。</small></details>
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
            <label>分类<input class="input" maxLength={100} value={importCategory} onInput={e=>setImportCategory(e.currentTarget.value)}/></label>
            <label>标签（逗号分隔）<input class="input" maxLength={600} value={importTags} onInput={e=>setImportTags(e.currentTarget.value)}/></label>
            <label>工作流说明 / 使用经验<textarea class="textarea" maxLength={3000} value={importNotes} onInput={e=>setImportNotes(e.currentTarget.value)}/></label>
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

      {detailJob && appRef.current && !lightboxAsset && <JobDetails key={detailJob} app={appRef.current} id={detailJob} lang={lang} summary={state?.jobs.find(j=>j.id===detailJob)} onClose={()=>setDetailJob(null)} onAsset={a=>void handleOpenLightbox(a)}/>}
      {/* Asset Lightbox Modal */}
      {lightboxAsset && (
        <div class="modal-backdrop" onClick={closeLightbox}>
          <div class="modal-card" onClick={(e) => e.stopPropagation()}>
            <div class="row" style={{ marginBottom: "8px" }}>
              <strong>{lightboxAsset.filename}</strong>
              <button class="btn sm" onClick={closeLightbox}>✕</button>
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
              <div>任务: {lightboxAsset.jobId}</div>
              {lightboxAsset.paramsSummary && <details><summary>本次提交的参数</summary><pre>{JSON.stringify(lightboxAsset.paramsSummary,null,2).slice(0,16000)}</pre></details>}
              {lightboxAsset.modelSummary && <div>模型: {lightboxAsset.modelSummary}</div>}
              {lightboxAsset.localPath && <div>本地路径: {lightboxAsset.localPath}</div>}
            </div>
            <div class="row" style={{ marginTop: "10px", justifyContent: "flex-end" }}>
              {forgetId===lightboxAsset.id?<span role="group"><small>不删除本机文件。移除后将不再显示在本插件资产库。</small>
                <button class="btn sm" onClick={()=>setForgetId('')}>返回</button>
                <button class="btn sm" onClick={async()=>{
                  const a=lightboxAsset;setForgetId('');
                  try{await callServerJson(appRef.current!,'comfyui_forget_asset',{jobId:a.jobId,outputId:(a as AssetRecord&{outputId?:string}).outputId??a.id,confirm:true});
                    if(lightboxIdentity.current===a.id)closeLightbox();await loadSnapshot();setStatusBanner('已移除索引；本机文件保留。');
                  }catch(e){setStatusBanner(String(e));}
                }}>确认仅移除索引</button></span>:<button class="btn sm" onClick={()=>setForgetId(lightboxAsset.id)}>仅从资产库移除…</button>}
              <button class="btn sm" onClick={()=>void copyAssetPath(lightboxAsset)}>{t(lang,'copyPath')}</button>
              {copyFallback && <label>请在本地复制（Ctrl+C）<input class="input" ref={el=>{el?.select();}} readOnly value={copyFallback}/></label>}
              {lightboxAsset.kind==='image' && supportsCurrentChatMessage && appRef.current?.getHostCapabilities()?.message?.image &&
                (assetAttach?<span role="group"><span>宿主模型可能读取所选图片。</span><button class="btn sm" onClick={()=>setAssetAttach(false)}>不发送</button>
                <button class="btn sm" onClick={()=>{setAssetAttach(false);void handleSendJobToAgent({id:lightboxAsset.jobId,outputs:[lightboxAsset]},false,true,lightboxAsset.id);}}>确认发送所选图片</button></span>:
                <button class="btn sm" onClick={()=>setAssetAttach(true)}>将所选图片附到当前对话…</button>)}
              {lightboxAsset.localPath && (
                <button
                  class="btn sm"
                  onClick={() => void handleOpenFileInAntigravity(lightboxAsset.localPath,lightboxAsset.id)}
                >
                  {t(lang, "openInSidePane")}
                </button>
              )}
              {lightboxDataUrl && appRef.current?.getHostCapabilities()?.downloadFile && (
                <button
                  class="btn sm"
                  onClick={async () => {
                    if(!currentBlob.current||currentBlob.current.size>8*1024*1024){setStatusBanner("大文件请从本机输出目录打开。");return;}
                    const b64=toBase64(new Uint8Array(await currentBlob.current.arrayBuffer()));
                    if (appRef.current && b64) {
                      void appRef.current.downloadFile({
                        contents: [
                          {
                            type: "resource",
                            resource: {
                              uri: `ui://agy-comfyui/exports/${encodeURIComponent(lightboxAsset.filename)}`,
                              mimeType: lightboxAsset.mimeType,
                              blob: b64,
                            },
                          },
                        ],
                      }).then(r=>{if(r.isError)setStatusBanner('宿主拒绝下载；可复制本地路径。');}).catch(e=>setStatusBanner(String(e)));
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

function StudioHost() {
  // One MCP Apps connection for this iframe. Changing a recovery bearer drops
  // all old component state/caches and listeners, never reusing old records.
  const [bridge]=useState(()=>createStudioApp("agy-comfyui-studio"));
  const [epoch,setEpoch]=useState(0);
  useEffect(()=>()=>{void bridge.close().catch(()=>{});},[bridge]);
  return <StudioApp key={epoch} bridge={bridge} onResume={()=>setEpoch(v=>v+1)}/>;
}
render(<StudioHost />, document.body);
