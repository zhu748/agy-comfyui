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
import { STUDIO_REQUEST_PAYLOAD_BUDGET, studioMediaUploadLimit } from "../shared/studio-media-upload.js";
import { formatBytesGb, formatDuration, t } from "./i18n.js";
import { callServerJson, connectStudioApp, createStudioApp, retireStudioApp, revealViewCode, resumeViewCode, ServerToolError } from "./rpc.js";
import { classifySubmission, jobSubmissionState, legacyBatchStop, nativeBatchStop, refusedBeforeSubmission, workflowIntentIdentity, type LegacyBatchStop, type SubmissionLookup } from "./submission-recovery.js";
import { batchConfirmationTarget, batchReadback, type BatchConfirmationAction, type BatchView } from "./batch-readback.js";
import { BatchPreview, draftReadback, type DraftReadback, type ValidationReply } from "./workflow-readback.js";
import { controlReadback, controlReceipt, type OperatorAction } from "./operator-readback.js";
import { workflowRevision, workflowRevisionRefusal } from "./workflow-revision.js";
import { archivedValueFits, useWorkflowEditor, type EditorParameter } from "./workflow-editor.js";
import { useWorkflowSkillEditor } from "./workflow-skill-editor.js";
import { parseAsset } from "../merged/projection.js";
import { decodeWorkflowHandle } from "../merged/workflow-identity.js";
import { JobTextPreviews } from "./job-text-output.js";
import { jobReadbackFeedback } from "./job-readback.js";
import { DeviceQueueDrawer, isQueueAttachReceipt, useDeviceQueuePeek, type QueueAttachSelection } from "./device-queue.js";
import { NodeCandidateReview } from "./node-candidate-review.js";
import { inlineMediaDataUrl, LiveFrame, readBlob, readLinkedAsset } from "./media.js";
import { useArchiveThumbnails } from "./archive-thumbnails.js";
import { completedLinkedJob,JobDetails,RetryJob,type RetryLedger } from "./job-tools.js";
import {
  IconStudio,
  IconQueue,
  IconWorkflow,
  IconAssets,
  IconSettings,
  IconPlay,
  IconStop,
  IconRefresh,
  IconSpark,
  IconMemory,
  IconTrash,
  IconUpload,
  IconDownload,
  IconFolder,
  IconCopy,
  IconCheck,
  IconAlert,
  IconInfo,
  IconTopology,
  IconDice,
  IconSun,
  IconMoon,
  IconVideo,
  IconAudio,
  IconSend,
  IconList,
} from "./icons.js";
import { StudioModal } from "./studio-modal.js";
import { FilePicker } from "./file-picker.js";
import "./styles.css";

interface UiWorkflowSummary {
  guarded?: boolean;
  lazyDetails?:boolean;
  editorPaging?:boolean;
  parameterCount?:number;
  /** Stamp actually returned with hydrated details, rather than copied from a list summary. */
  detailUpdatedAt?: string;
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
  liveCatalogAvailable?: boolean;
  outputNodes?: { id: string; title: string }[];
  updatedAt: string;
}

interface PluginInfoView {
  version: string;
  isTestBuild: boolean;
  channel: string;
  installMode?: "git" | "managed" | "bundle" | "host-profile";
  localCommitSha?: string;
  officialCommitSha?: string;
  buildKind?: "official" | "experimental" | "unknown";
  reloadPending?: boolean;
  lastCheckedAt?: string;
  lastUpdatedAt?: string;
}

interface UpdateCheckView {
  repository: string;
  branch: string;
  pluginRoot?: string;
  installMode: "git" | "managed" | "bundle" | "host-profile";
  currentVersion: string;
  isTestBuild: boolean;
  localCommitSha?: string;
  localBranch?: string;
  dirty?: boolean;
  gitOperation?: string;
  remoteVersion: string;
  remoteIsTestBuild: boolean;
  localBuildKind?: "official" | "experimental" | "unknown";
  remoteBuildKind?: "official" | "experimental" | "unknown";
  officialCommitSha?: string;
  remoteOfficialCommitSha?: string;
  remoteCommitSha?: string;
  remoteCommitMessage?: string;
  remoteCommitDate?: string;
  remoteCommitUrl?: string;
  updateAvailable: boolean;
  updateReason: "version_newer" | "commit_ahead" | "commit_unknown" | "branch_changed" | "up_to_date" | "version_match_only" | "local_ahead";
  checkedAt: string;
  commitCheckNote?: string;
  manualCommands?: string[];
}

interface UpdateApplyView {
  ok: boolean;
  updated: boolean;
  alreadyUpToDate?: boolean;
  stagedForManualInstall?: boolean;
  stagedDir?: string;
  method: string;
  requiresReload: boolean;
  previousVersion: string;
  newVersion: string;
  newSha?: string;
  message: string;
  manualCommands?: string[];
}

interface StudioStatePayload {
  revision?: string;
  linkedLegacy?: boolean;
  activeComfyUrl?: string;
  assetTotal?:number; assetOffset?:number; jobTotal?:number; jobOffset?:number;
  assetNextOffset?:number|null; jobNextOffset?:number|null;
  viewRecoveryAvailable?:boolean;
  truncated?:Record<string,number>;
  ws: WsStatusSnapshot;
  systemStats?: ComfySystemStats | null;
  externalExecution?: ExternalExecutionSnapshot | null;
  pluginInfo?: PluginInfoView;
  settings: PluginSettings;
  jobs: (ComfyJob & {hasPreview?:boolean;previewRevision?:string|number;guarded?:boolean;textOutputCount?:number})[];
  workflows: UiWorkflowSummary[];
  batches?: BatchView[];
  assets: AssetRecord[];
  logs: LogEntry[];
}

const studioEndpoint = (snapshot?: StudioStatePayload | null) =>
  snapshot?.activeComfyUrl ?? snapshot?.settings?.comfyUrl;

function matchesSavedSettings(draft: Partial<PluginSettings>, saved: Partial<PluginSettings> | undefined) {
  if (!saved) return false;
  return (Object.keys(draft) as Array<keyof PluginSettings>).every(key => {
    if (key !== "comfyUrl") return Object.is(saved[key],draft[key]);
    try {
      const raw=draft.comfyUrl?.trim() || "";
      const url=new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
      if(url.username || url.password || url.search || url.hash)return false;
      return saved.comfyUrl===url.origin+url.pathname.replace(/\/+$/, "");
    }catch{return false;}
  });
}

type TabKey = "queue" | "workflows" | "assets" | "settings";
const MAX_CHAT_IMAGE = 650*1024;
type QueueImageApproval = {
  job: QueueJobTarget; outputId: string; displayId: string; filename: string;
};

type UiOutput = ComfyJob["outputs"][number] & {outputId?: string};
const outputIdOf = (output: UiOutput) => output.outputId ?? output.id;
const outputIdentity = (output?: UiOutput) => output && JSON.stringify([
  output.id, outputIdOf(output), output.filename, output.kind, output.subfolder, output.type, output.localPath,
]);

function queueImageTarget(output: ComfyJob["outputs"][number] | undefined) {
  if (!output) return;
  const outputId = outputIdOf(output);
  if (output.kind !== "image" || typeof outputId !== "string" || !outputId ||
    typeof output.id !== "string" || !output.id || typeof output.filename !== "string" || !output.filename) return;
  return {outputId, displayId: output.id, filename: output.filename};
}

function queueJobIdentity(job: ComfyJob & {guarded?:boolean}) {
  return JSON.stringify([job.id, job.origin, job.promptId, job.comfyUrl, job.createdAt, job.workflowId, job.guarded,
    ["queued","running"].includes(job.status) ? "active" : job.status]);
}
function matchesNativeWorkflowReceipt(selected:string, reported:unknown) {
  const source=decodeWorkflowHandle(selected), receipt=decodeWorkflowHandle(reported);
  if(source?.origin==="legacy" || receipt?.origin==="legacy")return false;
  // A collision may be learned after the request, and older servers may
  // report the bare ID. Alias only the historical native workflow handle.
  return reported===selected || (source?.origin==="native" && source.id===reported) ||
    (receipt?.origin==="native" && receipt.id===selected);
}
type WorkflowVisit = { id?:string; revision?:string };
type QueueJobTarget = { id: string; identity: string; page: number; scope: number; device: number };
function archiveIdentity(asset: AssetRecord) {
  const projected = asset as AssetRecord & {outputId?:string;guarded?:boolean};
  return JSON.stringify([asset.id, asset.jobId, projected.outputId, projected.guarded,
    asset.filename, asset.kind, asset.type, asset.subfolder, asset.localPath, asset.createdAt]);
}
type ArchiveTarget = { id: string; identity: string; visit: number; scope: number };
type JobDetailVisit = {id: string | null; navigation: number; scope: number; linked: boolean};
type LightboxSource = {archive: ArchiveTarget} | {detail: JobDetailVisit | undefined};

type PageTrail = { offset: number; previous: number[] };
const firstPage: PageTrail = { offset: 0, previous: [] };
function previousPage(page: PageTrail, limit: number): PageTrail {
  return { offset: page.previous.at(-1) ?? Math.max(0, page.offset - limit), previous: page.previous.slice(0,-1) };
}
function nextPage(page: PageTrail, expected: number, next: number): PageTrail {
  return page.offset===expected ? { offset: next, previous: [...page.previous, page.offset] } : page;
}
function pageContinuation(
  ready: boolean, explicit: number|null|undefined, total: number|undefined, offset: number, rows: number, limit: number,
): number | undefined {
  if (!ready || total===undefined || explicit!==undefined && !rows) return;
  // Older MCP servers did not return continuation metadata. Only for that
  // wire shape, preserve their implicit fixed-window behavior.
  const next = explicit===undefined ? offset+limit : explicit;
  return typeof next==='number' && Number.isSafeInteger(next) && next>offset && next<total ? next : undefined;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(bin);
}

function toFileUri(localPath: string): string | undefined {
  const encodePath = (value:string) => value.split("/").map(encodeURIComponent).join("/");
  // Preserve a Windows UNC authority, but do not reinterpret a backslash
  // embedded in a POSIX filename as a path separator.
  if (localPath.startsWith("\\\\")) {
    const unc = /^\\\\([A-Za-z0-9._-]+)\\([^\\/]+)(?:[\\/](.*))?$/.exec(localPath);
    if (!unc || unc[1]==="." || unc[1]==="..") return;
    const tail = unc[3]?.replace(/\\/g,"/");
    return `file://${unc[1]}/${encodeURIComponent(unc[2])}${tail===undefined?"":"/"+encodePath(tail)}`;
  }
  const drive = /^([A-Za-z]:)([\\/].*)$/.exec(localPath);
  if (drive) return `file:///${drive[1]}${encodePath(drive[2].replace(/\\/g,"/"))}`;
  if (localPath.startsWith("/")) return `file://${encodePath(localPath)}`;
}

function bannerTone(msg: string): "success" | "warn" | "danger" | "info" {
  if (/失败|错误|拒绝|中断|无效|不存在|不能|未通过|无法|未能|error|failed/i.test(msg)) return "danger";
  if (/发现问题|修改|暂停|未取得|没有找到|请先|请输入|不会|未自动|dispatch stopped|warning/i.test(msg)) return "warn";
  if (/通过|已提交|已保存|已更新|已删除|已复制|已刷新|已同步|已移除|已解除|已关联|已恢复|已核对|refreshed|saved|synced/i.test(msg)) return "success";
  return "info";
}

function randomSeedString(): string {
  const buf = new Uint32Array(2);
  crypto.getRandomValues(buf);
  const val = (BigInt(buf[0] & 0x001fffff) << 32n) | BigInt(buf[1]);
  return (val > 0n ? val : 1n).toString();
}

function isWideParam(p: WorkflowParamSpec): boolean {
  if (p.kind === "positive_prompt" || p.kind === "negative_prompt") return true;
  if (p.kind === "image" || p.kind === "video" || p.kind === "audio") return true;
  if (p.choices && p.choices.length > 0 && !["sampler", "scheduler"].includes(p.kind)) return true;
  if (p.valueType === "string" && p.kind !== "seed") return true;
  return false;
}

function StudioApp({bridge,onResume}:{bridge:ReturnType<typeof createStudioApp>;onResume:()=>void}) {
  const [showCode,setShowCode]=useState(false),[restoreEntry,setRestoreEntry]=useState(false),restoreInput=useRef<HTMLInputElement>(null);

  const [tab, setTab] = useState<TabKey>("queue");
  const visibleTab=useRef({tab,revision:0});
  if(visibleTab.current.tab!==tab)visibleTab.current={tab,revision:visibleTab.current.revision+1};
  const languageTouched = useRef(false);
  const [lang, setLang] = useState<UiLanguage>("zh-CN");
  const liveLang = useRef(lang);
  liveLang.current = lang;
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    document.documentElement.dataset.theme === "dark" ? "dark" : "light",
  );
  const [state, setState] = useState<StudioStatePayload | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [detailJob,setDetailJob]=useState<string|null>(null),[copyFallback,setCopyFallback]=useState(''),[assetAttach,setAssetAttach]=useState(false);
  const lightboxIdentity=useRef(''),lightboxVisit=useRef(0),rerunLedger=useRef<RetryLedger>(new Map());
  const [attachJob,setAttachJob]=useState<QueueImageApproval|null>(null), sending=useRef(false);
  const queueAttachmentFlight=useRef<{approval:QueueImageApproval; abort:AbortController}>();
  const previewAttachmentFlight=useRef<AbortController>();
  const [supportsCurrentChatMessage, setSupportsCurrentChatMessage] = useState<boolean>(true);

  // Queue filter
  const pendingRechecks = useRef(new Map<string,{abort:AbortController;sameView:()=>boolean}>());
  const [jobPage,setJobPage]=useState(firstPage),[assetPage,setAssetPage]=useState(firstPage);
  const jobOffset=jobPage.offset, assetOffset=assetPage.offset;
  const [jobFilter, setJobFilter] = useState<"all" | ComfyJob["status"]>("all");

  // Workflow selection & editing
  const [wfSearch, setWfSearch] = useState("");
  const [wfCategory, setWfCategory] = useState("all");
  const [syncingComfy,setSyncingComfy] = useState(false), syncLock=useRef(false);
  const scopeEpoch=useRef(0);
  const detailVisit = useRef<JobDetailVisit>();
  const detailId = tab === "queue" ? detailJob : null;
  if (detailVisit.current?.id !== detailId || detailVisit.current.navigation !== visibleTab.current.revision ||
      detailVisit.current.scope !== scopeEpoch.current || detailVisit.current.linked !== !!state?.linkedLegacy)
    detailVisit.current = {id:detailId, navigation:visibleTab.current.revision,
      scope:scopeEpoch.current, linked:!!state?.linkedLegacy};
  useLayoutEffect(() => {
    if (tab !== "queue" && detailJob !== null) setDetailJob(null);
  }, [tab, detailJob]);
  const [flowDetail,setFlowDetail]=useState<UiWorkflowSummary|null>(null);
  const [legacyLargeEditor,setLegacyLargeEditor]=useState<{id:string;revision?:string}|null>(null);
  const [templateReview,setTemplateReview]=useState<ReadonlyMap<string,string>>(()=>new Map());
  const [selectedWfId, setSelectedWfId] = useState<string | null>(null);
  const [draftIdentity,setDraftIdentity]=useState('');
  const [paramDraft, setParamDraft] = useState<Record<string, unknown>>({});
  const editedSpecs = useRef(new Map<string, WorkflowParamSpec>());
  const manuallyEdited = useRef(new Set<string>());
  const [editorValues,setEditorValues] = useState<ReadonlyMap<string,EditorParameter>>(()=>new Map());
  const [archiveGap,setArchiveGap]=useState<{form:string;message:string}|null>(null);
  const [batchCount, setBatchCount] = useState<number>(1);
  const [seedStrategy, setSeedStrategy] = useState<"" | "fixed" | "increment" | "random">("");
  const [seedKey, setSeedKey] = useState("");
  const [startPaused, setStartPaused] = useState(false);
  const [frontPriority, setFrontPriority] = useState(false);
  const [outputNodes,setOutputNodes] = useState<string[]>([]);
  const [clearOutputsConfirm,setClearOutputsConfirm]=useState(false);
  const [availableOutputs,setAvailableOutputs] = useState<{id:string;title:string}[]>([]);
  const [wfTopology, setWfTopology] = useState<{ wfId: string; nodes: any[] } | null>(null);
  const [liveChoicesState, setLiveChoicesState] = useState<{ wfId: string; params: WorkflowParamSpec[] } | null>(null);
  const [advOverrides, setAdvOverrides] = useState<Record<string, unknown>>({});
  const [advKey, setAdvKey] = useState("");
  const [advVal, setAdvVal] = useState("");
  const [wfConfirmDelete, setWfConfirmDelete] = useState<{id:string;revision:string;scope:number;navigation:number}|null>(null);
  const deletingWorkflow = useRef(false);
  const [wfConfirmPush, setWfConfirmPush] = useState<{
    id:string; revision:string; endpoint:string; device:number; scope:number; navigation:number; visit:WorkflowVisit;
  } | null>(null);
  const [pushingDesktop,setPushingDesktop]=useState(false), pushLock=useRef(false);
  const [externalId,setExternalId] = useState("");
  const manualPromptVisit=useRef(0);
  const [attachBusy,setAttachBusy]=useState(false),attachLock=useRef(false);
  const [externalCancel,setExternalCancel] = useState<QueueJobTarget|null>(null);
  const cancelingJobs = useRef(new Set<string>());
  const [batchConfirm,setBatchConfirm] = useState<{
    id:string; action:BatchConfirmationAction; target:string; navigation:number; device:number; scope:number; linked:boolean;
  } | null>(null);
  const batchKeys = useRef(new Map<string,{key:string;target:string}>());
  const batchFlights = useRef(new Set<string>());
  const [,refreshBatchControls] = useState(0);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const importDialogVisit = useRef(0);
  const showImportDialog = (open:boolean) => {
    importDialogVisit.current++;
    setImportModalOpen(open);
  };
  const importLock = useRef(false);
  const [importing, setImporting] = useState(false);
  useEffect(() => {
    if (tab !== "workflows") showImportDialog(false);
  }, [tab]);
  const [importCategory,setImportCategory]=useState(''),[importTags,setImportTags]=useState(''),[importNotes,setImportNotes]=useState('');
  const applyAssetParams=useRef<{id:string;values:Record<string,unknown>}|null>(null);
  const [assetParamEpoch,setAssetParamEpoch]=useState(0);
  const [importName, setImportName] = useState("");
  const [importJsonText, setImportJsonText] = useState("");
  const [working,setWorking]=useState(false), runLock=useRef(false);
  const [savingDefaults,setSavingDefaults]=useState(false), saveDefaultsLock=useRef(false);
  const [uploadBlocks,setUploadBlocks]=useState<Record<string,string>>({});
  const uploading=useRef(new Map<string,AbortController>());
  // Native upload references are names in one device's input directory, not
  // portable identities. Keep this evidence with the draft across tab visits.
  const mediaDeviceVisits=useRef(new Map<string,number>());
  const clearUploadBlock = (key:string) => setUploadBlocks(prev => {
    if (!Object.hasOwn(prev,key)) return prev;
    const next = {...prev};
    delete next[key];
    return next;
  });
  const retireUpload = (key:string) => {
    uploading.current.get(key)?.abort();
    uploading.current.delete(key);
    clearUploadBlock(key);
  };
  type WorkflowIntent = { key: string; identity: string; workflowRevision?: string };
  type WorkflowAttempt = WorkflowIntent & { legacyBatchCount?:number; stoppedBatch?: LegacyBatchStop; stage: "sending" | "unknown" | "checking" | "unrecorded" };
  const uploadEpoch=useRef(0), editEpoch=useRef(0);
  const attempt=useRef(new Map<string,WorkflowAttempt>());
  const [, invalidateAttempts] = useState(0);
  const updateAttempt = (workflowId: string, value?: WorkflowAttempt) => {
    if (value) attempt.current.set(workflowId, value);
    else attempt.current.delete(workflowId);
    invalidateAttempts(rev => rev + 1);
  };
  const retryIntent = useRef(new Map<string, WorkflowIntent>());

  // Assets gallery & lightbox
  const [assetFilter, setAssetFilter] = useState<"all" | "image" | "video" | "audio">("all");
  const [assetSearch, setAssetSearch] = useState("");
  const [lightboxAsset, setLightboxAsset] = useState<AssetRecord | null>(null);
  const lightboxSource = useRef<LightboxSource | null>(null);
  const [lightboxDataUrl, setLightboxDataUrl] = useState<string | null>(null);
  const [lightboxOversized, setLightboxOversized] = useState(false);
  type DeviceAction = 'clear_pending_queue' | 'interrupt_current' | 'clear_history';
  const [deviceRequest, setDeviceRequest] = useState<{
    action: DeviceAction; url: string; visit: number; scope: number; navigation: number;
  } | null>(null);
  const deviceAction = deviceRequest?.action;
  const deviceCanConfirm = !!studioEndpoint(state)?.trim();
  const confirmDeviceAction = (action: DeviceAction) => {
    const url = studioEndpoint(telemetry.current);
    if (!url?.trim() || deviceBusy.current) return;
    setDeviceRequest({ action, url, visit: deviceVisit.current, scope: scopeEpoch.current,
      navigation: visibleTab.current.revision });
  };
  const currentDeviceRequest = (request: NonNullable<typeof deviceRequest>) =>
    request.visit === deviceVisit.current && request.scope === scopeEpoch.current &&
    request.navigation === visibleTab.current.revision &&
    request.url === studioEndpoint(telemetry.current);
  const retireDeviceRequest = () => {
    setDeviceRequest(null);
    setStatusBanner(lang === "en" ? "The device or Studio view changed. No request was sent. Review the device and confirm again."
      : "设备或 Studio 视图已切换。未发送控制请求；请核对设备后重新确认。");
  };
  const deviceDialog = useRef<HTMLDialogElement>(null);
  const deviceBusy = useRef(false);
  useLayoutEffect(() => {
    const dialog = deviceDialog.current;
    if (!dialog) return;
    if (deviceRequest && !currentDeviceRequest(deviceRequest)) {
      if (dialog.open) dialog.close();
      retireDeviceRequest();
    } else if (deviceAction && !dialog.open) dialog.showModal();
    else if (!deviceAction && dialog.open) dialog.close();
  }, [deviceRequest, state, tab]);
  const [forgetId,setForgetId]=useState('');
  const [forgetError,setForgetError]=useState('');
  const forgetting = useRef(false);
  const [forgetPending,setForgetPending] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<ArchiveTarget|null>(null);

  // Settings draft
  const legacyKey = useRef<HTMLInputElement>(null);
  const [migrationBusy, setMigrationBusy] = useState(false), migrationLock=useRef(false);
  type SettingsApproval = {draft: Partial<PluginSettings>; navigation: number; scope: number};
  const [notifyApproval,setNotifyApproval]=useState<SettingsApproval>();
  const [savingSettings,setSavingSettings]=useState(false), settingsSaveLock=useRef(false);
  const [settingsDraft, setSettingsDraft] = useState<Partial<PluginSettings>>({});
  const settingsDraftRef = useRef(settingsDraft);
  settingsDraftRef.current = settingsDraft;
  const currentSettingsApproval = (approval: SettingsApproval) =>
    approval.draft === settingsDraftRef.current && approval.navigation === visibleTab.current.revision &&
    approval.scope === scopeEpoch.current && visibleTab.current.tab === "settings";
  const visibleNotifyApproval = notifyApproval && currentSettingsApproval(notifyApproval) ? notifyApproval : undefined;

  // Main-branch update check & apply
  type UpdateVisit = { branch:string; branchVisit:number; navigation:number; scope:number };
  type UpdateQuote = { result:UpdateCheckView; visit:UpdateVisit };
  const [updateReceipt, setUpdateCheck] = useState<UpdateQuote | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateApplying, setUpdateApplying] = useState(false);
  const [updateApproval, setUpdateConfirm] = useState<UpdateQuote | null>(null);
  const updateLock = useRef(false);
  const [updateApplied, setUpdateApplied] = useState<UpdateApplyView | null>(null);
  const [updateBranch,setUpdateBranch] = useState<string>();
  const selectedUpdateBranch = updateBranch ?? state?.pluginInfo?.channel ?? "main";
  const currentUpdateBranch = useRef({name:selectedUpdateBranch.trim(),visit:0});
  const setCurrentUpdateBranch = (name:string) => {
    if(currentUpdateBranch.current.name!==name)
      currentUpdateBranch.current={name,visit:currentUpdateBranch.current.visit+1};
  };
  setCurrentUpdateBranch(selectedUpdateBranch.trim());
  const currentUpdateVisit = (visit:UpdateVisit) => visit.branch===currentUpdateBranch.current.name &&
    visit.branchVisit===currentUpdateBranch.current.visit &&
    visibleTab.current.tab==="settings" && visit.navigation===visibleTab.current.revision &&
    visit.scope===scopeEpoch.current;
  const updateQuote = updateReceipt && currentUpdateVisit(updateReceipt.visit) ? updateReceipt : null;
  const updateCheck = updateQuote?.result ?? null;
  const updateConfirm = !!updateQuote && updateApproval === updateQuote;
  const buildLabel = (kind?: "official" | "experimental" | "unknown") =>
    t(lang,kind === "official" ? "officialBuild" : kind === "experimental" ? "experimentalBuild" : "unknownBuild");

  const handleCheckUpdate = async () => {
    const app = appRef.current;
    const {name:branch,visit:branchVisit} = currentUpdateBranch.current;
    const visit:UpdateVisit={branch,branchVisit,navigation:visibleTab.current.revision,scope:scopeEpoch.current};
    const current=()=>appRef.current===app && currentUpdateVisit(visit);
    if (!app || updateLock.current || !branch || !current()) return;
    updateLock.current = true;
    setUpdateChecking(true);
    // A newer attempt supersedes the old quote even when the new read fails.
    setUpdateCheck(null);
    setUpdateConfirm(null);
    try {
      const res = await callServerJson<UpdateCheckView>(app, "comfyui_ui_settings_action", {
        action: "check_update",
        branch,
      },undefined,()=>{if(!current())throw Error("Update check retired.");});
      if (!current()) return;
      if (res.branch !== branch) throw Error(lang === "en"
        ? "The update check returned a different branch. No update is available to confirm."
        : "更新检测返回了不同的分支，未提供可确认的更新。");
      setUpdateCheck({result:res,visit});
      setUpdateApplied(null);
      if (res.updateAvailable) {
        setStatusBanner(
          `${t(lang, res.remoteBuildKind === "experimental" ? "experimentalUpdate" : "updateAvailable")} · ${res.remoteVersion}${res.remoteCommitSha ? ` (${res.remoteCommitSha.slice(0, 7)})` : ""}`,
        );
      } else {
        setStatusBanner(
          res.updateReason === "local_ahead"
            ? `${t(lang, "updateLocalAhead")}: ${res.currentVersion}`
            : `${t(lang, res.updateReason==="version_match_only" ? "updateVersionMatchOnly" : "updateUpToDate")} (${res.currentVersion})`,
        );
      }
    } catch (e) {
      if(current())setStatusBanner(e instanceof Error ? e.message : String(e));
    } finally {
      updateLock.current = false;
      setUpdateChecking(false);
    }
  };

  const handleApplyUpdate = async () => {
    const app = appRef.current, quote = updateQuote;
    if (!app || updateLock.current || !updateConfirm || !updateCheck?.updateAvailable || updateCheck.installMode === "host-profile" || updateCheck.gitOperation ||
      !quote || !currentUpdateVisit(quote.visit) || !updateCheck.remoteCommitSha) return;
    const current=()=>appRef.current===app && currentUpdateVisit(quote.visit);
    updateLock.current = true;
    setUpdateApplying(true);
    setUpdateConfirm(null);
    try {
      const res = await callServerJson<UpdateApplyView>(app, "comfyui_ui_settings_action", {
        action: "apply_update",
        confirm: true,
        branch: updateCheck.branch,
        expectedCommitSha: updateCheck.remoteCommitSha,
      },undefined,()=>{if(!current())throw Error("Update confirmation retired.");});
      if(current()){
        setUpdateApplied(res);
        if (res.updated) setUpdateCheck(null);
        setStatusBanner(res.message);
      }
      if(appRef.current===app)await loadSnapshot();
    } catch (e) {
      if(current())setStatusBanner(e instanceof Error ? e.message : String(e));
    } finally {
      updateLock.current = false;
      setUpdateApplying(false);
    }
  };

  const appRef = useRef<ReturnType<typeof createStudioApp> | null>(null);
  const queuePeek=useDeviceQueuePeek({
    app:appRef.current,endpoint:studioEndpoint(state),scope:JSON.stringify([scopeEpoch.current,!!state?.linkedLegacy]),
    visible:tab==="queue",
  });

  const resetWatch=useRef<(restart:boolean)=>void>(()=>{});
  const snapshotFlight = useRef<Promise<void> | null>(null);
  const telemetry = useRef<StudioStatePayload | null>(null);
  const deviceVisit = useRef(0);
  const jobWindow = useRef(40), assetWindow = useRef(60);
  const issued = useRef(0), accepted = useRef(0);
  type ListQuery={jobOffset?:number;assetOffset?:number;assetSearch?:string;jobStatus?:string;assetKind?:string};
  const listQuery=useRef<ListQuery>({}),listQueryKey=useRef('{}'),acceptedQuery=useRef('');
  const desiredQuery:ListQuery={
    ...(tab==='queue'&&jobOffset?{jobOffset}:{}),...(tab==='queue'&&jobFilter!=='all'?{jobStatus:jobFilter}:{}),
    ...(tab==='assets'&&assetOffset?{assetOffset}:{}),...(tab==='assets'&&assetFilter!=='all'?{assetKind:assetFilter}:{}),
    ...(tab==='assets'&&assetSearch.trim()?{assetSearch:assetSearch.trim().slice(0,256)}:{})};
  const desiredQueryKey=JSON.stringify(desiredQuery);
  const pageVisit=useRef({query:desiredQueryKey,tab:visibleTab.current.revision,stamp:0});
  if(pageVisit.current.query!==desiredQueryKey || pageVisit.current.tab!==visibleTab.current.revision)
    pageVisit.current={query:desiredQueryKey,tab:visibleTab.current.revision,stamp:pageVisit.current.stamp+1};
  const [listFailure,setListFailure]=useState<{query:string;message:string}|null>(null);
  const listFailureMessage=listFailure?.query===desiredQueryKey?listFailure.message:undefined;
  const pageStatus = () => listFailureMessage ? (
    <div class="card empty-state" role="status">{listFailureMessage}{" "}
      <button class="btn sm" onClick={()=>void loadSnapshot()}>{lang==="en"?"Retry list":"重新读取列表"}</button>
    </div>
  ) : (
    <div class="card empty-state" role="status">{lang==="en"?"Reading the requested page…":"正在读取所选列表…"}</div>
  );
  const wantedQuery=useRef(desiredQueryKey);
  wantedQuery.current=desiredQueryKey;
  const pageReady=acceptedQuery.current===desiredQueryKey;
  const jobPageReady=pageReady && (state?.jobOffset ?? jobOffset)===jobOffset;
  const assetPageReady=pageReady && (state?.assetOffset ?? assetOffset)===assetOffset;
  const nextJobOffset=pageContinuation(jobPageReady,state?.jobNextOffset,state?.jobTotal,jobOffset,state?.jobs.length ?? 0,jobWindow.current);
  const nextAssetOffset=pageContinuation(assetPageReady,state?.assetNextOffset,state?.assetTotal,assetOffset,state?.assets.length ?? 0,assetWindow.current);
  const requestState = async (app:ReturnType<typeof createStudioApp>, wait = false, signal?:AbortSignal) => {
    const n=++issued.current, queryKey=listQueryKey.current;
    // A feed revision from another list cannot supply the first page of this
    // query. Reissue a snapshot instead of waiting for an unrelated change.
    const revision=acceptedQuery.current===queryKey ? telemetry.current?.revision : undefined;
    const fresh=()=>!signal?.aborted && appRef.current===app && n>=accepted.current &&
      queryKey===listQueryKey.current && queryKey===wantedQuery.current;
    const next=await callServerJson<StudioStatePayload>(app, "comfyui_ui_state", {
      jobLimit:jobWindow.current, assetLimit:assetWindow.current, includePreviews:true,...listQuery.current,
      ...(wait && revision ? {afterRevision:revision,watchMs:18000} : {}),
    },signal).catch((error:unknown)=>{
      if(fresh() && acceptedQuery.current!==queryKey)
        setListFailure({query:queryKey,message:error instanceof Error?error.message:String(error)});
      throw error;
    });
    if(!fresh())return;
    setListFailure(null);
    if(telemetry.current && studioEndpoint(telemetry.current)!==studioEndpoint(next)){
      deviceVisit.current++;editEpoch.current++;
      // Device-derived hints are not portable. Keep explicitly selected output
      // IDs, rather than silently expanding an existing draft to all outputs.
      setAvailableOutputs([]);setLiveChoicesState(null);
    }
    if(telemetry.current?.linkedLegacy && !next.linkedLegacy){
      scopeEpoch.current++;closeLightbox();setConfirmDelete(null);rerunLedger.current.clear();setDetailJob(null);applyAssetParams.current=null;retryIntent.current.clear();setFlowDetail(null);
      setSelectedWfId(null);setParamDraft({});attempt.current.clear();setTemplateReview(new Map());
      showImportDialog(false);setImportJsonText("");setImportName("");setImportCategory("");setImportTags("");setImportNotes("");
      setJobPage(firstPage);setAssetPage(firstPage);
    }
    acceptedQuery.current=queryKey;accepted.current=n;telemetry.current=next;setState(next);
    if(!languageTouched.current && next.settings?.language)setLang(next.settings.language);
  };
  const loadSnapshot = (): Promise<void> => {
    const app = appRef.current;
    if (!app) return Promise.resolve();
    if (snapshotFlight.current) return snapshotFlight.current;
    // A mutation (especially link/unlink) can invalidate which event stream was
    // being awaited. Never leave an old 18s wait in front of a fresh queue.
    resetWatch.current(false);
    const request = requestState(app).catch(err => {
      if (appRef.current === app) setStatusBanner(err?.message || String(err));
    }).finally(() => {
      if (snapshotFlight.current === request) {
        snapshotFlight.current = null;
        // A failed one-shot read must not leave the live watch suspended.
        if (appRef.current === app) resetWatch.current(true);
      }
    });
    snapshotFlight.current = request;
    return request;
  };

  useEffect(() => {
    const app = bridge;
    appRef.current = app;
    let closed = false, ready = false, timer: number | undefined, epoch = 0;
    let watch:AbortController|undefined;
    let failures=0;
    let watchError: string | undefined;
    const refresh = async () => {
      window.clearTimeout(timer);
      const tick = ++epoch;
      if (closed || !ready || document.hidden) {watch?.abort();return;}
      const revision=telemetry.current?.revision, started=Date.now();
      watch?.abort();const ac=watch=new AbortController();
      try {
        await requestState(app, !!revision, ac.signal);
        if(ac.signal.aborted || tick!==epoch) return;
        if(failures) {
          const resolvedWarning=watchError;
          setStatusBanner(value => value===resolvedWarning ? null : value);
          watchError=undefined;
        }
        failures=0;
      }
      catch(e) {
        if(ac.signal.aborted || closed)return;
        failures++;
        if(failures===1) { watchError=t(liveLang.current,"watchReconnecting"); setStatusBanner(watchError); }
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
      if (closed||!raw||typeof raw!=='object') return;
      const d=raw as Record<string,unknown>;
      if (typeof d.initialTab==='string' && ['queue','workflows','assets','settings'].includes(d.initialTab))setTab(d.initialTab as TabKey);
      if(typeof d.focusWorkflowId==='string'&&d.focusWorkflowId.length>0&&d.focusWorkflowId.length<=256)setSelectedWfId(d.focusWorkflowId);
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
      queuePeek.close();
      appRef.current = null;resetWatch.current=()=>{};
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('pagehide', retire);
    };
    const retire = () => { retireStudioApp(app); close(); };
    app.onteardown = async () => { retire(); return {}; };
    document.addEventListener('visibilitychange',refresh);
    window.addEventListener('pagehide',retire);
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
    if(desiredQueryKey===listQueryKey.current){
      // A rapid A -> B -> A can abort A's in-flight page read before the
      // debounce sends B. Its aborted cleanup won't restart the feed.
      if(!snapshotFlight.current)resetWatch.current(true);
      return;
    }
    const key=desiredQueryKey;
    const searchChanged=tab==='assets' && desiredQuery.assetSearch!==listQuery.current.assetSearch;
    const ac=new AbortController();
    const timer=window.setTimeout(()=>{
      const app=appRef.current;if(!app)return;
      listQuery.current=desiredQuery;listQueryKey.current=key;resetWatch.current(false);
      void requestState(app,false,ac.signal).catch(()=>{ /* requestState reports errors on the active page */ })
        .finally(()=>{if(appRef.current===app && listQueryKey.current===key && !ac.signal.aborted)resetWatch.current(true);});
    },searchChanged?180:0);
    return ()=>{clearTimeout(timer);ac.abort();};
  },[desiredQueryKey]);

  const listedWf = useMemo(
    // Default to the first workflow only before a target was chosen. A stale
    // selection or a host launch must never silently work on a different graph.
    () => (selectedWfId===null ? state?.workflows[0] : state?.workflows.find(w => w.id===selectedWfId)) || null,
    [state?.workflows, selectedWfId],
  );
  const missingWorkflow = !!state && selectedWfId!==null && !listedWf;
  const missingWorkflowMessage = lang==="en"
    ? "The selected workflow is not in the current catalog. Choose an available workflow before continuing."
    : "当前列表中没有所选工作流，请明确选择一个可用工作流。";

  const largeNative = !!listedWf && !listedWf.guarded && !!(listedWf.lazyDetails || listedWf.editorPaging);
  const legacyLarge = largeNative && legacyLargeEditor?.id===listedWf?.id && legacyLargeEditor?.revision===listedWf?.updatedAt;
  const pagedWorkflow = largeNative && !legacyLarge;
  const detailMatches = !!listedWf && !!flowDetail && flowDetail.id===listedWf.id && flowDetail.updatedAt===listedWf.updatedAt;
  const selectedWf = (listedWf?.guarded || legacyLarge) && detailMatches ? flowDetail : listedWf;
  useEffect(()=>{
    if(!appRef.current || !listedWf || !(listedWf.guarded || legacyLarge) || tab!=='workflows')return;
    const ac=new AbortController();
    void callServerJson<UiWorkflowSummary>(appRef.current,'comfyui_get_workflow',{workflowId:listedWf.id,...(legacyLarge?{includeOutputNodes:true}:{})},ac.signal)
      .then(w=>{
        if(!ac.signal.aborted && w.id===listedWf.id){
          setFlowDetail({...listedWf,...w,detailUpdatedAt:workflowRevision(w.updatedAt)});
        }
      })
      .catch(e=>{if(!ac.signal.aborted)setStatusBanner(String(e));});
    return()=>ac.abort();
  },[listedWf?.id,listedWf?.updatedAt,listedWf?.guarded,legacyLarge,tab]);

  useLayoutEffect(() => {
    setOutputNodes([]); setClearOutputsConfirm(false);setAvailableOutputs([]); setStartPaused(false); setSeedStrategy(""); setSeedKey(""); setBatchCount(1);
    setFrontPriority(false); setWfTopology(null); setLiveChoicesState(null); setAdvOverrides({}); setAdvKey(""); setAdvVal(""); setWfConfirmDelete(null); setWfConfirmPush(null);
  }, [listedWf?.id,listedWf?.updatedAt]);

  // The catalog can render a summary before the detail tool returns. A tab
  // transition must not expose inputs from the previous flow or accept a run
  // with an empty/default override set while archived values are hydrating.
  const detailsPending=(!!listedWf?.guarded || legacyLarge) && !detailMatches;
  const formIdentity=selectedWf && !detailsPending ? JSON.stringify([selectedWf.id,selectedWf.updatedAt,assetParamEpoch,pagedWorkflow]) : '';
  const skillEditor = useWorkflowSkillEditor(tab === "workflows" && formIdentity
    ? JSON.stringify([formIdentity, visibleTab.current.revision, scopeEpoch.current, !!selectedWf?.guarded])
    : "", appRef, setStatusBanner, {
      saved: path => lang === "en" ? "Workflow Skill updated: " + path : "工作流资料已更新：" + path,
      missingReadback: lang === "en" ? "The service did not confirm the Skill file result." : "服务未确认 Skill 文件操作结果。",
    });
  const skillDraft = skillEditor.draft;
  const selectedWorkflowRef = useRef<string | undefined>();
  selectedWorkflowRef.current = selectedWf?.id;
  const workflowVisit = useRef<WorkflowVisit>({});
  // A→B→A is a new visit, not the editor that started the original request.
  // Keep the per-workflow submission ledger across visits but fence UI effects.
  if(workflowVisit.current.id!==selectedWf?.id || workflowVisit.current.revision!==selectedWf?.updatedAt)
    workflowVisit.current={id:selectedWf?.id,revision:selectedWf?.updatedAt};
  const showWorkflowFeedback = (id: string) => selectedWorkflowRef.current === id;
  const noteTemplateReview = (workflowId:string, prior:string) => {
    setTemplateReview(map=>map.get(workflowId)===prior ? map : new Map(map).set(workflowId,prior));
    const old=retryIntent.current.get(workflowId);
    if(old?.workflowRevision===prior){
      // A user may have allowed a same-key retry before this edit was known.
      // Put the key back in read-only lookup instead of losing that handle.
      retryIntent.current.delete(workflowId);
      if(!attempt.current.has(workflowId)) updateAttempt(workflowId,{...old,stage:"unknown"});
    }
  };
  const priorTemplate = useRef<{ id: string; revision: string }>();
  useEffect(()=>{
    const revision=!listedWf?.guarded && workflowRevision(listedWf?.updatedAt);
    const previous=priorTemplate.current;
    if(!listedWf || !revision){priorTemplate.current=undefined;return;}
    if(previous?.id===listedWf.id && previous.revision!==revision)noteTemplateReview(listedWf.id,previous.revision);
    priorTemplate.current={id:listedWf.id,revision};
  },[listedWf?.id,listedWf?.updatedAt,listedWf?.guarded]);
  const reviewRevision=selectedWf && templateReview.get(selectedWf.id);
  const staleTemplate=!!reviewRevision && selectedWf?.updatedAt===reviewRevision;
  const pagedRevision=pagedWorkflow && listedWf?.editorPaging ? workflowRevision(listedWf.updatedAt) : undefined;
  const editor=useWorkflowEditor(appRef.current,pagedRevision && listedWf
    ? {id:listedWf.id,revision:pagedRevision,scope:scopeEpoch.current} : undefined,
    tab==="workflows" && !staleTemplate,deviceVisit.current,(id,prior)=>{noteTemplateReview(id,prior);void loadSnapshot();});
  const formReady=!!formIdentity && draftIdentity===formIdentity && (!pagedWorkflow || !!editor.page);
  const archivePending=!!pagedWorkflow && !!selectedWf && applyAssetParams.current?.id===selectedWf.id;
  const archiveBlocked=archivePending || archiveGap?.form===formIdentity;
  const warnUnmatchedArchive = (count:number) => setArchiveGap({form:formIdentity,message:lang==="en"
    ? `${count} archived values could not be matched exactly. They have not been applied.`
    : `${count} 个归档参数未能与当前模板精确匹配，未套用。`});
  const staleUpload = (key:string) => {
    const uploadedVisit = mediaDeviceVisits.current.get(key);
    return uploadedVisit!==undefined && uploadedVisit!==deviceVisit.current;
  };
  const hasStaleUpload = () => [...mediaDeviceVisits.current.keys()].some(staleUpload);
  const staleUploadHint = lang === "en"
    ? "An uploaded input belongs to an earlier ComfyUI device visit. Choose a file again, edit the input, or restore its saved value."
    : "有上传输入属于之前的 ComfyUI 设备。请重新选文件、编辑输入或恢复保存值。";
  const editingBlocked=savingDefaults || archiveBlocked || clearOutputsConfirm || hasStaleUpload() ||
    pagedWorkflow && !!editor.window && (editor.windowLoading || !!editor.windowError ||
      editor.window.kind==="outputs" && editor.outputs?.catalogState==="unavailable");
  const unresolved = selectedWf && attempt.current.get(selectedWf.id);
  const uncertain = unresolved && unresolved.stage !== "sending" ? unresolved.key : "";
  useLayoutEffect(() => {
    // A tab or editor change can happen while a file is being read, an RPC is
    // queued or the device has it. Never apply that old intent to the next visit.
    for (const key of uploading.current.keys()) retireUpload(key);
  }, [tab, formIdentity, scopeEpoch.current]);
  useLayoutEffect(() => {
    if (!selectedWf || !formIdentity) {setDraftIdentity('');return;}
    uploadEpoch.current++;editEpoch.current++;setUploadBlocks({});mediaDeviceVisits.current.clear();
    editedSpecs.current.clear();manuallyEdited.current.clear();setEditorValues(new Map());setArchiveGap(null);
    const draft: Record<string, unknown> = Object.create(null);
    for (const p of pagedWorkflow ? [] : selectedWf.params) {
      draft[p.key] = p.currentValue ?? p.defaultValue ?? "";
    }
    const restore=applyAssetParams.current;
    if(!pagedWorkflow && restore?.id===selectedWf.id){
      for(const p of selectedWf.params)if(Object.hasOwn(restore.values,p.key) && archivedValueFits(p,restore.values[p.key],selectedWf.guarded)){
        draft[p.key]=restore.values[p.key];editedSpecs.current.set(p.key,p);
      }
      applyAssetParams.current=null;
      const omitted=Object.keys(restore.values).length-editedSpecs.current.size;
      if(omitted>0)warnUnmatchedArchive(omitted);
    }
    setParamDraft(draft);setDraftIdentity(formIdentity);
  }, [formIdentity]);

  useEffect(()=>{
    const restore=applyAssetParams.current,w=selectedWf;
    if(!pagedWorkflow || !editor.page || !editor.identity || !w || restore?.id!==w.id || draftIdentity!==formIdentity ||
      tab!=="workflows" || staleTemplate)return;
    const abort=new AbortController();
    const entries=Object.entries(restore.values);
    const keys=entries.filter(([key,value])=>key.length>0 && key.length<=256 &&
      (typeof value==="string" || typeof value==="boolean" || typeof value==="number" && Number.isFinite(value)))
      .map(([key])=>key).slice(0,32);
    const valid = new Map<string,EditorParameter>();
    void (async()=>{
      for(let offset=0;offset<keys.length;offset+=16){
        const exactKeys=keys.slice(offset,offset+16);
        const response=await editor.read({kind:"parameters",exactKeys,offset:0,limit:16},abort.signal);
        for(const parameter of response.parameterPage?.items??[]){
          if(exactKeys.includes(parameter.key) && archivedValueFits(parameter,restore.values[parameter.key]))valid.set(parameter.key,parameter);
        }
      }
      if(abort.signal.aborted || !editor.current() || applyAssetParams.current!==restore)return;
      const edits = entries.filter(([key])=>valid.has(key));
      for(const [key] of edits)editedSpecs.current.set(key,valid.get(key)!);
      applyAssetParams.current=null;
      setParamDraft(value=>({...value,...Object.fromEntries(edits)}));
      if(edits.length<entries.length)warnUnmatchedArchive(entries.length-edits.length);
    })().catch(error=>{
      if(abort.signal.aborted || !editor.current() || applyAssetParams.current!==restore)return;
      applyAssetParams.current=null;
      setArchiveGap({form:formIdentity,message:(lang==="en"?"Could not verify the archived values. None were applied. ":"未能核对归档参数，未套用。 ")+String(error)});
    });
    return()=>abort.abort();
  },[editor.identity,!!editor.page,formIdentity,draftIdentity,tab,staleTemplate]);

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

  const thumbnailVisit = tab === "assets" && assetPageReady ? String(pageVisit.current.stamp) : "";
  const thumbnailFor = useArchiveThumbnails(appRef.current,thumbnailVisit,scopeEpoch.current,
    thumbnailVisit ? filteredAssets.filter(asset=>asset.kind==="image").map(asset=>({
      id:asset.id,jobId:asset.jobId,identity:archiveIdentity(asset),
    })) : [],
  );

  const runJobAction = async (
    action:
      | "cancel"
      | "retry"
      | "clear_pending_queue"
      | "clear_history"
      | "interrupt_current"
      | "delete_asset"
      | "open_dir"
      | "clear_logs",
    extraArgs: Record<string, unknown> = {},
    isCurrent: () => boolean = () => true,
  ) => {
    const app=appRef.current, scope=scopeEpoch.current;
    if (!app) return;
    const isOperator = (candidate: typeof action): candidate is OperatorAction =>
      candidate==="cancel" || candidate==="clear_pending_queue" || candidate==="interrupt_current" || candidate==="clear_history";
    const fresh=()=>appRef.current===app && scope===scopeEpoch.current;
    const beforeDispatch=()=>{
      if (!fresh() || !isCurrent()) throw Error(lang==="en"
        ? "The original target is no longer displayed. No request was sent."
        : "原目标已不在当前视图；未发送控制请求。");
    };
    try {
      const result=await callServerJson<unknown>(app, "comfyui_ui_job_action", { action, ...extraArgs }, undefined, beforeDispatch).catch((error:unknown)=>{
        if(isOperator(action) && error instanceof ServerToolError && controlReceipt(error.data))return error.data;
        throw error;
      });
      if(!fresh())return;
      await loadSnapshot();
      if(fresh() && isOperator(action)){
        const readback=controlReadback(action,result,lang,typeof extraArgs.jobId==="string"?extraArgs.jobId:undefined);
        if(readback)setStatusBanner(readback.message);
      }
    } catch (err: any) {
      if(fresh())setStatusBanner(err?.message || String(err));
    }
  };

  const queueJobCurrent = (target: QueueJobTarget) => {
    if (visibleTab.current.tab !== "queue" || target.page !== pageVisit.current.stamp ||
      target.scope !== scopeEpoch.current || target.device !== deviceVisit.current ||
      acceptedQuery.current !== wantedQuery.current) return false;
    const matches = telemetry.current?.jobs.filter(job => job.id === target.id);
    return matches?.length === 1 && queueJobIdentity(matches[0]) === target.identity;
  };
  useLayoutEffect(() => {
    if (externalCancel && !queueJobCurrent(externalCancel)) setExternalCancel(null);
    if (notifyApproval && !currentSettingsApproval(notifyApproval)) setNotifyApproval(undefined);
  });
  const cancelQueueJob = async (target: QueueJobTarget, external: boolean) => {
    if (!queueJobCurrent(target) || cancelingJobs.current.has(target.id)) return;
    if (external && (!externalCancel || externalCancel.id !== target.id || !queueJobCurrent(externalCancel))) {
      setExternalCancel(target);
      return;
    }
    setExternalCancel(null);
    cancelingJobs.current.add(target.id);
    try {
      await runJobAction("cancel", {jobId:target.id, ...(external ? {confirm:true} : {})},
        () => queueJobCurrent(target));
    } finally {
      cancelingJobs.current.delete(target.id);
    }
  };
  const archiveTargetCurrent = (target: ArchiveTarget) => {
    if (visibleTab.current.tab !== "assets" || target.visit !== pageVisit.current.stamp ||
      target.scope !== scopeEpoch.current || acceptedQuery.current !== wantedQuery.current) return false;
    const matches = telemetry.current?.assets.filter(asset => asset.id === target.id);
    return matches?.length === 1 && archiveIdentity(matches[0]) === target.identity;
  };
  useLayoutEffect(() => {
    if (confirmDelete && !archiveTargetCurrent(confirmDelete)) setConfirmDelete(null);
  });

  const memoryLock = useRef(false);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const runMemoryControl = async (action: "free_memory" | "free_memory_only") => {
    const app=appRef.current, endpoint=studioEndpoint(telemetry.current);
    const visit=deviceVisit.current, scope=scopeEpoch.current;
    if(!app || !endpoint || memoryLock.current)return;
    const sameScope=()=>appRef.current===app && scopeEpoch.current===scope;
    const current=()=>sameScope() && visit===deviceVisit.current && studioEndpoint(telemetry.current)===endpoint;
    const message=(zh:string,en:string)=>lang==="en"?en:zh;
    const unknown=()=>message("未核实所选设备的内存操作响应；请先核对原设备。",
      "No memory control response was verified for the selected device. Check the original device first.");
    memoryLock.current=true;setMemoryBusy(true);setStatusBanner(null);
    try{
      const result=await callServerJson<{ok?:boolean;action?:string;comfyUrl?:string;receipt?:{requestStatus?:string}}>(
        app,"comfyui_ui_job_action",{action,expectedComfyUrl:endpoint},undefined,()=>{
          if(!current())throw Error(message("原设备已切换；未发送内存操作请求。",
            "The original device has changed. No memory control request was sent."));
        });
      if(!sameScope())return;
      if(!current() || result.ok!==true || result.action!==action || result.comfyUrl!==endpoint ||
        result.receipt?.requestStatus!=="acknowledged"){
        setStatusBanner(unknown());return;
      }
      setStatusBanner(message("ComfyUI 已响应内存操作请求；未验证显存或内存实际释放。",
        "ComfyUI acknowledged the memory request. Actual VRAM or RAM release was not verified."));
    }catch(error){
      if(sameScope())setStatusBanner(error instanceof Error?error.message:String(error));
    }finally{
      if(sameScope())void loadSnapshot();
      memoryLock.current=false;setMemoryBusy(false);
    }
  };

  const runAutoDetect = async () => {
    const app = appRef.current;
    if (!app) return;
    try {
      const r = await callServerJson<{ selected?: { url: string } }>(app, "comfyui_ui_settings_action", { action:"auto_detect" });
      if (appRef.current !== app) return;
      if (!r.selected) setStatusBanner(t(lang, "noComfyDetected"));
      await loadSnapshot();
    } catch (error) {
      if (appRef.current === app) setStatusBanner(error instanceof Error ? error.message : String(error));
    }
  };

  const reconnectLock = useRef(false);
  const [reconnectingDevice,setReconnectingDevice] = useState(false);
  const reconnectDevice = async () => {
    const app = appRef.current, endpoint = studioEndpoint(telemetry.current);
    const navigation = visibleTab.current.revision, scope = scopeEpoch.current, device = deviceVisit.current;
    if (!app || !endpoint || visibleTab.current.tab!=="settings" || reconnectLock.current) return;
    const sameScope = () => appRef.current===app && scope===scopeEpoch.current;
    const current = () => sameScope() && visibleTab.current.tab==="settings" &&
      navigation===visibleTab.current.revision && device===deviceVisit.current &&
      endpoint===studioEndpoint(telemetry.current);
    const message = (zh:string,en:string) => lang==="en" ? en : zh;
    let dispatched = false;
    reconnectLock.current=true;
    setReconnectingDevice(true);
    try {
      const result = await callServerJson<{ok?:boolean;action?:string;reconnectRequested?:boolean;comfyUrl?:string}>(
        app,"comfyui_ui_settings_action",{action:"reconnect_ws",expectedComfyUrl:endpoint},undefined,()=>{
          if(!current())throw Error("The original WebSocket reconnect intent has retired.");
          dispatched=true;
        });
      if(current()){
        if(result.ok!==true || result.action!=="reconnect_ws" || result.reconnectRequested!==true ||
          result.comfyUrl!==endpoint)
          throw Error(message("未核实原设备是否收到重连请求；请查看连接状态。",
            "No reconnect request was verified for the original device. Check connection status."));
        setStatusBanner(message("已请求原设备 WebSocket 重连；尚未核实连接已建立。",
          "WebSocket reconnect was requested for the original device. Connection is not yet verified."));
      }
    }catch(error){
      if(current())setStatusBanner(error instanceof Error ? error.message : String(error));
    }finally{
      if(dispatched && sameScope())void loadSnapshot();
      reconnectLock.current=false;
      setReconnectingDevice(false);
    }
  };

  useLayoutEffect(() => {
    pendingRechecks.current.forEach((request,id) => {
      if (request.sameView()) return;
      request.abort.abort();
      pendingRechecks.current.delete(id);
    });
  });
  const recheckResult = async (jobId: string, exactTarget:()=>boolean) => {
    const app = appRef.current, navigation=visibleTab.current.revision, page=pageVisit.current.stamp;
    const scope=scopeEpoch.current, device=deviceVisit.current, linked=!!telemetry.current?.linkedLegacy;
    const sameView = () => appRef.current===app && visibleTab.current.tab==="queue" && navigation===visibleTab.current.revision &&
      page===pageVisit.current.stamp && scope===scopeEpoch.current && device===deviceVisit.current && linked===!!telemetry.current?.linkedLegacy;
    if (!app || !sameView() || !exactTarget() || pendingRechecks.current.has(jobId)) return;
    const request = {abort:new AbortController(),sameView};
    pendingRechecks.current.set(jobId, request);
    try {
      const result = await callServerJson<{job: ComfyJob; readback?:unknown}>(app, "comfyui_get_job", {jobId, reconcile: true},
        request.abort.signal, () => {
          if (!sameView() || !exactTarget()) throw Error(lang === "en"
            ? "The original job is no longer displayed. No recheck was sent."
            : "原任务已不在当前视图；未发出核对请求。");
        });
      if (!sameView()) return;
      if (result.job?.id !== jobId) throw Error("Unexpected job ID");
      setStatusBanner(jobReadbackFeedback(result.readback, result.job, false, lang));
      await loadSnapshot();
    } catch(e) { if(sameView() && !request.abort.signal.aborted)setStatusBanner(e instanceof Error ? e.message : String(e)); }
    finally { if (pendingRechecks.current.get(jobId)===request) pendingRechecks.current.delete(jobId); }
  };

  const queueImageCurrent = (approval: QueueImageApproval) => {
    if (!queueJobCurrent(approval.job)) return false;
    const job = telemetry.current?.jobs.find(item => item.id === approval.job.id);
    if (job?.status !== "completed" || !Array.isArray(job.outputs)) return false;
    let found = false;
    for (const row of job.outputs) {
      const output = queueImageTarget(row);
      if (output?.outputId !== approval.outputId) continue;
      if (found || output.displayId !== approval.displayId || output.filename !== approval.filename) return false;
      found = true;
    }
    return found;
  };
  useLayoutEffect(() => {
    if (attachJob && !queueImageCurrent(attachJob)) setAttachJob(null);
    const flight = queueAttachmentFlight.current;
    if (flight && !queueImageCurrent(flight.approval)) flight.abort.abort();
  });

  const handleSendJobToAgent = async (
    job: Pick<ComfyJob,'id'> & Partial<Pick<ComfyJob,'status'>>,
    image?: {selectedOutput: string} | {queue: QueueImageApproval},
    target?: QueueJobTarget,
  ) => {
    if (!appRef.current) return;
    if(!/^[a-zA-Z0-9._:-]{1,128}$/.test(job.id))return;
    const queue = image && "queue" in image ? image.queue : undefined;
    const selectedOutput = image && "selectedOutput" in image ? image.selectedOutput : undefined;
    if (queue && (queue.job.id !== job.id || !queueImageCurrent(queue))) return;
    if (target && (target.id !== job.id || !queueJobCurrent(target))) return;
    // Approval in the lightbox is for the bytes that were shown, not a
    // newly read file which might now contain different image content.
    const selected = selectedOutput ? currentBlob.current : null;
    if (selectedOutput && (!selected || selected.assetId!==selectedOutput ||
      selected.blob.size>MAX_CHAT_IMAGE || !selected.blob.type.startsWith('image/'))) return;
    if(sending.current)return;sending.current=true;setAttachJob(null);
    const app=appRef.current;
    const scope=scopeEpoch.current, navigation=visibleTab.current.revision;
    const previewCurrent = selectedOutput && lightboxAsset ? lightboxTargetCurrent(lightboxAsset) : undefined;
    const controller = queue || selectedOutput ? new AbortController() : undefined;
    if (queue && controller) queueAttachmentFlight.current = {approval:queue, abort:controller};
    if (selectedOutput) previewAttachmentFlight.current = controller;
    const permitted=()=>appRef.current===app && scopeEpoch.current===scope &&
      navigation===visibleTab.current.revision && !controller?.signal.aborted && (!target || queueJobCurrent(target)) && (!queue || queueImageCurrent(queue)) &&
      (!selectedOutput || previewCurrent?.() === true && lightboxIdentity.current===selectedOutput && currentBlob.current===selected);
    const useNew = !supportsCurrentChatMessage;
    try {
      // An output can exist even when later workflow steps fail or are
      // interrupted. The asset itself does not prove the parent job succeeded.
      const subject='ComfyUI 任务 '+job.id+(job.status==='completed'?' 已完成。':
        job.status==='failed'?' 运行失败；附件是已取得的部分输出。':
        job.status==='canceled'?' 已取消；附件是已取得的部分输出。':' 附带了一项输出；请核对任务状态。');
      let text=subject+'请在原 Studio 中查看结果，不要重复生成。';
      try {
        const r=await callServerJson<{receipt?:string}>(app,'comfyui_create_receipt',{jobId:job.id},controller?.signal,()=>{
          if(!permitted())throw Error("The selected job is no longer displayed.");
        });
        if(/^[a-f0-9]{48}$/.test(r.receipt||''))text=subject+'可用 comfyui_read_completion 查看这个任务的只读回执：'+r.receipt+'。不要重复生成。';
      }catch{/* Older host: send the informational ID only, not filesystem paths or a write capability. */}
      if(!permitted())return;
      const content:any[]=[{type:'text',text}];
      if(image){
        if(useNew || !app.getHostCapabilities()?.message?.image)throw Error('当前对话不支持附图。');
        const blob=selected?.blob ?? (queue && await readBlob(app,job.id,queue.outputId,controller?.signal,{cap:MAX_CHAT_IMAGE}));
        if(!blob)throw Error('此任务没有可发送的图片。');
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
      if (res?.isError && permitted()) {
        setStatusBanner("宿主拒绝了消息发送（请先复制文件路径或在对话中引用任务 ID）。");
      }
    } catch (err: any) {
      if(permitted())setStatusBanner(`无法发送消息：${err?.message || err}`);
    }finally{
      if (queueAttachmentFlight.current?.abort === controller) queueAttachmentFlight.current = undefined;
      if (previewAttachmentFlight.current === controller) previewAttachmentFlight.current = undefined;
      sending.current=false;
    }
  };

  const handleOpenFileInAntigravity = async (jobId: string, outputId: string, targetCurrent:()=>boolean) => {
    const app=appRef.current, scope=scopeEpoch.current, navigation=visibleTab.current.revision;
    const permitted=()=>appRef.current===app && scopeEpoch.current===scope && navigation===visibleTab.current.revision && targetCurrent();
    if (!app || !permitted()) return;
    try {
      // The cached path is display metadata, not authorization to open it.
      const {path}=await callServerJson<{path?:string}>(app,"comfyui_output_path",{jobId,outputId,openDirectory:false},
        undefined,()=>{if(!permitted())throw Error("The selected output is no longer displayed.");});
      if(!permitted())return;
      const uri=typeof path==="string" ? toFileUri(path) : undefined;
      if(!uri)throw Error(lang==="en"?"No authorized output path was returned.":"服务未返回已授权的输出路径。");
      await (app as any).request({
        method: "com.google.antigravity/toggle-aux-pane",
        params: {
          tabType: "fileView",
          uri,
        },
      },z.object({}).passthrough());
    } catch(error) {
      if(permitted())setStatusBanner(error instanceof Error?error.message:String(error));
    }
  };

  type ImportRequest =
    | { action:"import_json"; name:string; jsonText:string; category?:string; tags?:string[]; description?:string }
    | { action:"import_zip"; zipBase64:string };
  const importLimit = () => new Error(lang === "en"
    ? "This workflow is too large for a Studio request after encoding; nothing was imported."
    : "编码后的工作流超出 Studio 请求大小；未导入。");
  const importWorkflow = async (prepare:()=>ImportRequest|Promise<ImportRequest>, fromDialog=false) => {
    const app=appRef.current, scope=scopeEpoch.current, navigation=visibleTab.current.revision;
    const editorVisit=workflowVisit.current, dialog=importDialogVisit.current;
    if (!app || importLock.current || visibleTab.current.tab!=="workflows" || fromDialog && !importModalOpen) return;
    const sameScope=()=>appRef.current===app && scope===scopeEpoch.current;
    const current=()=>sameScope() && visibleTab.current.revision===navigation && workflowVisit.current===editorVisit &&
      (!fromDialog || importDialogVisit.current===dialog);
    // JSON and ZIP imports are not idempotent. A second in-flight import can
    // create a second saved template under a newly allocated ID.
    importLock.current=true;setImporting(true);
    let dispatched=false;
    try {
      const args=await prepare();
      if (!current()) return;
      // JSON text becomes a quoted string inside the request. A file fitting
      // the raw selection limit can still double in size after escaping.
      if (args.action === "import_json") {
        if (args.jsonText.length > STUDIO_REQUEST_PAYLOAD_BUDGET) throw importLimit();
        const payload = JSON.stringify({...args,overwrite:false});
        if (payload.length > STUDIO_REQUEST_PAYLOAD_BUDGET ||
          (payload.length > STUDIO_REQUEST_PAYLOAD_BUDGET / 3 &&
           new TextEncoder().encode(payload).length > STUDIO_REQUEST_PAYLOAD_BUDGET)) throw importLimit();
      }
      const res=await callServerJson<{ok?:boolean;workflow?:{id?:string}}>(
        app,"comfyui_ui_workflow_action",{...args,overwrite:false},undefined,()=>{
          if(!current())throw Error("Workflow import view retired.");
          dispatched=true;
        },
      );
      if (!sameScope()) return;
      const id=res.workflow?.id;
      if(res.ok===false || typeof id!=="string" || !id.trim() || id.length>256)
        throw Error(lang==="en"?"The service did not confirm a workflow ID.":"服务未确认导入的工作流编号。");
      if (current()) {
        if (fromDialog) {
          showImportDialog(false);
          setImportJsonText("");
          setImportName("");setImportCategory("");setImportTags("");setImportNotes("");
        }
        setSelectedWfId(id);
      }
      await loadSnapshot();
    } catch (error) {
      if(current()) {
        const message=error instanceof Error?error.message:String(error);
        setStatusBanner(dispatched ? message+" "+(lang==="en"
          ?"Check the workflow library before importing again."
          :"请先检查工作流库，再决定是否重新导入。") : message);
      }
      if(dispatched && sameScope())await loadSnapshot();
    } finally {importLock.current=false;setImporting(false);}
  };

  const handleImportJson = () => {
    if (!importJsonText.trim()) return;
    return importWorkflow(()=>({
      action:"import_json", name:importName.trim()||"Imported Workflow",
      jsonText:importJsonText,category:importCategory.trim()||undefined,
      tags:[...new Set(importTags.split(/[,，]/).map(x=>x.trim()).filter(Boolean))].slice(0,24),
      description:importNotes.trim()||undefined,
    }),true);
  };

  const handleSyncFromComfy = async () => {
    const app=appRef.current, endpoint=studioEndpoint(telemetry.current);
    if (!app || !endpoint || syncLock.current || visibleTab.current.tab!=="workflows") return;
    const scope=scopeEpoch.current,visit=deviceVisit.current,navigation=visibleTab.current.revision;
    const sameView=()=>appRef.current===app && scope===scopeEpoch.current;
    const current=()=>sameView() && visit===deviceVisit.current && navigation===visibleTab.current.revision;
    syncLock.current=true;setSyncingComfy(true);
    try {
      const res = await callServerJson<{ comfyUrl?:string; found: number; importedCount: number; failed?: string[]; interrupted?: boolean }>(
        app,
        "comfyui_ui_workflow_action",
        { action: "sync_all_comfy_userdata",expectedComfyUrl:endpoint },
        undefined,()=>{if(!current())throw Error("Workflow sync view retired.");},
      );
      if (!current()) { if(sameView())await loadSnapshot();return; }
      if (res.comfyUrl!==endpoint || !Number.isSafeInteger(res.found) || !Number.isSafeInteger(res.importedCount) ||
        res.importedCount<0 || res.found<res.importedCount)
        throw Error(lang==='en'?"The sync reply did not confirm the original device and import totals. Check the workflow library before retrying."
          :"同步回执未确认原设备和导入数。请先检查工作流库，再决定是否重试。");
      const summary = lang === "en"
        ? `Imported ${res.importedCount} of ${res.found} ComfyUI workflows.`
        : `已导入 ${res.importedCount} 个工作流，共发现 ${res.found} 个 ComfyUI 文件。`;
      const failed = res.failed?.length ?? 0;
      setStatusBanner(summary + (failed ? (lang === "en" ? ` ${failed} could not be imported.` : ` ${failed} 个文件导入失败。`) : "")
        + (res.interrupted ? (lang === "en" ? " Device changed during sync." : " 同步期间已切换设备。") : ""));
      await loadSnapshot();
    } catch (err: any) {
      if(current())setStatusBanner(err?.message || String(err));
    } finally {syncLock.current=false;setSyncingComfy(false);}
  };

  const mediaRead=useRef<AbortController|null>(null), currentBlob=useRef<{assetId:string;blob:Blob}|null>(null);
  const [decodedPreview,setDecodedPreview]=useState<string|null>(null);
  const mayAttachPreview=!!lightboxDataUrl && decodedPreview===lightboxDataUrl &&
    currentBlob.current?.assetId===lightboxAsset?.id && !!currentBlob.current &&
    currentBlob.current.blob.size<=MAX_CHAT_IMAGE && currentBlob.current.blob.type.startsWith("image/");
  useEffect(()=>()=>{if(lightboxDataUrl?.startsWith('blob:'))URL.revokeObjectURL(lightboxDataUrl);},[lightboxDataUrl]);
  const handleFileImport = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value="";
    if (!file) return;
    await importWorkflow(async()=>{
      if(!file.size || file.size>12*1024*1024)throw Error("文件为空或超过 12 MiB。");
      if(file.name.toLowerCase().endsWith(".zip")) {
        const overhead = JSON.stringify({action:"import_zip",zipBase64:"",overwrite:false}).length;
        if (4 * Math.ceil(file.size / 3) + overhead > STUDIO_REQUEST_PAYLOAD_BUDGET) throw importLimit();
        return { action:"import_zip",zipBase64:toBase64(new Uint8Array(await file.arrayBuffer())) };
      }
      return {action:"import_json",name:file.name.replace(/\.json$/i,""),jsonText:await file.text()};
    });
  };

  const setFieldValue = (p:WorkflowParamSpec,value:unknown,uploaded=false) => {
    if (!uploaded) {
      manuallyEdited.current.add(p.key);
      mediaDeviceVisits.current.delete(p.key);
    }
    if (!uploaded && (uploading.current.has(p.key) || uploadBlocks[p.key])) {
      retireUpload(p.key);
      editEpoch.current++;
    }
    editedSpecs.current.set(p.key,p);
    setParamDraft(d=>({...d,[p.key]:value}));
  };
  const fieldValue = (p:WorkflowParamSpec) => Object.hasOwn(paramDraft,p.key)
    ? paramDraft[p.key] : p.currentValue ?? p.defaultValue ?? "";
  const resetFieldValue = (p:WorkflowParamSpec) => {
    editedSpecs.current.delete(p.key);
    manuallyEdited.current.delete(p.key);
    mediaDeviceVisits.current.delete(p.key);
    if(!pagedWorkflow){setParamDraft(d=>({...d,[p.key]:p.currentValue??p.defaultValue}));return;}
    setParamDraft(d=>Object.fromEntries(Object.entries(d).filter(([key])=>key!==p.key)));
  };
  const readExactFieldValue = async (p:EditorParameter) => {
    try{
      const result=await editor.read({kind:"value",key:p.key});
      if(result.value?.key!==p.key)throw Error("未取得此参数的精确值。");
      const value=result.value;
      const changed:EditorParameter={...p,...result.parameter,
        currentValue:value.currentValue,defaultValue:value.defaultValue,omittedValues:value.omittedValues};
      if(editor.current()){
        setEditorValues(old=>new Map([...Array.from(old).filter(([key])=>key!==p.key).slice(-7),[p.key,changed]]));
        if(value.omittedValues?.includes("currentValue") && value.currentValue===undefined)
          setStatusBanner(lang==="en"?"The saved value exceeds the readback bound. It remains unchanged.":"保存值超出读取上限，仍保留原值。");
      }
    }catch(error){if(editor.current())setStatusBanner(error instanceof Error?error.message:String(error));}
  };
  const handleMediaParamUpload = async (parameter:WorkflowParamSpec, e: Event) => {
    const paramKey=parameter.key;
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    const app=appRef.current, workflowId=selectedWf?.id, scope=scopeEpoch.current;
    const navigation=visibleTab.current.revision;
    if (!file || !app || !workflowId || visibleTab.current.tab!=="workflows") return;
    const endpoint=selectedWf?.guarded ? undefined : studioEndpoint(telemetry.current);
    const visit=deviceVisit.current;
    const op=uploadEpoch.current, token=new AbortController();
    uploading.current.get(paramKey)?.abort();
    uploading.current.set(paramKey,token);
    const fresh=()=>appRef.current===app && scopeEpoch.current===scope && navigation===visibleTab.current.revision &&
      selectedWorkflowRef.current===workflowId && op===uploadEpoch.current && uploading.current.get(paramKey)===token;
    const checkUploadTarget=()=>{
      if(!fresh())throw Error("工作流或所选文件已切换；未上传旧文件。");
      if(endpoint && (visit!==deviceVisit.current || endpoint!==studioEndpoint(telemetry.current)))
        throw Error("已切换 ComfyUI 设备；未上传文件。请重新选择文件。");
    };
    setUploadBlocks(prev=>({...prev,[paramKey]:'正在上传…'}));editEpoch.current++;
    try {
      if (!selectedWf?.guarded && !endpoint) throw Error("未取得可核实的目标设备；未上传文件。");
      const {maxBytes,maxMiB}=studioMediaUploadLimit(!!selectedWf?.guarded);
      if(!file.size||file.size>maxBytes)throw Error(lang==="en"
        ? `Choose a non-empty file of at most ${maxMiB} MiB. The file was not uploaded.`
        : `请选择非空且不超过 ${maxMiB} MiB 的文件；未上传。`);
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!fresh()) return;
      checkUploadTarget();
      const res = await callServerJson<{ ok?: boolean; comfyUrl?: string; comfyRef?: string }>(
        app,
        "comfyui_ui_workflow_action",
        {
          action: "upload_media",
          filename: file.name,
          workflowId,
          ...(endpoint ? {expectedComfyUrl:endpoint} : {}),
          mediaBase64: toBase64(bytes),
        },
        token.signal,checkUploadTarget,
      );
      if(!fresh())return;
      if (endpoint && visit!==deviceVisit.current) throw Error("上传期间已切换 ComfyUI 设备；未将上传结果填入当前工作流。");
      if (res.ok!==true || typeof res.comfyRef!=="string" || !res.comfyRef.trim() || endpoint && res.comfyUrl!==endpoint)
        throw Error(lang==="en"
          ? "The service did not verify the upload on the selected ComfyUI device. No draft value was applied."
          : "未核实所选 ComfyUI 设备的上传回执，未将文件填入草稿。");
      if (endpoint) mediaDeviceVisits.current.set(paramKey,visit);
      editEpoch.current++;
      setFieldValue(parameter,res.comfyRef,true);
      clearUploadBlock(paramKey);
      setStatusBanner(`已上传 ${file.name} 至 ComfyUI input (${res.comfyRef})`);
    } catch (err: any) {
      if(fresh()){setUploadBlocks(prev=>({...prev,[paramKey]:'上传失败；请重新选择或恢复原输入。'}));setStatusBanner(err?.message || String(err));}
    } finally {
      if (uploading.current.get(paramKey)===token) uploading.current.delete(paramKey);
    }
  };

  const handleExportZip = async (workflowId: string) => {
    const app=appRef.current, scope=scopeEpoch.current, navigation=visibleTab.current.revision;
    const target=workflowVisit.current, linked=!!telemetry.current?.linkedLegacy;
    const current=()=>appRef.current===app && scope===scopeEpoch.current && target===workflowVisit.current &&
      target.id===workflowId && navigation===visibleTab.current.revision && visibleTab.current.tab==="workflows" &&
      linked===!!telemetry.current?.linkedLegacy;
    if (!app || !current()) return;
    try {
      if (!app.getHostCapabilities()?.downloadFile) throw Error(t(lang,"downloadUnsupported"));
      const res = await callServerJson<{ ok?:boolean; filename?:string; base64?:string }>(
        app,
        "comfyui_ui_workflow_action",
        { action: "export_zip", workflowId },
        undefined,()=>{if(!current())throw Error("The workflow export selection has changed.");},
      );
      // An old visit can finish reading the ZIP, but cannot hand it off to
      // the host after the selection, revision, tab, or linked scope changed.
      if (!current()) return;
      if (res.ok!==true || typeof res.filename!=="string" || !res.filename ||
        typeof res.base64!=="string" || !res.base64) throw Error(t(lang,"downloadInvalid"));
      const outcome = await app.downloadFile({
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
      if (outcome.isError) throw Error(t(lang,"downloadRefused"));
    } catch (error) {
      if(current())setStatusBanner(error instanceof Error ? error.message : String(error));
    }
  };

  const clearLightboxMedia=()=>{previewAttachmentFlight.current?.abort();mediaRead.current?.abort();currentBlob.current=null;setLightboxDataUrl(null);setLightboxOversized(false);};
  const lightboxSourceCurrent = (source: LightboxSource | null) => !!source &&
    ("archive" in source ? archiveTargetCurrent(source.archive)
      : !!source.detail?.id && detailVisit.current === source.detail &&
        source.detail.scope === scopeEpoch.current && source.detail.linked === !!telemetry.current?.linkedLegacy);
  const handleOpenLightbox = (asset: AssetRecord, fromArchive = false) => {
    const source = fromArchive
      ? {archive: {id:asset.id, identity:archiveIdentity(asset), visit:pageVisit.current.stamp, scope:scopeEpoch.current}}
      : {detail: detailVisit.current};
    if (!lightboxSourceCurrent(source) || ("detail" in source && source.detail?.id !== asset.jobId)) return;
    if(lightboxIdentity.current!==asset.id)clearLightboxMedia();
    lightboxSource.current = source;
    lightboxVisit.current++;lightboxIdentity.current=asset.id;setLightboxAsset(asset);setCopyFallback('');setAssetAttach(false);setForgetId('');setForgetError('');
  };
  const closeLightbox=()=>{lightboxVisit.current++;lightboxIdentity.current='';lightboxSource.current=null;clearLightboxMedia();setLightboxAsset(null);setAssetAttach(false);setCopyFallback('');setForgetId('');setForgetError('');};
  useLayoutEffect(() => {
    if (lightboxIdentity.current && !lightboxSourceCurrent(lightboxSource.current)) closeLightbox();
  });
  const lightboxTargetCurrent = (asset: AssetRecord) => {
    const visit = lightboxVisit.current, source = lightboxSource.current;
    const navigation=visibleTab.current.revision, scope=scopeEpoch.current;
    return () => navigation===visibleTab.current.revision && scope===scopeEpoch.current && lightboxVisit.current===visit &&
      lightboxIdentity.current===asset.id && lightboxSourceCurrent(source);
  };
  const forgetLightboxIndex = async (asset: AssetRecord) => {
    const app = appRef.current, scope = scopeEpoch.current, targetCurrent = lightboxTargetCurrent(asset);
    const current = () => appRef.current === app && targetCurrent();
    if (!app || forgetting.current || forgetId !== asset.id || !current()) return;
    forgetting.current = true;
    setForgetPending(true);
    setForgetId("");
    setForgetError("");
    try {
      const res = await callServerJson<{forgotten?:boolean;deletedFile?:boolean;upstreamFileDeleted?:boolean}>(
        app, "comfyui_forget_asset", {
          jobId: asset.jobId,
          outputId: (asset as AssetRecord & {outputId?:string}).outputId ?? asset.id,
          confirm: true,
        }, undefined, () => {
          if (!current()) throw Error("原资产已不在当前视图；未发送移除请求。");
        },
      );
      // Native and linked indexes use different receipt keys. HTTP/RPC
      // success alone doesn't prove either the index change or file retention.
      if (res.forgotten !== true || res.deletedFile === true || res.upstreamFileDeleted === true ||
        (res.deletedFile !== false && res.upstreamFileDeleted !== false))
        throw Error(lang === "en"
          ? "The service did not confirm index removal and file preservation. Refresh the asset library before trying again."
          : "未核实索引已移除且原文件保留；请先刷新资产库再决定是否重试。");
      if (current()) {
        closeLightbox();
        setStatusBanner(lang === "en" ? "Index removed; original file preserved." : "已移除索引；本机文件保留。");
      }
      if (appRef.current === app && scopeEpoch.current === scope) await loadSnapshot();
    } catch (error) {
      if (current()) setForgetError(error instanceof Error ? error.message : String(error));
    } finally {
      forgetting.current = false;
      setForgetPending(false);
    }
  };
  const copyAssetPath=async(asset:AssetRecord)=>{
    const app=appRef.current, targetCurrent=lightboxTargetCurrent(asset);
    const fresh=()=>appRef.current===app && targetCurrent();
    if(!app || !fresh())return;
    try{
      const r=await callServerJson<{path?:string}>(app,'comfyui_output_path',{jobId:asset.jobId,outputId:(asset as AssetRecord&{outputId?:string}).outputId??asset.id,openDirectory:false},undefined,()=>{
        if(!fresh())throw Error("The selected output is no longer displayed.");
      });
      if(!fresh())return;
      if(!r.path)throw Error('服务未返回已授权的本地路径。');
      try{await navigator.clipboard.writeText(r.path);if(fresh())setStatusBanner('已复制本地路径。');}
      catch{if(fresh())setCopyFallback(r.path);}
    }catch(e){if(fresh())setStatusBanner(String(e));}
  };
  useEffect(()=>{
    const app=appRef.current, asset=lightboxAsset;
    setLightboxDataUrl(null);setLightboxOversized(false);currentBlob.current=null;
    if(!app||!asset)return;
    const ac=mediaRead.current=new AbortController(), targetCurrent=lightboxTargetCurrent(asset);
    const fresh=()=>appRef.current===app && !ac.signal.aborted && targetCurrent();
    // UI archive IDs are global. The chunk reader also checks the exact
    // parent job and its own output ID; no filenames or filesystem paths.
    const projected=asset as AssetRecord & {outputId?:string;guarded?:boolean};
    const outputId=projected.outputId || asset.id;
    const legacy=parseAsset(asset.id);
    const read=async()=>{
      if(!projected.guarded && !legacy)return readBlob(app,asset.jobId,outputId,ac.signal);
      if(legacy?.jobId!==asset.jobId || (projected.outputId!==undefined && legacy.outputId!==projected.outputId))
        throw Error("未取得精确的关联媒体标识。");
      // Legacy archive ranges do not have a stable representation revision.
      return readLinkedAsset(app,asset.jobId,asset.id,asset.kind,ac.signal);
    };
    void read().then(blob=>{
      if(!fresh())return;
      if(!blob){setLightboxOversized(true);return;}
      currentBlob.current={assetId:asset.id,blob};setLightboxDataUrl(URL.createObjectURL(blob));
    }).catch(e=>{if(fresh())setStatusBanner(e instanceof Error?e.message:String(e));});
    return()=>ac.abort();
  },[lightboxAsset?.id]);
  const downloadAsset = async (asset: AssetRecord) => {
    const app=appRef.current, selected=currentBlob.current, targetCurrent=lightboxTargetCurrent(asset);
    const fresh=()=>appRef.current===app && targetCurrent() && currentBlob.current===selected;
    if (!app || !selected || selected.assetId!==asset.id || !fresh()) return;
    if (selected.blob.size > 8 * 1024 * 1024) { setStatusBanner(t(lang,"largeDownload")); return; }
    try {
      const b64 = toBase64(new Uint8Array(await selected.blob.arrayBuffer()));
      if (!fresh()) return;
      const outcome = await app.downloadFile({ contents: [{ type: "resource", resource: {
        uri: `ui://agy-comfyui/exports/${encodeURIComponent(asset.filename)}`,
        mimeType: selected.blob.type,
        blob: b64,
      } }] });
      if(outcome.isError && fresh())setStatusBanner(t(lang,"downloadRefused"));
    } catch(error) {
      if(fresh())setStatusBanner(error instanceof Error?error.message:String(error));
    }
  };

  const readWorkflowDraft = (w: UiWorkflowSummary, onlyChanges = false) => {
    if (hasStaleUpload()) throw Error(staleUploadHint);
    const params: Record<string, unknown> = Object.create(null);
    const source = pagedWorkflow || onlyChanges ? editedSpecs.current.values() : w.params;
    for (const p of source) {
      if((pagedWorkflow || onlyChanges) && !Object.hasOwn(paramDraft,p.key))continue;
      const baseline = p.currentValue ?? p.defaultValue;
      let val = paramDraft[p.key] ?? baseline;
      if(onlyChanges && Object.is(val,baseline))continue;
      if (p.kind==='seed' && !w.guarded) {
        if (typeof val==='string' && !/^(?:[0-9]{1,20}|-1|random)$/.test(val)) throw Error(p.labelZh+' 需要精确的十进制种子');
      } else if (p.valueType==='number'||p.valueType==='integer') {
        if (typeof val!=='number' && (typeof val!=='string'||!val.trim())) throw Error(p.labelZh+' 需要有效数字');
        val=Number(val);
        const n=val as number;
        if (!Number.isFinite(n)||p.valueType==='integer'&&!Number.isSafeInteger(n)||p.min!==undefined&&n<p.min||p.max!==undefined&&n>p.max)
          throw Error(p.labelZh+' 数值无效');
      }
      if (!Object.is(val,baseline)) {
        // A field selected by the operator identifies one node, even if an old
        // saved template still calls its field "positive_prompt". Do not infer
        // a node from a restored archive label or a raw advanced override.
        const exactPrompt = !w.guarded && manuallyEdited.current.has(p.key) &&
          (p.kind === "positive_prompt" || p.kind === "negative_prompt") &&
          typeof p.nodeId === "string" && /^[^.\r\n]+$/.test(p.nodeId) &&
          typeof p.inputName === "string" && /^[^\r\n]+$/.test(p.inputName);
        const key = exactPrompt ? `${p.nodeId}.${p.inputName}` : p.key;
        if (Object.hasOwn(params,key) && !Object.is(params[key],val))
          throw Error(lang==="en" ? "Two edited fields target the same workflow input with different values."
            : "两个编辑栏为同一工作流输入指定了不同的值。");
        params[key]=val;
      }
    }
    if (!w.guarded) {
      for (const [key,value] of Object.entries(advOverrides)) {
        if (Object.hasOwn(params,key) && !Object.is(params[key],value))
          throw Error(lang==="en" ? "A form field and an advanced override disagree on the same input."
            : "编辑栏和高级覆盖为同一输入指定了不同的值。");
        params[key]=value;
      }
    }
    const targets = !w.guarded && outputNodes.length ? {outputNodes} : {};
    return {params,...targets};
  };

  // All native writes should prove that the form shown to the user is the
  // same revision checked under the server's persistence lock.
  const displayedWorkflowRevision = (w: UiWorkflowSummary) => w.guarded ? undefined :
    pagedWorkflow ? pagedRevision : workflowRevision(legacyLarge ? w.detailUpdatedAt : w.updatedAt);

  const deleteRevision = !selectedWf?.guarded && workflowRevision(listedWf?.updatedAt);
  const currentDelete = (target:NonNullable<typeof wfConfirmDelete>) =>
    selectedWorkflowRef.current===target.id && scopeEpoch.current===target.scope &&
    visibleTab.current.tab==="workflows" && visibleTab.current.revision===target.navigation &&
    telemetry.current?.workflows.some(row=>row.id===target.id && !row.guarded && row.updatedAt===target.revision);
  const confirmWorkflowDelete = async (target:NonNullable<typeof wfConfirmDelete>) => {
    const app=appRef.current;
    if (!app || deletingWorkflow.current || !currentDelete(target)) return;
    deletingWorkflow.current=true;
    setWfConfirmDelete(null);
    const sameScope=()=>appRef.current===app && scopeEpoch.current===target.scope;
    const sameView=()=>sameScope() && visibleTab.current.revision===target.navigation && showWorkflowFeedback(target.id);
    try {
      const r=await callServerJson<{ok?:boolean;workflowId?:string;deletedWorkflowUpdatedAt?:string}>(
        app,"comfyui_ui_workflow_action",{action:"delete",workflowId:target.id,confirm:true,expectedWorkflowUpdatedAt:target.revision},
        undefined,()=>{
          if(!sameView() || !currentDelete(target))throw Error(revisionNotConfirmed);
        },
      );
      if (r.ok!==true || !matchesNativeWorkflowReceipt(target.id,r.workflowId) ||
        r.deletedWorkflowUpdatedAt!==target.revision)
        throw Error(lang==="en" ? "Deletion was not confirmed. Check the workflow library before trying again."
          : "未核实删除结果。请先检查工作流库，再决定是否重试。");
      if (sameView()) {
        // The current catalog may already contain a newer template with the
        // same ID. Do not clear its selection as if it were the deleted one.
        if (currentDelete(target)) setSelectedWfId(current=>current===target.id ? null : current);
        setStatusBanner(lang==="en" ? "The confirmed workflow revision was deleted." : "已删除确认的工作流版本。");
      }
    } catch (error) {
      if (sameView()) setStatusBanner(error instanceof Error ? error.message : String(error));
    } finally {
      if (sameScope()) await loadSnapshot();
      deletingWorkflow.current=false;
    }
  };

  const currentPushTarget=()=>{
    const w=selectedWf, endpoint=studioEndpoint(telemetry.current);
    const revision=w && displayedWorkflowRevision(w);
    return w && revision && endpoint && !staleTemplate && !detailsPending
      ? {id:w.id,revision,endpoint,device:deviceVisit.current,scope:scopeEpoch.current,navigation:visibleTab.current.revision,visit:workflowVisit.current}
      : null;
  };
  const pushTarget=currentPushTarget();
  const currentPush = (target:NonNullable<typeof wfConfirmPush>)=>{
    const w=telemetry.current?.workflows.find(item=>item.id===target.id);
    return workflowVisit.current===target.visit && w?.updatedAt===target.revision &&
      visibleTab.current.tab==="workflows" &&
      scopeEpoch.current===target.scope && deviceVisit.current===target.device &&
      studioEndpoint(telemetry.current)===target.endpoint && visibleTab.current.revision===target.navigation;
  };
  const applyDesktopPush=async ()=>{
    const app=appRef.current,target=wfConfirmPush;
    if(!app || !target || pushLock.current || !currentPush(target))return;
    pushLock.current=true;setPushingDesktop(true);setWfConfirmPush(null);
    try {
      const r=await callServerJson<{ok?:boolean;savedPath?:string;comfyUrl?:string;workflowUpdatedAt?:string}>(app,"comfyui_ui_workflow_action",{
        action:"save_comfy_userdata",workflowId:target.id,confirm:true,
        expectedWorkflowUpdatedAt:target.revision,expectedComfyUrl:target.endpoint,
      },undefined,()=>{
        if(appRef.current!==app || !currentPush(target))throw Error(revisionNotConfirmed);
      });
      if(!currentPush(target))return;
      if(r.ok!==true || r.comfyUrl!==target.endpoint || r.workflowUpdatedAt!==target.revision ||
        typeof r.savedPath!=="string" || !r.savedPath)
        throw Error(lang==="en"?"The save reply did not confirm a file. Check the original device before trying again.":"未核实保存结果，请先检查原设备再决定是否重试。");
      setStatusBanner(lang==="en" ? `Saved to ComfyUI Desktop (${r.savedPath})` : `已保存到 ComfyUI Desktop (${r.savedPath})`);
    } catch(e) { if(currentPush(target))setStatusBanner(String(e)); }
    finally {pushLock.current=false;setPushingDesktop(false);}
  };

  const saveWorkflowDefaults = async () => {
    const app=appRef.current,w=selectedWf;
    if(!app || !w || w.guarded || !formReady || editingBlocked || staleTemplate || runLock.current ||
      saveDefaultsLock.current || Object.keys(uploadBlocks).length)return;
    const expected=displayedWorkflowRevision(w);
    if(!expected){
      setStatusBanner(lang==="en"
        ?"No saved workflow revision was available. No defaults were written. Reload the template or update the MCP server."
        :"未取得当前模板版本，未保存参数。请重新读取模板或更新 MCP 服务。");
      return;
    }
    const scope=scopeEpoch.current, visit=workflowVisit.current, editing=editEpoch.current;
    const navigation=visibleTab.current.revision;
    const sameScope=()=>appRef.current===app && scope===scopeEpoch.current;
    const current=()=>sameScope() && visibleTab.current.tab==="workflows" &&
      visibleTab.current.revision===navigation && showWorkflowFeedback(w.id);
    let dispatched=false;
    if(!current())return;
    try{
      saveDefaultsLock.current=true;setSavingDefaults(true);
      const {params}=readWorkflowDraft(w,true);
      if(!Object.keys(params).length){
        setStatusBanner(lang==="en"?"No changed parameters to save.":"没有修改的参数可保存。");return;
      }
      const res=await callServerJson<{ok?:boolean;workflow?:{id?:string;updatedAt?:string}}>(app,"comfyui_ui_workflow_action",{
        action:"update_params",workflowId:w.id,params,expectedWorkflowUpdatedAt:expected,
      },undefined,()=>{
        if(!current() || visit!==workflowVisit.current || editing!==editEpoch.current ||
          telemetry.current?.workflows.find(item=>item.id===w.id)?.updatedAt!==w.updatedAt)
          throw Error(revisionNotConfirmed);
        dispatched=true;
      });
      if(!sameScope())return;
      const confirmed=workflowRevision(res.workflow?.updatedAt);
      const verified=res.ok===true && res.workflow?.id===w.id && !!confirmed && confirmed!==expected;
      // Refresh the catalog and bounded first page; saving never starts a run.
      noteTemplateReview(w.id,expected);
      await loadSnapshot();
      if(current())setStatusBanner(verified ? t(lang,"parametersSaved") : lang==="en"
        ?"The saved revision could not be confirmed. Reload the template before making further edits."
        :"未确认保存后的模板版本。请重新读取模板再继续编辑。");
    }catch(error){
      if(!sameScope())return;
      if(!dispatched){
        if(current())setStatusBanner(error instanceof Error?error.message:String(error));
        return;
      }
      if(error instanceof ServerToolError && workflowRevisionRefusal(error.data,w.id,expected)){
        noteTemplateReview(w.id,expected);
        if(current())setStatusBanner(lang==="en"?"The old template revision was not saved. Review the current template."
          :"未保存旧版本的修改。请复核当前模板。");
      }else if(current())setStatusBanner(error instanceof Error?error.message:String(error));
      // An observed or uncertain write may affect a shared catalog even
      // after leaving the editor. Refresh it without reviving that UI visit.
      await loadSnapshot();
    }finally{saveDefaultsLock.current=false;setSavingDefaults(false);}
  };

  const workflowActions = (w: UiWorkflowSummary) => {
    const draft = readWorkflowDraft(w);
    const managed = !w.guarded && batchCount>1;
    const expectedRevision = displayedWorkflowRevision(w);
    const endpoint = w.guarded ? undefined : studioEndpoint(telemetry.current);
    const device = endpoint ? { expectedComfyUrl: endpoint } : {};
    const customSeeds = managed && !!seedStrategy;
    const seedOptions = customSeeds ? {seedStrategy,
      ...(seedKey && (seedStrategy==="increment" || seedStrategy==="random") ? {seedKey} : {}),
    } : {};
    const source = {workflowId:w.id,...draft};
    const scheduling = {
      ...(!w.guarded && frontPriority ? {front:true} : {}),
      ...(managed ? {managedBatch:true,startPaused} : {}),
    };
    return {
      count:batchCount,
      expectedRevision,
      validate:{action:"validate",...source,...device,...scheduling,...(managed ? {batchCount,...seedOptions} : {}),
        ...(expectedRevision ? {expectedWorkflowUpdatedAt:expectedRevision} : {}),
        ...(managed || expectedRevision ? {includePlan:true} : {})},
      run:{action:"run",...source,...device,batchCount,...seedOptions,...scheduling},
    };
  };

  const revisionNotConfirmed = lang==="en"
    ? "The server did not confirm the displayed workflow revision."
    : "服务未确认当前显示的工作流版本。";
  const oldRevisionStopped = lang==="en"
    ? "The old workflow revision was stopped before submission. Reload and review the current template before running."
    : "已停止旧版本操作，未提交本次运行。请重新读取并复核当前模板。";
  const validationRead = useRef(0);
  const [draftCheck, setDraftCheck] = useState<({ fresh: () => boolean; candidates?:{evidence:unknown} } & DraftReadback) | null>(null);
  const [candidateRead,setCandidateRead]=useState<(()=>boolean)|null>(null);
  const validateDraft = async (includeCandidates=false) => {
    const app=appRef.current,w=selectedWf;
    if(!app || !w || !formReady || editingBlocked || staleTemplate || runLock.current || Object.keys(uploadBlocks).length ||
      includeCandidates && (w.guarded || candidateRead?.())) return;
    const request=++validationRead.current, before=editEpoch.current, scope=scopeEpoch.current;
    const navigation=visibleTab.current.revision;
    const visit=deviceVisit.current;
    const endpoint=studioEndpoint(telemetry.current);
    const fresh=()=>request===validationRead.current && before===editEpoch.current && scope===scopeEpoch.current &&
      appRef.current===app && showWorkflowFeedback(w.id) && navigation===visibleTab.current.revision &&
      visit===deviceVisit.current && endpoint===studioEndpoint(telemetry.current) &&
      w.updatedAt===telemetry.current?.workflows.find(item=>item.id===w.id)?.updatedAt;
    setDraftCheck(null);
    if(includeCandidates)setCandidateRead(()=>fresh);
    let expected: string | undefined;
    try{
      const intent = workflowActions(w);
      expected=intent.expectedRevision;
      const {validation}=await callServerJson<ValidationReply>(app,'comfyui_ui_workflow_action',{
        ...intent.validate,...(includeCandidates ? {includeNodeCandidates:true}:{}),
      });
      if(!fresh())return;
      const observed=workflowRevision(validation?.executionPlan?.workflowUpdatedAt);
      if(expected && observed && expected!==observed){
        noteTemplateReview(w.id,expected);
        await loadSnapshot();
        return;
      }
      const summary=draftReadback(validation,lang,intent.count);
      const candidates=includeCandidates && (!expected || observed===expected) ? {evidence:validation.nodeCandidates} : undefined;
      if(!observed || !expected){
        setDraftCheck({fresh,message:expected
          ? `${revisionNotConfirmed} ${intent.count>1 && !summary.batch ? summary.message : validation.valid ? "" : summary.message}`.trim()
          : `${summary.message} ${lang==="en"?"Template revision was not pinned.":"本次未锁定模板版本。"}`,candidates});
      } else setDraftCheck({fresh,...summary,candidates});
    }catch(error){
      if(error instanceof ServerToolError && workflowRevisionRefusal(error.data,w.id,expected) && expected && fresh()){
        noteTemplateReview(w.id,expected);
        await loadSnapshot();
        return;
      }
      if(fresh())setDraftCheck({fresh,message:error instanceof Error?error.message:String(error)});
    }finally{
      if(includeCandidates)setCandidateRead(current=>current===fresh?null:current);
    }
  };

  const doRun = async () => {
    const app=appRef.current,w=selectedWf;
    if(!app||!w||!formReady||editingBlocked||staleTemplate||runLock.current||Object.keys(uploadBlocks).length||attempt.current.has(w.id))return;
    const before = editEpoch.current, retry = retryIntent.current.get(w.id);
    const navigation = visibleTab.current.revision, visit = deviceVisit.current;
    const editorVisit = workflowVisit.current;
    const key = retry?.key ?? crypto.randomUUID();
    const scope = scopeEpoch.current;
    const endpoint = studioEndpoint(telemetry.current);
    const sameScope = () => appRef.current===app && scope===scopeEpoch.current;
    const sameView = () => sameScope() &&
      navigation===visibleTab.current.revision && visit===deviceVisit.current && workflowVisit.current===editorVisit;
    const sameForm = () => sameView() && before===editEpoch.current && endpoint===studioEndpoint(telemetry.current) &&
      w.updatedAt===telemetry.current?.workflows.find(item=>item.id===w.id)?.updatedAt;
    const requireForm = () => {
      if(!sameForm())throw Error(lang==="en" ? "The workflow, settings or device changed. Nothing was submitted."
        : "验证期间输入已修改或设备已切换；未提交，请确认当前参数和设备。");
    };
    let inFlight: WorkflowAttempt | undefined;
    let expected: string | undefined;
    try {
      runLock.current=true;setWorking(true);
      ++validationRead.current;
      const intent = workflowActions(w);
      expected=intent.expectedRevision;
      const runArgs = {...intent.run,idempotencyKey:key,...(expected ? {expectedWorkflowUpdatedAt:expected} : {})};
      const identity = workflowIntentIdentity(runArgs, w.updatedAt, endpoint);
      if (retry && retry.identity !== identity) {
        throw Error('原提交的参数、工作流版本或设备已更改；未提交。请恢复原设置再使用原键重试。');
      }
      const checked=await callServerJson<ValidationReply>(app,'comfyui_ui_workflow_action',intent.validate,undefined,requireForm);
      const observed=workflowRevision(checked.validation?.executionPlan?.workflowUpdatedAt);
      const checkedEndpoint = checked.validation?.executionPlan?.comfyUrl;
      if (!w.guarded && endpoint && checkedEndpoint && checkedEndpoint !== endpoint)
        throw Error(lang === "en" ? "ComfyUI changed during validation. Review the selected device."
          : "校验期间 ComfyUI 已切换。请核对当前设备后再运行。");
      if(expected && observed && expected!==observed){
        if(sameScope()){
          noteTemplateReview(w.id,expected);
          if(sameView())setStatusBanner(oldRevisionStopped);
          await loadSnapshot();
        }
        return;
      }
      if(checked.validation?.valid!==true)throw Error(draftReadback(checked.validation,lang,intent.count).message);
      if(expected && !observed)throw Error(revisionNotConfirmed+" "+(lang==="en"
        ? "Nothing was submitted. Verify the server and template, then try again."
        : "未提交。请核实服务与模板后再试。"));
      requireForm();
      const planRevision = checked.validation?.executionPlan?.planRevision;
      const r=await callServerJson<SubmissionLookup>(app,'comfyui_ui_workflow_action',
        { ...runArgs, ...(!w.guarded && planRevision ? {expectedPlanRevision:planRevision} : {}) },undefined,()=>{
        requireForm();
        retryIntent.current.delete(w.id);
        inFlight={key,identity,workflowRevision:workflowRevision(w.updatedAt),stage:"sending",
          ...(w.guarded && intent.count>1 ? {legacyBatchCount:intent.count} : {})};
        updateAttempt(w.id,inFlight);
      });
      if(attempt.current.get(w.id)!==inFlight)return;
      if(classifySubmission(r).state!=="recorded")throw Error('没有收到可确认的任务或批次 ID');
      if (r.code === "BATCH_DISPATCH_INTERRUPTED") {
        const stop = nativeBatchStop(r, intent.count);
        if (!stop) throw Error("Invalid partial batch receipt.");
        updateAttempt(w.id);
        if (sameView()) {
          const reason = stop.reason === "prompt_rejected"
            ? (lang === "en" ? "ComfyUI rejected the entry." : "ComfyUI 拒绝了此条目。")
            : stop.reason === "prompt_unconfirmed"
              ? (lang === "en" ? "ComfyUI acceptance is unconfirmed." : "尚未确认 ComfyUI 接收此条目。") : "";
          const later = lang === "en" && stop.remaining === 1
            ? "1 later entry was not attempted." : `${stop.remaining} later entries were not attempted.`;
          setTab("queue");
          setStatusBanner(lang === "en"
            ? [`Dispatch stopped at entry ${stop.entry} of ${intent.count}.`,reason,later,
                `Do not rerun the batch. Check the original records with key ${key}.`].filter(Boolean).join(" ")
            : `派发在第 ${stop.entry}/${intent.count} 条中断。${reason}后续 ${stop.remaining} 条未尝试。不要重跑整个批次，请用原提交键 ${key} 核对记录。`);
        }
        await loadSnapshot();
        return;
      }
      updateAttempt(w.id);
      if (sameView()) {
        setTab('queue');
        const outcome = jobSubmissionState(r);
        setStatusBanner(r.batch ? '已创建本地批次。'
          : outcome==='rejected' ? 'ComfyUI 拒绝提交：'+(r.job?.error?.message||r.job?.id)
          : outcome==='unconfirmed' ? '提交待确认，按原任务 ID 核对。' : '已提交任务：'+r.job?.id);
      }
      await loadSnapshot();
    }catch(e){
      if(inFlight?.legacyBatchCount && attempt.current.get(w.id)===inFlight && e instanceof ServerToolError){
        const stoppedBatch=legacyBatchStop(e.data,inFlight.key,inFlight.legacyBatchCount);
        if(stoppedBatch){
          updateAttempt(w.id,{...inFlight,stage:"unknown",stoppedBatch});
          if(sameView())setStatusBanner(lang==="en"
            ? "The restored batch stopped. Check the original entry before starting another run."
            : "恢复的旧版批次已停止。请先核对原条目，不要重跑整个批次。");
          return;
        }
      }
      if(e instanceof ServerToolError && (refusedBeforeSubmission(e.data) ||
        e.data && typeof e.data === "object" && "code" in e.data && (e.data.code === "COMFY_ENDPOINT_MISMATCH" ||
          (!!inFlight?.legacyBatchCount && e.data.code === "SUBMISSION_KEY_OTHER_SCOPE")) &&
        "submitted" in e.data && e.data.submitted === false)) {
        if(inFlight && attempt.current.get(w.id)===inFlight)
          updateAttempt(w.id,retry?{...inFlight,stage:"unknown"}:undefined);
        if(sameScope()){
          if(sameView())setStatusBanner(e.message);
          await loadSnapshot();
        }
        return;
      }
      if(e instanceof ServerToolError && workflowRevisionRefusal(e.data,w.id,expected) && expected){
        // Fresh typed refusal is pre-write. A retry may still have an earlier
        // unresolved outcome; keep its exact key available for read-only lookup.
        if(inFlight && attempt.current.get(w.id)===inFlight)updateAttempt(w.id,retry?{...inFlight,stage:"unknown"}:undefined);
        if(sameScope()){
          noteTemplateReview(w.id,expected);
          if(sameView())setStatusBanner(retry ? (lang==="en"
            ? "This retry did not submit. Find the earlier attempt by its original key before doing anything else."
            : "本次重试未提交。请先用原提交键核对此前结果。") : oldRevisionStopped);
          await loadSnapshot();
        }
        return;
      }
      if(inFlight && attempt.current.get(w.id)===inFlight) {
        updateAttempt(w.id,{...inFlight,stage:"unknown"});
        if (sameView()) setStatusBanner(inFlight.legacyBatchCount
          ? (lang==="en" ? "The restored batch has no confirmed stop point. Check the original device; do not rerun the batch."
            : "未确认旧版批次的停止位置。请核对原设备，不要重跑整个批次。")
          : '提交结果待确认，请按原提交键找回，不要重复生成。');
      } else if (!inFlight && sameView()) {
        setStatusBanner(e instanceof Error?e.message:String(e));
      }
    }finally{runLock.current=false;setWorking(false);}
  };
  const recoverWorkflowSubmission = async (id: string) => {
    const app=appRef.current, old=attempt.current.get(id);
    if (!app || !old || old.stage==="checking" || old.stage==="sending" || (old.legacyBatchCount && !old.stoppedBatch)) return;
    const scope=scopeEpoch.current, navigation=visibleTab.current.revision, visit=deviceVisit.current;
    const editorVisit=workflowVisit.current;
    const sameView=()=>appRef.current===app && scope===scopeEpoch.current && navigation===visibleTab.current.revision &&
      visit===deviceVisit.current && workflowVisit.current===editorVisit && editorVisit.id===id;
    const checking: WorkflowAttempt = {...old,stage:"checking"};
    updateAttempt(id,checking);
    try {
      const stopped=checking.stoppedBatch;
      const r=await callServerJson<SubmissionLookup>(app,"comfyui_find_submission",{idempotencyKey:stopped?.stoppedKey ?? checking.key});
      if (attempt.current.get(id)!==checking) return;
      const result=classifySubmission(r);
      if (stopped && (result.state!=="recorded" || !("jobId" in result) ||
          (stopped.stoppedJobId!==undefined && result.jobId!==stopped.stoppedJobId) ||
          jobSubmissionState(r)==="unconfirmed")) {
        updateAttempt(id,{...checking,stage:"unknown"});
        if(sameView())setStatusBanner(lang==="en"
          ? "The stopped batch entry is still unverified. Check the original device; no jobs were resubmitted."
          : "仍未核实停止的批次条目。请检查原设备；未重新提交任何任务。");
        return;
      }
      if (result.state==="recorded") {
        updateAttempt(id);
        if (sameView()) {
          if ("jobId" in result) setDetailJob(result.jobId);
          setTab("queue");
          const outcome = jobSubmissionState(r);
          setStatusBanner(stopped
            ? (lang==="en" ? "Recovered the stopped entry’s local job record. No new jobs were submitted; no other entries were checked."
              : "已找回停止条目的本地任务记录；未重新提交，也未核对其他条目。")
            : !r.batch && Array.isArray(r.jobIds) && r.jobIds.length > 1
              ? (lang === "en" ? "Found local records for the original key, not proof that the whole batch reached ComfyUI. No jobs were resubmitted."
                : "已找到原键对应的本地记录，但未确认整批已被 ComfyUI 接收；未重新提交。")
            : outcome === "rejected" ? "已找回原记录；ComfyUI 拒绝提交："+(r.job?.error?.message||r.job?.id)
            : outcome === "unconfirmed" ? "已找回原记录；提交仍待确认，按原 ID 核对。"
            : "已找回原提交记录；没有重新生成。");
        }
        await loadSnapshot();
      } else {
        updateAttempt(id,{...checking,stage: result.state==="unrecorded"?"unrecorded":"unknown"});
        if (sameView()) setStatusBanner(
          result.state==="unrecorded" ? "没有找到登记记录；这不代表 ComfyUI 未接收，先核对原队列。"
          : result.state==="ambiguous" ? "两份已授权记录使用同一个提交键；请按具体的任务 ID 核对。"
          : "找到了登记信息，但尚未发现实际任务或批次。请保留原键，稍后再核对。"
        );
      }
    } catch (e) {
      if (attempt.current.get(id)!==checking) return;
      updateAttempt(id,{...checking,stage:"unknown"});
      if (sameView()) setStatusBanner(String(e));
    }
  };
  const workflowReads = useRef({ liveChoices:0, includeOutputNodes:0, includeTopology:0 });
  const readWorkflowView = async (kind:keyof typeof workflowReads.current) => {
    const app=appRef.current, flow=selectedWf;
    if(!app || !flow || (flow.guarded && kind!=="includeTopology") || detailsPending || staleTemplate)return;
    if(kind==="includeOutputNodes" && pagedWorkflow){editor.showOutputs();return;}
    const stamp=++workflowReads.current[kind], before=editEpoch.current;
    const visit=deviceVisit.current,navigation=visibleTab.current.revision,scope=scopeEpoch.current;
    const current=()=>workflowReads.current[kind]===stamp && appRef.current===app &&
      scope===scopeEpoch.current && navigation===visibleTab.current.revision && showWorkflowFeedback(flow.id) &&
      before===editEpoch.current && (kind==="includeTopology" || visit===deviceVisit.current) &&
      telemetry.current?.workflows.find(item=>item.id===flow.id)?.updatedAt===flow.updatedAt;
    try{
      const result=await callServerJson<UiWorkflowSummary & {topology?:unknown[]}>(app,"comfyui_get_workflow",{
        workflowId:flow.id,[kind]:true,...(kind==="includeTopology"?{liveChoices:false}:{}),
      });
      if(!current())return;
      if(result.id!==flow.id || displayedWorkflowRevision(flow) && result.updatedAt!==flow.updatedAt)
        throw Error(lang==="en"?"The returned workflow view did not match the template on screen.":"返回的工作流视图与当前模板不符。");
      if(kind==="includeTopology"){setWfTopology({wfId:flow.id,nodes:result.topology??[]});return;}
      if(kind==="includeOutputNodes"){
        if(result.liveCatalogAvailable!==false && Array.isArray(result.outputNodes))setAvailableOutputs(result.outputNodes);
        if(!result.outputNodes?.length || result.liveCatalogAvailable===false)
          setStatusBanner(lang==="en"?"No live output catalog was confirmed. Existing output selections were kept."
            :"未取得当前设备输出目录，保留现有选择。");
        return;
      }
      if(result.liveCatalogAvailable!==true || !Array.isArray(result.params)){
        setStatusBanner(lang==="en"?"Live ComfyUI choices could not be verified. Keeping the current choices."
          :"未能核实当前 ComfyUI 的实时选项，保留现有选项。");
        return;
      }
      setLiveChoicesState({wfId:flow.id,params:result.params});
      setStatusBanner(lang==="en"?"Refreshed live model & sampler choices.":"已从当前 ComfyUI 刷新模型与采样器选项。");
    }catch(e){if(current())setStatusBanner(e instanceof Error?e.message:String(e));}
  };
  const currentBatch = (id:string) => {
    const matches=telemetry.current?.batches?.filter(batch=>batch.id===id);
    return matches?.length===1 ? matches[0] : undefined;
  };
  const batchApprovalCurrent = (approval:NonNullable<typeof batchConfirm>) => {
    if(visibleTab.current.tab!=="queue" || approval.navigation!==visibleTab.current.revision ||
      approval.device!==deviceVisit.current || approval.scope!==scopeEpoch.current ||
      approval.linked!==!!telemetry.current?.linkedLegacy)return false;
    const batch = currentBatch(approval.id);
    return !!batch && batchConfirmationTarget(batch,approval.action)===approval.target;
  };
  useLayoutEffect(()=>{
    if(batchConfirm && !batchApprovalCurrent(batchConfirm))setBatchConfirm(null);
  });
  const manageBatch = async (action: "pause" | "resume" | BatchConfirmationAction | "skip_entry" | "find_retry", batchId: string, jobId?:string) => {
    const app=appRef.current, batch=currentBatch(batchId);
    if(!app || !batch || visibleTab.current.tab!=="queue" || batchFlights.current.has(batchId))return;
    const navigation=visibleTab.current.revision, device=deviceVisit.current, scope=scopeEpoch.current;
    const linked=!!telemetry.current?.linkedLegacy;
    const sameView=()=>appRef.current===app && navigation===visibleTab.current.revision &&
      device===deviceVisit.current && scope===scopeEpoch.current && linked===!!telemetry.current?.linkedLegacy;
    const confirm=action==="cancel" || action==="retry_failed";
    const approved=confirm ? batchConfirm : null;
    if(confirm){
      const target=batchConfirmationTarget(batch,action);
      if(!target)return;
      if(!batchConfirm || batchConfirm.id!==batchId || batchConfirm.action!==action || !batchApprovalCurrent(batchConfirm)){
        setBatchConfirm({id:batchId,action,target,navigation,device,scope,linked});
        return;
      }
    } else if(action==="skip_entry"){
      if(!jobId || batch.canceled || !batch.entries.some(entry=>entry.jobId===jobId && entry.status==="staged"))return;
    } else if(action!=="find_retry"){
      if(batch.canceled || batch.paused!==(action==="resume") || !batch.entries.some(entry=>entry.status==="staged") ||
        action==="resume" && batchReadback(batch,lang).hasUnconfirmed)return;
    }
    const expectedFailedJobIds=action==="retry_failed"
      ? batch.entries.filter(entry=>entry.status==="failed").map(entry=>entry.jobId).sort() : undefined;
    const prior=batchKeys.current.get(batchId);
    const retryKey=action==="retry_failed" ? prior?.key ?? crypto.randomUUID() : prior?.key;
    if(action==="find_retry" && !retryKey)return;
    if(action==="retry_failed" && approved && prior && prior.target!==approved.target){
      setBatchConfirm(null);
      setStatusBanner(lang==="en"
        ?"The earlier retry targets a different failed-job list. Recover it with the original key before retrying again."
        :"早先的重跑针对另一组失败项。请先用原提交键找回，再决定是否重跑。");
      return;
    }
    if(action!=="retry_failed")setBatchConfirm(previous=>previous?.id===batchId ? null : previous);
    batchFlights.current.add(batchId);refreshBatchControls(n=>n+1);
    const beforeDispatch=()=>{
      // The iframe's concurrency limit can queue a confirmed click. Recheck
      // navigation and the target at the actual host dispatch boundary.
      if(!sameView() || approved && !batchApprovalCurrent(approved))
        throw Error(lang==="en" ? "The batch target or view changed. No request was sent." : "批次目标或视图已切换；未发送请求。");
      if(action==="retry_failed" && retryKey && approved)batchKeys.current.set(batchId,{key:retryKey,target:approved.target});
    };
    try {
      if(action==="find_retry" || action==="retry_failed"){
        const r=await callServerJson<SubmissionLookup>(app,action==="find_retry" ? "comfyui_find_submission" : "comfyui_batch_control",
          action==="find_retry" ? {idempotencyKey:retryKey} : {action,batchId,confirm:true,idempotencyKey:retryKey,expectedFailedJobIds},
          undefined,beforeDispatch);
        const found=classifySubmission(r);
        if(found.state==="recorded" && "batchId" in found && found.batchId!==batchId && r.pendingConfirmation!==true){
          batchKeys.current.delete(batchId);
          setBatchConfirm(previous=>previous?.id===batchId ? null : previous);
          if(sameView())setStatusBanner(lang==="en" ? "Found the retry batch: "+found.batchId : "已核实重跑批次："+found.batchId);
          if(appRef.current===app && scope===scopeEpoch.current)await loadSnapshot();
        } else if(sameView()){
          setStatusBanner(found.state==="unrecorded" && action==="find_retry"
            ? (lang==="en" ? "No local retry record was found. Keep the original key; this is not a device queue check."
              : "未找到本地重跑记录。请保留原键；本次没有核对设备队列。")
            : (lang==="en" ? "The retry batch is still unconfirmed. The original submission key was kept."
              : "重跑批次仍待核对，已保留原提交键。"));
        }
        return;
      }
      const result=await callServerJson<{unfinishedCount?:number;batch?:{id?:string;canceled?:boolean}}>(app,"comfyui_batch_control",
        {action,batchId,...(jobId ? {jobId} : {}),...(confirm ? {confirm:true} : {})},undefined,beforeDispatch);
      if(action==="cancel"){
        if(result.batch?.id!==batchId || result.batch.canceled!==true)
          throw Error(lang==="en" ? "Could not confirm this batch stopped. Check the original batch." : "未核实此批次已停止，请查看原批次。");
        if(sameView() && typeof result.unfinishedCount==="number" && result.unfinishedCount>0)
          setStatusBanner(lang === "en"
            ? `Batch submissions stopped. ${result.unfinishedCount} existing jobs still need readback.`
            : `批次已停止提交。${result.unfinishedCount} 个原任务仍待核对。`);
      }
      if(appRef.current===app && scope===scopeEpoch.current)await loadSnapshot();
    } catch(error) {
      const data=error instanceof ServerToolError ? error.data as {code?:string;submitted?:boolean}|undefined : undefined;
      if(action==="retry_failed" && data && data.code==="BATCH_RETRY_TARGET_CHANGED" && data.submitted===false){
        if(batchKeys.current.get(batchId)?.key===retryKey)batchKeys.current.delete(batchId);
        setBatchConfirm(previous=>previous===approved?null:previous);
        if(sameView())setStatusBanner(lang==="en"
          ?"The failed-job list changed. No retry was staged. Review the updated batch and confirm again."
          :"失败任务列表已变化，未登记重跑。请查看更新后的批次，再次确认。");
        if(appRef.current===app && scope===scopeEpoch.current)await loadSnapshot();
      }else if(sameView())setStatusBanner(String(error));
    } finally {
      batchFlights.current.delete(batchId);refreshBatchControls(n=>n+1);
    }
  };
  const attachPromptId = async (source: {mode:"manual";promptId:string} | ({mode:"snapshot"} & QueueAttachSelection)) => {
    const {promptId}=source;
    const app = appRef.current;
    if (!app || !promptId || attachLock.current ||
      source.mode==="snapshot" && (!source.current() || !isQueueAttachReceipt(source.attachReceipt))) return;
    const scope=scopeEpoch.current,endpoint=studioEndpoint(telemetry.current),legacy=telemetry.current?.linkedLegacy;
    const navigation=visibleTab.current.revision, device=deviceVisit.current, manualVisit=manualPromptVisit.current;
    const sameView=()=>appRef.current===app && visibleTab.current.tab==="queue" && visibleTab.current.revision===navigation &&
      scope===scopeEpoch.current && legacy===telemetry.current?.linkedLegacy;
    const fresh=()=>sameView() && device===deviceVisit.current && endpoint===studioEndpoint(telemetry.current) &&
      (source.mode==="manual" ? manualVisit===manualPromptVisit.current : source.current());
    const notSent = lang==="en"
      ? "The original prompt or device selection changed. No attach request was sent."
      : "原任务或设备选择已变更；未发送接管请求。";
    let dispatched=false;
    attachLock.current=true;setAttachBusy(true);
    try {
      // These action paths never substitute for each other. A refusal or a
      // missing acknowledgement cannot authorize an unbound manual attach.
      const args=source.mode==="snapshot" ? {promptId,attachReceipt:source.attachReceipt}
        : {promptId,...(endpoint ? {expectedComfyUrl:endpoint} : {})};
      const result=await callServerJson<{job:ComfyJob}>(app,"comfyui_attach_job",args,undefined,()=>{
        if(!fresh())throw Error(notSent);
        dispatched=true;
      });
      if(!fresh())return;
      if(typeof result.job?.id!=="string" || !result.job.id ||
        (source.mode==="snapshot" || result.job.promptId!==undefined) && result.job.promptId!==promptId)
        throw Error("返回任务与所选任务不符。");
      if(source.mode==="manual")setExternalId(value=>value.trim()===promptId?"":value);
      setDetailJob(result.job.id);
      await loadSnapshot();
    } catch(error) {
      const data=error instanceof ServerToolError && error.data && typeof error.data==="object"
        ? error.data as Record<string,unknown> : undefined;
      if(!dispatched){
        if(appRef.current===app && scope===scopeEpoch.current)setStatusBanner(notSent);
        return;
      }
      if(sameView() && data?.code==="QUEUE_ATTACH_READBACK_CHANGED" &&
        data.attached===true && typeof data.jobId==="string" && /^[A-Za-z0-9_-]{1,128}$/.test(data.jobId)){
        // The owned association is already written. Only its own drawer may
        // be retired; don't open details through a possibly different device.
        if(source.mode==="snapshot")source.invalidate();
        setStatusBanner(lang==="en"
          ? `Job ${data.jobId} is already attached on the original device. Readback was interrupted by a device change. Return to the original device and check this job; do not attach it again.`
          : `已在原设备关联任务 ${data.jobId}。设备切换中断了回读；请回到原设备核对这条任务，不要再次接管。`);
        return;
      }
      if(!fresh())return;
      if(source.mode==="manual"){setStatusBanner(String(error));return;}
      source.invalidate();
      const stale=data?.code==="QUEUE_ATTACH_RECEIPT_STALE";
      setStatusBanner(stale ? (lang==="en"
        ?"The device receipt expired or does not match this device or view. Refresh the snapshot. No fallback attach was sent."
        :"设备回执已过期，或与当前设备／视图不符。请刷新设备快照；未改用手动接管。")
        : (lang==="en"
          ?"Could not verify the snapshot attach. Check the original device and job. No fallback attach was sent."
          :"未能核实快照接管结果。请核对原设备与任务；未改用手动接管。"));
    } finally {attachLock.current=false;setAttachBusy(false);}
  };
  const attachExternal = async () => {
    const promptId = externalId.trim();
    if (!promptId) return;
    await attachPromptId({mode:"manual",promptId});
  };
  const changeLegacyLink=async()=>{
    const app=appRef.current, snapshot=telemetry.current, scope=scopeEpoch.current;
    const navigation=visibleTab.current.revision, field=legacyKey.current;
    if(!app || !snapshot || visibleTab.current.tab!=="settings" || migrationLock.current)return;
    const linked=!!snapshot.linkedLegacy, key=field?.value.trim();
    if(!linked && !/^[0-9a-f]{32}$/.test(key || "")){
      setStatusBanner(lang==="en"?"Enter the original 32-digit lowercase hexadecimal session code.":"请输入原 32 位小写十六进制会话码。");
      return;
    }
    const sameVisit=()=>appRef.current===app && visibleTab.current.tab==="settings" &&
      visibleTab.current.revision===navigation;
    const current=()=>sameVisit() && scope===scopeEpoch.current && linked===!!telemetry.current?.linkedLegacy &&
      (linked || legacyKey.current===field && field?.value.trim()===key);
    let dispatched=false;
    migrationLock.current=true;setMigrationBusy(true);
    try{
      const result=await callServerJson<{linkedLegacy?:boolean;submitted?:boolean}>(
        app,"comfyui_ui_settings_action",linked ? {action:"unlink_legacy",confirm:true} :
          {action:"link_legacy",sessionKey:key,confirm:true},undefined,()=>{
          if(!current())throw Error("The original legacy association intent has retired.");
          dispatched=true;
        },
      );
      // A response alone does not prove the requested association state.
      if(result.linkedLegacy!==!linked || result.submitted!==false)
        throw Error("The requested legacy association was not confirmed.");
      if(current() && field)field.value="";
      if(appRef.current===app)await loadSnapshot();
      if(!sameVisit())return;
      if(!!telemetry.current?.linkedLegacy!==!linked)
        throw Error("The latest Studio state did not confirm the requested association.");
      setStatusBanner(linked
        ? (lang==="en"?"Legacy association removed; no old records were deleted.":"已解除关联，未删除任何旧记录。")
        : (lang==="en"?"Legacy records are now visible. No jobs were rerun.":"旧记录已在同一套列表中显示；未重新运行任务。"));
    }catch{
      // A queued request may never have left this iframe. After dispatch,
      // refresh instead of treating a lost or contradictory reply as failure.
      if(dispatched && appRef.current===app)await loadSnapshot();
      if(sameVisit())setStatusBanner(dispatched
        ? (lang==="en"?"Could not verify the legacy association. Check the displayed state before retrying.":"未核实旧版资料关联结果；请先查看当前关联状态，再决定是否重试。")
        : (lang==="en"?"The legacy association selection changed. No request was sent.":"旧版资料关联选择已变更；未发送请求。"));
    }finally{
      migrationLock.current=false;setMigrationBusy(false);
    }
  };
  const saveSettings=async(approved?:SettingsApproval)=>{
    const app=appRef.current;if(!app || settingsSaveLock.current)return;
    const mode=settingsDraft.notifyMode;
    const wait=settingsDraft.defaultTimeoutSec;
    if(wait!==undefined && (!Number.isSafeInteger(wait)||wait<1||wait>86400)){setStatusBanner('等待超时须为 1–86400 的整数秒。');return;}
    const intent: SettingsApproval = {draft:settingsDraft,navigation:visibleTab.current.revision,scope:scopeEpoch.current};
    if(!currentSettingsApproval(intent))return;
    if(mode && mode!=='none' && mode!==telemetry.current?.settings.notifyMode &&
      (!approved || approved!==notifyApproval || !currentSettingsApproval(approved))){setNotifyApproval(intent);return;}
    const submitted=intent.draft;
    settingsSaveLock.current=true;setSavingSettings(true);
    try{
      const result=await callServerJson<{ok?:boolean;settings?:Partial<PluginSettings>}>(app,'comfyui_ui_settings_action',{action:'save',settings:submitted},undefined,()=>{
        if(appRef.current!==app || !currentSettingsApproval(intent))throw Error(lang==="en"
          ? "The settings view or draft changed. No settings were saved." : "设置页面或草稿已切换；未保存设置。");
      });
      if(appRef.current!==app)return;
      // A coalesced snapshot issued before the save cannot confirm this write.
      // Require an accepted read issued after the receipt, not just an echo.
      const preRead=issued.current;
      await snapshotFlight.current;
      if(appRef.current!==app || scopeEpoch.current!==intent.scope)return;
      await loadSnapshot();
      if(appRef.current!==app || !currentSettingsApproval(intent))return;
      if(result.ok!==true || !matchesSavedSettings(submitted,result.settings) ||
        accepted.current<=preRead || !matchesSavedSettings(submitted,telemetry.current?.settings)){
        if(currentSettingsApproval(intent))setStatusBanner(lang==="en"
          ? "The settings save could not be verified. The draft was kept; check server settings before retrying."
          : "未核实这些设置已保存。已保留草稿，请先检查服务端设置。");
        return;
      }
      if(currentSettingsApproval(intent))setStatusBanner(lang==="en" ? "Settings saved." : "设置已保存。");
      setSettingsDraft(current=>current===submitted?{}:current);
    }catch(e){if(appRef.current===app && currentSettingsApproval(intent))setStatusBanner(String(e));}
    finally{settingsSaveLock.current=false;setSavingSettings(false);setNotifyApproval(undefined);}
  };
  const wsConnected = state?.ws.connected;
  const activeSettings: PluginSettings = {
    ...(state?.settings || ({} as PluginSettings)),
    ...settingsDraft,
  };

  // Multi-GPU & RAM telemetry calculation
  const devices = state?.systemStats?.devices || [];
  const primaryGpu = devices[0];
  const ramTotal = state?.systemStats?.system?.ram_total || 0;
  const ramFree = state?.systemStats?.system?.ram_free || 0;
  const ramUsed = Math.max(0, ramTotal - ramFree);
  const ramPct = ramTotal > 0 ? Math.min(100, Math.round((ramUsed / ramTotal) * 100)) : 0;

  useEffect(() => {
    const mo = new MutationObserver(() => {
      setTheme(document.documentElement.dataset.theme === "dark" ? "dark" : "light");
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo.disconnect();
  }, []);

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    setTheme(next);
  };

  const activeJobCount =
    state?.jobs.filter((j) => j.status === "running" || j.status === "queued").length || 0;
  const tone = statusBanner ? bannerTone(statusBanner) : "info";
  const renderStatusBanner = (insideModal = false) => statusBanner && (
    <div class={insideModal ? undefined : "banner-wrap"}>
      <div class={`status-banner ${tone}`} role="status">
        <div class="status-banner-body">
          {tone === "success" ? (
            <IconCheck size={14} />
          ) : tone === "danger" || tone === "warn" ? (
            <IconAlert size={14} />
          ) : (
            <IconInfo size={14} />
          )}
          <span>{statusBanner}</span>
        </div>
        <button class="btn ghost sm icon-only" aria-label={lang === "en" ? "Dismiss status" : "关闭状态提示"} onClick={() => setStatusBanner(null)}>
          ✕
        </button>
      </div>
    </div>
  );
  const activeParams: EditorParameter[] = pagedWorkflow ? (editor.page?.items??[]).map(p=>editorValues.get(p.key)??p) :
    selectedWf && liveChoicesState?.wfId === selectedWf.id
      ? liveChoicesState.params
      : selectedWf?.params || [];
  const shownOutputs=pagedWorkflow ? editor.outputs?.items??[] : availableOutputs;
  const toggleOutput=(id:string,checked:boolean)=>{
    if(!checked && outputNodes.length===1 && outputNodes[0]===id){
      editEpoch.current++;setClearOutputsConfirm(true);return;
    }
    if(checked && outputNodes.length>=24){
      setStatusBanner(lang==="en"?"Select up to 24 output nodes.":"最多显式选择 24 个输出节点。");return;
    }
    editEpoch.current++;
    setOutputNodes(value=>checked ? [...new Set([...value,id])] : value.filter(node=>node!==id));
  };

  return (
    <div class="studio-shell" data-mcp-content="">
      <dialog
        ref={deviceDialog}
        class="device-dialog"
        aria-labelledby="device-action-title"
        onCancel={() => setDeviceRequest(null)}
      >
        {deviceAction && (
          <>
            <h2 id="device-action-title">
              {t(
                lang,
                deviceAction === "clear_pending_queue"
                  ? "confirmClear"
                  : deviceAction === "clear_history"
                    ? "confirmClearHistory"
                    : "confirmInterrupt",
              )}
            </h2>
            <p>
              {t(
                lang,
                deviceAction === "clear_pending_queue"
                  ? "clearRisk"
                  : deviceAction === "clear_history"
                    ? "clearHistoryRisk"
                    : "interruptRisk",
              )}
            </p>
            <p class="muted">{deviceRequest?.url}</p>
            <div class="row" style={{ justifyContent: "flex-end" }}>
              <button class="btn" autoFocus onClick={() => setDeviceRequest(null)}>
                {t(lang, "goBack")}
              </button>
              <button
                class="btn danger"
                onClick={async () => {
                  if (deviceBusy.current || !deviceRequest) return;
                  if (!currentDeviceRequest(deviceRequest)) { retireDeviceRequest(); return; }
                  const { action, url } = deviceRequest;
                  deviceBusy.current = true;
                  setDeviceRequest(null);
                  try {
                    queuePeek.invalidate();
                    await runJobAction(action, { confirm: true, expectedComfyUrl: url },
                      () => currentDeviceRequest(deviceRequest));
                  } finally {
                    deviceBusy.current = false;
                  }
                }}
              >
                {t(
                  lang,
                  deviceAction === "clear_pending_queue"
                    ? "doClear"
                    : deviceAction === "clear_history"
                      ? "doClearHistory"
                      : "doInterrupt",
                )}
              </button>
            </div>
          </>
        )}
      </dialog>

      {/* Unified Sticky Studio Chrome */}
      <div class="studio-chrome">
        <header class="topbar">
          <div class="brand">
            <span class="brand-mark">
              <IconStudio size={15} />
            </span>
            <h1 class="brand-title">{t(lang, "appTitle")}</h1>
            {(state?.pluginInfo?.isTestBuild ?? version.includes("-")) && (
              <span class="pill queued" style={{ fontSize: "10.5px", padding: "2px 7px" }}>
                {t(lang, "testBuildBadge")}
              </span>
            )}
            <span class="conn-pill">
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

          <div class="topbar-controls">
            <div class="toolbar-group">
              <button
                class="btn sm"
                onClick={() => void runAutoDetect()}
              >
                <IconRefresh size={12} />
                {t(lang, "autoDetect")}
              </button>
              <button class="btn sm" disabled={memoryBusy || !deviceCanConfirm}
                onClick={() => void runMemoryControl("free_memory_only")}>
                <IconSpark size={12} />
                {t(lang, "freeCacheOnly")}
              </button>
              <button class="btn sm" disabled={memoryBusy || !deviceCanConfirm}
                onClick={() => void runMemoryControl("free_memory")}>
                <IconMemory size={12} />
                {t(lang, "freeVram")}
              </button>
            </div>

            <span class="toolbar-sep" aria-hidden="true" />

            <div class="toolbar-group">
              <button class="btn sm" disabled={!deviceCanConfirm} onClick={() => confirmDeviceAction("clear_pending_queue")}>
                <IconTrash size={12} />
                {t(lang, "clearQueue")}
              </button>
              <button class="btn danger sm" disabled={!deviceCanConfirm} onClick={() => confirmDeviceAction("interrupt_current")}>
                <IconStop size={11} />
                {t(lang, "interruptNow")}
              </button>
            </div>

            <span class="toolbar-sep" aria-hidden="true" />

            <div class="toolbar-group">
              <button
                type="button"
                class="btn ghost sm icon-only"
                aria-label={
                  theme === "dark"
                    ? lang === "en"
                      ? "Switch to light theme"
                      : "切换到浅色主题"
                    : lang === "en"
                      ? "Switch to dark theme"
                      : "切换到深色主题"
                }
                title={theme === "dark" ? "Light" : "Dark"}
                onClick={toggleTheme}
              >
                {theme === "dark" ? <IconSun size={14} /> : <IconMoon size={14} />}
              </button>
              <button
                class="btn sm"
                onClick={() => {
                  languageTouched.current = true;
                  setLang(lang === "zh-CN" ? "en" : "zh-CN");
                }}
              >
                {lang === "zh-CN" ? "EN" : "中文"}
              </button>
            </div>
          </div>
        </header>

        {/* Live Hardware Telemetry Strip */}
        <div class="telemetry-bar">
          <div class="telemetry-left">
            {primaryGpu ? (
              devices.map((gpu, idx) => {
                const gTotal = gpu.vram_total || 0;
                const gFree = gpu.vram_free || 0;
                const gUsed = Math.max(0, gTotal - gFree);
                const gPct = gTotal > 0 ? Math.min(100, Math.round((gUsed / gTotal) * 100)) : 0;
                const cpu = gpu.type?.toLowerCase() === "cpu";
                return (
                  <span key={idx} class="gpu-chip">
                    <span class="gpu-name">
                      {!cpu && devices.length > 1 ? `[GPU${gpu.index ?? idx}] ` : ""}
                      {gpu.name}
                    </span>
                    {!cpu && <span class="vram-meter">
                      <span class="muted">VRAM</span>
                      <span class="vram-track">
                        <span class={`vram-fill ${gPct >= 85 ? "high" : ""}`} style={{ width: `${gPct}%` }} />
                      </span>
                      <span class="mono">
                        {formatBytesGb(gUsed)} / {formatBytesGb(gTotal)} ({gPct}%)
                      </span>
                    </span>}
                  </span>
                );
              })
            ) : (
              <span class="muted">
                {wsConnected
                  ? "已连接本地 ComfyUI"
                  : `等待连接 ${studioEndpoint(state) || "http://127.0.0.1:8188"}`}
              </span>
            )}
            {ramTotal > 0 && (
              <span class="vram-meter">
                <span class="muted">RAM</span>
                <span class="vram-track" style={{ width: "52px" }}>
                  <span class={`vram-fill ${ramPct >= 88 ? "high" : ""}`} style={{ width: `${ramPct}%` }} />
                </span>
                <span class="mono muted" style={{ fontSize: "11px" }}>
                  {formatBytesGb(ramUsed)}/{formatBytesGb(ramTotal)}
                </span>
              </span>
            )}
            {state?.systemStats?.system?.comfyui_version && (
              <span class="muted mono" style={{ fontSize: "11px" }}>
                ComfyUI {state.systemStats.system.comfyui_version}
              </span>
            )}
          </div>
          {studioEndpoint(state) && <span class="endpoint-tag">{studioEndpoint(state)}</span>}
        </div>

        <nav class="tabs" aria-label="Studio Navigation">
          {(
            [
              ["queue", t(lang, "tabQueue"), activeJobCount, <IconQueue size={14} />],
              ["workflows", t(lang, "tabWorkflows"), state?.workflows.length || 0, <IconWorkflow size={14} />],
              ["assets", t(lang, "tabAssets"), state?.assets.length || 0, <IconAssets size={14} />],
              ["settings", t(lang, "tabSettings"), 0, <IconSettings size={14} />],
            ] as const
          ).map(([k, label, count, icon]) => (
            <button
              key={k}
              class={`tab-btn ${tab === k ? "active" : ""}`}
              onClick={() => setTab(k)}
            >
              {icon}
              {label}
              {count > 0 ? ` (${count})` : ""}
            </button>
          ))}
        </nav>
      </div>

      {!importModalOpen && !lightboxAsset && renderStatusBanner()}

      <main class="main-area">
        {state?.truncated && Object.values(state.truncated).some((n) => n > 0) && (
          <small class="muted" role="status">
            当前为有界预览；完整历史或模板可用列表工具分页查询。
          </small>
        )}

        {/* TAB 1: TASK QUEUE */}
        {tab === "queue" && (
          <>
            <div class="command-bar">
              <div class="attach-group">
                <input
                  class="input"
                  aria-label="ComfyUI prompt_id"
                  placeholder="ComfyUI prompt_id"
                  value={externalId}
                  onInput={(e) => {manualPromptVisit.current++;setExternalId(e.currentTarget.value);}}
                />
                <button class="btn sm" disabled={!externalId.trim() || attachBusy} onClick={() => void attachExternal()}>
                  {lang === "en" ? "Attach existing job" : "接管现有任务"}
                </button>
              </div>
              <div class="toolbar-group">
                <button
                  class={`btn sm ${queuePeek.open ? "primary" : ""}`}
                  aria-expanded={queuePeek.open}
                  onClick={queuePeek.open ? queuePeek.close : queuePeek.read}
                >
                  <IconList size={12} />
                  {t(lang, "peekQueue")}
                </button>
                <button class="btn sm" disabled={!deviceCanConfirm} onClick={() => confirmDeviceAction("clear_history")}>
                  <IconTrash size={12} />
                  {t(lang, "clearHistory")}
                </button>
              </div>
            </div>

            <DeviceQueueDrawer peek={queuePeek} lang={lang} onJob={setDetailJob} attachBusy={attachBusy}
              onAttach={selection=>void attachPromptId({mode:"snapshot",...selection})} />

            {state?.batches?.map((batch) => {
              const readback = batchReadback(batch, lang);
              const total = Math.max(1, batch.entries.length);
              const done = batch.entries.filter((e) => e.status === "completed").length;
              const remaining = batch.entries.filter((e) => e.status === "staged").length;
              const failures = batch.entries.filter((e) => e.status === "failed").length;
              const skipped = batch.entries.filter((e) => e.status === "skipped").length;
              const runningCount = batch.entries.filter(e=>e.status==="queued" || e.status==="running").length;
              const uncertainCount = batch.entries.filter(e=>e.status==="unresolved" || e.status==="unconfirmed").length;
              const active = runningCount > 0 || uncertainCount > 0;
              const batchBusy=batchFlights.current.has(batch.id);
              const originalRetryKey=batchKeys.current.get(batch.id)?.key;
              const approved=batchConfirm?.id===batch.id && batchApprovalCurrent(batchConfirm) ? batchConfirm.action : undefined;
              return (
                <div class="card batch-card" key={batch.id}>
                  <div class="row">
                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <strong>{batch.name}</strong>
                      <span class={`pill ${readback.pill==="completed" && failures?"failed":readback.pill}`}>
                        {readback.label}
                      </span>
                      <span class="muted mono" style={{ fontSize: "11px" }}>
                        {lang==="en" ? `${remaining} staged · ${done} completed · ${failures} failed`
                          : `${remaining} 待提交 · ${done} 完成 · ${failures} 失败`}
                        {uncertainCount>0 && (lang==="en" ? ` · ${uncertainCount} unverified` : ` · ${uncertainCount} 待核实`)}
                      </span>
                    </div>
                    <div class="toolbar-group">
                      {!batch.canceled && remaining > 0 && (!batch.paused || !readback.hasUnconfirmed) && (
                        <button
                          class="btn sm"
                          disabled={batchBusy}
                          onClick={() => void manageBatch(batch.paused ? "resume" : "pause", batch.id)}
                        >
                          {batch.paused ? "恢复提交" : "暂停提交"}
                        </button>
                      )}
                      {!batch.canceled && (remaining > 0 || active) && (
                        <button
                          class="btn danger sm"
                          disabled={batchBusy || !batchConfirmationTarget(batch,"cancel")}
                          onClick={() => void manageBatch("cancel", batch.id)}
                        >
                          {approved==="cancel" ? "确认取消批次" : "取消批次"}
                        </button>
                      )}
                      {batchConfirmationTarget(batch,"retry_failed") && (
                        <button
                          class="btn sm"
                          disabled={batchBusy}
                          onClick={() => void manageBatch("retry_failed", batch.id)}
                        >
                          {approved==="retry_failed" ? "确认重跑失败项" : "重跑失败项"}
                        </button>
                      )}
                    </div>
                  </div>
                  {originalRetryKey && (
                    <div class="batch-guidance">
                      <p>{lang==="en" ? "Retry submission key: " : "重跑提交键："}<code>{originalRetryKey}</code></p>
                      <button class="btn sm" disabled={batchBusy} onClick={()=>void manageBatch("find_retry",batch.id)}>
                        {lang==="en" ? "Find original retry batch" : "找回原重跑批次"}
                      </button>
                    </div>
                  )}
                  {(readback.guidance || readback.blockingJobId) && (
                    <div class="batch-guidance">
                      {readback.guidance && <p>{readback.guidance}</p>}
                      {readback.secondaryWarning && <p>{readback.secondaryWarning}</p>}
                      {readback.nextJobId && (
                        <p>{lang==="en" ? "Next staged entry: " : "下一待提交条目："}<code>{readback.nextJobId}</code></p>
                      )}
                      {readback.blockingJobId && (
                        <div class="row">
                          <span>
                            {readback.blockingReadable
                              ? (lang==="en"?"Original job: ":"原任务：")
                              : (lang==="en"?"Reserved entry ID: ":"批次保留 ID：")}
                            <code>{readback.blockingJobId}</code>
                          </span>
                          {readback.blockingReadable && (
                            <div class="toolbar-group">
                              <button class="btn sm" onClick={()=>setDetailJob(readback.blockingReadable!)}>
                                {lang==="en" ? "Open original job" : "查看原任务"}
                              </button>
                              {readback.canRecheck && (
                                <button class="btn sm" onClick={() => void recheckResult(readback.blockingReadable!, () => {
                                  const live=currentBatch(batch.id);
                                  if (!live || live.createdAt!==batch.createdAt) return false;
                                  const current=batchReadback(live,lang);
                                  return current.canRecheck && current.blockingReadable===readback.blockingReadable;
                                })}>
                                  {lang==="en" ? "Recheck original job" : "核对原任务"}
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                  <div class="batch-bar" aria-hidden="true">
                    {done > 0 && (
                      <span class="batch-seg completed" style={{ width: `${(done / total) * 100}%` }} />
                    )}
                    {runningCount > 0 && (
                      <span class="batch-seg active" style={{ width: `${(runningCount / total) * 100}%` }} />
                    )}
                    {uncertainCount > 0 && (
                      <span class="batch-seg unconfirmed" style={{ width: `${(uncertainCount / total) * 100}%` }} />
                    )}
                    {failures > 0 && (
                      <span class="batch-seg failed" style={{ width: `${(failures / total) * 100}%` }} />
                    )}
                    {skipped > 0 && (
                      <span class="batch-seg skipped" style={{ width: `${(skipped / total) * 100}%` }} />
                    )}
                  </div>
                  {batch.entries.some((e) => e.jobId) && (
                    <div class="batch-entries">
                      {batch.entries.map((entry, idx) => {
                        const pillCls =
                          entry.status === "completed"
                            ? "completed"
                            : entry.status === "running"
                              ? "running"
                              : entry.status === "failed"
                                ? "failed"
                                : entry.status==="unconfirmed" || entry.status==="unresolved"
                                  ? "unresolved"
                                : entry.status === "staged" || entry.status === "queued"
                                  ? "queued"
                                  : "canceled";
                        return (
                          <div key={entry.jobId || idx} class="batch-entry-row">
                            <div style={{ display: "flex", alignItems: "center", gap: "7px", minWidth: 0, flex: 1 }}>
                              <span class="mono muted">#{(entry.index ?? idx) + 1}</span>
                              <span class={`pill ${pillCls}`}>{entry.status}</span>
                              <span class="mono" style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {entry.params && Object.keys(entry.params).length > 0
                                  ? Object.entries(entry.params)
                                      .map(([k, v]) => `${k}=${v}`)
                                      .join(", ")
                                  : ""}
                              </span>
                            </div>
                            {entry.jobId && entry.status === "staged" && !batch.canceled && (
                              <button
                                class="btn sm"
                                disabled={batchBusy}
                                onClick={() => void manageBatch("skip_entry", batch.id, entry.jobId)}
                              >
                                {lang === "en" ? "Skip" : "跳过"}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {batch.entries.some((entry) => entry.problem) && (
                    <div class="error-callout" style={{ marginTop: "6px", fontSize: "11.5px" }}>
                      {batch.entries.find((entry) => entry.problem)?.problem}
                    </div>
                  )}
                </div>
              );
            })}

            {state?.externalExecution && (
              <div class="card external-exec-card">
                <div class="row">
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <strong>ComfyUI Desktop 外部任务运行中</strong>
                    <span class="endpoint-tag">{state.externalExecution.promptId.slice(0, 12)}</span>
                  </div>
                  <button class="btn danger sm" onClick={() => confirmDeviceAction("interrupt_current")}>
                    <IconStop size={11} />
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

            <div class="filter-bar">
              <div class="segmented" role="group" aria-label="Job status filter">
                {(["all", "running", "queued", "completed", "failed", "canceled", "unresolved"] as const).map(
                  (f) => (
                    <button
                      key={f}
                      class={`btn sm ${jobFilter === f ? "primary" : ""}`}
                      onClick={() => {
                        setJobPage(firstPage);
                        setJobFilter(f);
                      }}
                    >
                      {t(lang, f)}
                    </button>
                  ),
                )}
              </div>
              {(nextJobOffset!==undefined || jobOffset>0 || (state?.jobTotal ?? 0)>(state?.jobs.length ?? 0)) && (
                <nav class="pager" aria-label="任务历史翻页" style={{ margin: 0 }}>
                  <button
                    class="btn sm"
                    disabled={!jobOffset}
                    onClick={() => setJobPage(current=>current.offset===jobOffset ? previousPage(current,jobWindow.current) : current)}
                  >
                    上一页任务
                  </button>
                  <small class="mono muted">
                    {jobPageReady ? state?.jobs.length ? `${jobOffset+1}–${jobOffset+state.jobs.length}` : "0" : "…"} /{" "}
                    {state?.jobTotal}
                  </small>
                  <button
                    class="btn sm"
                    disabled={nextJobOffset===undefined}
                    onClick={() => nextJobOffset!==undefined && setJobPage(current=>nextPage(current,jobOffset,nextJobOffset))}
                  >
                    下一页任务
                  </button>
                </nav>
              )}
            </div>

            {!jobPageReady ? pageStatus() : filteredJobs.length === 0 ? (
              <div class="card empty-state">
                <span class="empty-state-icon">
                  <IconQueue size={20} />
                </span>
                <p>{t(lang, "noJobs")}</p>
                {jobFilter === "all" && (
                  <button class="btn primary sm" onClick={() => setTab("workflows")}>
                    <IconWorkflow size={13} />
                    {lang === "en" ? "Browse templates" : "浏览可用工作流"}
                  </button>
                )}
              </div>
            ) : (
              <div class="jobs-grid">
                {filteredJobs.map((job) => {
                  const jobTarget: QueueJobTarget = {id:job.id, identity:queueJobIdentity(job), page:pageVisit.current.stamp,
                    scope:scopeEpoch.current, device:deviceVisit.current};
                  const confirmCancel = job.origin === "external" && externalCancel?.id === job.id && queueJobCurrent(externalCancel);
                  const firstOutput=job.outputs?.[0];
                  const fileTargetCurrent=()=>{
                    const live=telemetry.current?.jobs.find(row=>row.id===job.id)?.outputs?.[0];
                    return !!firstOutput && queueJobCurrent(jobTarget) && outputIdentity(live)===outputIdentity(firstOutput);
                  };
                  const imageTarget = job.status === "completed" && Array.isArray(job.outputs)
                    ? queueImageTarget(job.outputs.find(output=>!!queueImageTarget(output))) : undefined;
                  const imageApproval = attachJob?.job.id === job.id && queueImageCurrent(attachJob) ? attachJob : null;
                  return (
                  <article class="card job-card" key={job.id}>
                    <div class="job-card-head">
                      <div class="job-card-titles">
                        <div class="job-card-name">{job.workflowName}</div>
                        <span class="job-card-id" title={job.id}>
                          {job.id}
                        </span>
                      </div>
                      <span class={`pill ${job.status}`}>{t(lang, job.status)}</span>
                    </div>

                    {job.status !== "unresolved" && (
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
                    )}

                    <div class="job-metrics">
                      <span class="muted">
                        {job.status === "queued" && job.progress.queuePosition
                          ? `${t(lang, "waitingGpu")} (#${job.progress.queuePosition})`
                          : job.progress.label}
                      </span>
                      <span class="mono muted" style={{ fontSize: "11px", flexShrink: 0 }}>
                        {job.progress.totalNodes && job.progress.executedNodeCount !== undefined ? (
                          <span>
                            {job.progress.executedNodeCount}/{job.progress.totalNodes} 节点
                            {job.status !== "unresolved" && job.progress.percent !== null ? " · " : ""}
                          </span>
                        ) : null}
                        {job.status !== "unresolved" && job.progress.percent !== null ? (
                          <span>{job.progress.percent}%</span>
                        ) : null}
                        {job.durationMs ? ` · ${t(lang, "elapsed")} ${formatDuration(job.durationMs)}` : ""}
                      </span>
                    </div>

                    {job.status === "running" && (job.hasPreview || job.preview?.dataUrl) && (
                      <LiveFrame
                        app={appRef.current}
                        jobId={job.id}
                        marker={job.previewRevision ?? job.preview?.updatedAt}
                        embedded={job.preview?.dataUrl}
                      />
                    )}

                    {job.status === "running" && !!job.progress.maxSteps && (
                      <small class="muted" style={{ marginTop: "5px", fontSize: "11.5px" }}>
                        {job.progress.currentNodeType ||
                          job.progress.currentNodeTitle ||
                          job.progress.currentNodeId}{" "}
                        · {job.progress.step}/{job.progress.maxSteps} Steps（当前节点）
                      </small>
                    )}

                    <JobTextPreviews items={job.textOutputs} status={job.status} lang={lang} onCopied={setStatusBanner}/>
                    {!!job.textOutputCount && !job.textOutputs?.length && (
                      <button class="btn sm" onClick={()=>setDetailJob(job.id)}>
                        {lang==="en"?"Open text details":"查看文字详情"}
                      </button>
                    )}

                    {job.error && (
                      <div class="error-callout">
                        {job.error.nodeType ? `[${job.error.nodeType}] ` : ""}
                        {job.error.message}
                      </div>
                    )}

                    <div class="job-card-footer">
                      <button class="btn sm" onClick={() => setDetailJob(job.id)}>
                        {lang === "en" ? "Job details" : "任务详情"}
                      </button>
                      {job.status === "unresolved" && (
                        <button class="btn sm" onClick={() => void recheckResult(job.id, () => queueJobCurrent(jobTarget))}>
                          {t(lang, "recheckResult")}
                        </button>
                      )}
                      {(job.status === "running" || job.status === "queued") && (
                        <button
                          class="btn danger sm"
                          onClick={() => void cancelQueueJob(jobTarget, job.origin === "external")}
                        >
                          {confirmCancel
                            ? "确认取消外部任务"
                            : t(lang, "cancel")}
                        </button>
                      )}
                      {completedLinkedJob(job) && <small class="muted">{lang==="en"
                        ? "An exact rerun is unavailable for completed linked jobs. Review the workflow, inputs and device before submitting a new run."
                        : "旧版已完成任务不能原样重跑。请核对工作流、参数与设备后另行提交。"}</small>}
                      {job.origin !== "external" && !completedLinkedJob(job) &&
                        (job.status === "failed" ||
                          job.status === "canceled" ||
                          job.status === "completed") && (
                          <RetryJob
                            key={JSON.stringify(jobTarget)}
                            id={job.id}
                            ledger={rerunLedger.current}
                            app={appRef.current}
                            currentTarget={() => queueJobCurrent(jobTarget)}
                            lang={lang}
                            onRecorded={(result) => {
                              if (result.outcome==="rejected") {
                                setStatusBanner(lang==="en"
                                  ? "ComfyUI rejected the rerun: "+(result.error||result.id)
                                  : "ComfyUI 拒绝重新运行："+(result.error||result.id));
                              } else if (result.outcome==="unconfirmed") {
                                setStatusBanner(lang==="en"
                                  ? "Rerun pending confirmation; check job "+result.id
                                  : "重新运行待确认，请核对任务 "+result.id);
                              }
                              void loadSnapshot();
                            }}
                          />
                        )}
                      {job.status === "completed" && firstOutput?.localPath && (
                        <button
                          class="btn sm"
                          onClick={() =>
                            void handleOpenFileInAntigravity(job.id, outputIdOf(firstOutput), fileTargetCurrent)
                          }
                        >
                          {t(lang, "openInSidePane")}
                        </button>
                      )}
                      {job.status === "completed" &&
                        supportsCurrentChatMessage &&
                        appRef.current?.getHostCapabilities()?.message?.image &&
                        imageTarget &&
                        (imageApproval ? (
                          <div
                            role="group"
                            aria-label="确认将图片发送到当前对话"
                            style={{ display: "inline-flex", gap: "4px", maxWidth: "100%", flexWrap: "wrap" }}
                          >
                            <span class="muted" style={{overflowWrap:"anywhere"}}>
                              {lang === "en" ? "Attach" : "将发送"} <b>{imageApproval.filename}</b>
                            </span>
                            <button class="btn sm" onClick={() => setAttachJob(null)}>
                              返回，不发送
                            </button>
                            <button
                              class="btn primary sm"
                              onClick={() => void handleSendJobToAgent(job, {queue:imageApproval})}
                            >
                              确认附图发送
                            </button>
                          </div>
                        ) : (
                          <button class="btn sm" onClick={() => {
                            const approval = {...imageTarget, job:jobTarget};
                            if (queueImageCurrent(approval)) setAttachJob(approval);
                          }}>
                            将图片附到当前对话…
                          </button>
                        ))}
                      {job.status === "completed" && job.outputs.length > 0 && (
                        <button class="btn primary sm" onClick={() => void handleSendJobToAgent(job, undefined, jobTarget)}>
                          <IconSend size={11} />
                          {supportsCurrentChatMessage ? t(lang, "sendToChat") : t(lang, "startNewChat")}
                        </button>
                      )}
                    </div>
                  </article>
                  );
                })}
              </div>
            )}
          </>
        )}

        {/* TAB 2: WORKFLOWS */}
        {tab === "workflows" && (
          <>
            <div class="command-bar">
              <div style={{ display: "flex", gap: "6px", flex: "1 1 170px", minWidth: 0 }}>
                <input
                  class="input"
                  placeholder="搜索工作流或标签..."
                  value={wfSearch}
                  onInput={(e) => setWfSearch((e.target as HTMLInputElement).value)}
                />
                <select
                  class="select"
                  style={{ width: "108px", flexShrink: 0 }}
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
              <div class="toolbar-group" style={{ flexWrap: "wrap" }}>
                <button class="btn primary sm" disabled={syncingComfy || !studioEndpoint(state)} onClick={() => void handleSyncFromComfy()}>
                  <IconRefresh size={12} />
                  {t(lang, "syncComfyWf")}
                </button>
                <button class="btn sm" disabled={importing} onClick={() => showImportDialog(true)}>
                  <IconUpload size={12} />
                  {t(lang, "importJson")}
                </button>
                <FilePicker accept=".json,.zip" disabled={importing} onChange={e=>void handleFileImport(e)}>
                  <IconFolder size={12} />
                  {t(lang, "importZip")}
                </FilePicker>
              </div>
            </div>

            {filteredWorkflows.length === 0 ? (
              <div class="card empty-state">
                <span class="empty-state-icon">
                  <IconWorkflow size={20} />
                </span>
                <p>{missingWorkflow ? missingWorkflowMessage : t(lang, "noWorkflows")}</p>
              </div>
            ) : (
              <div class="wf-layout">
                <aside class="wf-sidebar" aria-label="Workflow list">
                  {filteredWorkflows.map((wf) => (
                    <button
                      type="button"
                      key={wf.id}
                      class={`wf-item ${selectedWf?.id === wf.id ? "selected" : ""}`}
                      aria-pressed={selectedWf?.id === wf.id}
                      onClick={() => setSelectedWfId(wf.id)}
                    >
                      <span class="row" style={{ alignItems: "flex-start" }}>
                        <strong style={{ fontSize: "12.5px", lineHeight: 1.3 }}>{wf.name}</strong>
                        <span class="pill">{wf.sourceFormat.toUpperCase()}</span>
                      </span>
                      <span class="wf-item-meta">
                        <span>{wf.category}</span>
                        <span>·</span>
                        <span class="mono">{wf.nodeCount} 节点</span>
                        <span>·</span>
                        <span class="mono">{wf.params.length} 参数</span>
                        {wf.verified && (
                          <span style={{ color: "var(--agy-success)", display: "inline-flex", alignItems: "center", gap: "2px" }}>
                            · <IconCheck size={11} /> {lang==="en"?"Previously validated":"曾通过验证"}
                          </span>
                        )}
                      </span>
                      {wf.tags && wf.tags.length > 0 && (
                        <span class="wf-tags">
                          {wf.tags.slice(0, 3).map((tag) => (
                            <span key={tag} class="tag-chip">
                              {tag}
                            </span>
                          ))}
                        </span>
                      )}
                    </button>
                  ))}
                </aside>

                {missingWorkflow && <p class="card empty-state" role="status">{missingWorkflowMessage}</p>}
                {selectedWf && (
                  <section class="card wf-editor" inert={savingDefaults} aria-busy={savingDefaults}>
                    <div class="wf-editor-head">
                      <div style={{ minWidth: 0, flex: "1 1 160px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <span class="wf-editor-title">{selectedWf.name}</span>
                          <span class="pill">{selectedWf.category}</span>
                          <span class="mono muted" style={{ fontSize: "11px" }}>
                            {selectedWf.nodeCount} 节点
                          </span>
                        </div>
                        {selectedWf.description && <p class="wf-desc">{selectedWf.description}</p>}
                      </div>

                      <div class="toolbar-group" style={{ flexWrap: "wrap" }}>
                        <button
                          class="btn sm"
                          disabled={!formReady || editingBlocked || staleTemplate || working || Object.keys(uploadBlocks).length>0}
                          onClick={() => void validateDraft()}
                        >
                          <IconCheck size={12} />
                          {t(lang, "validate")}
                        </button>
                        {!selectedWf.guarded && (
                          <button class="btn sm" disabled={!formReady || editingBlocked || staleTemplate || working ||
                            !!candidateRead?.() || Object.keys(uploadBlocks).length>0}
                            onClick={()=>void validateDraft(true)}
                          >
                            {lang==="en"?"Check local missing-node hints":"查看缺失节点线索"}
                          </button>
                        )}
                        {!selectedWf.guarded && !pagedWorkflow && (
                          <button
                            class="btn sm"
                            onClick={()=>void readWorkflowView("liveChoices")}
                          >
                            <IconRefresh size={12} />
                            {t(lang, "refreshChoices")}
                          </button>
                        )}
                        {!pagedWorkflow && <button
                          class={`btn sm ${wfTopology?.wfId === selectedWf.id ? "primary" : ""}`}
                          onClick={() => {
                            if (wfTopology && wfTopology.wfId === selectedWf.id) {
                              setWfTopology(null);
                              return;
                            }
                            void readWorkflowView("includeTopology");
                          }}
                        >
                          <IconTopology size={12} />
                          {t(lang, "topology")}
                        </button>}
                        <button class="btn sm" onClick={() => void handleExportZip(selectedWf.id)}>
                          <IconDownload size={12} />
                          {t(lang, "exportZip")}
                        </button>
                        {!selectedWf.guarded &&
                          (wfConfirmPush && currentPush(wfConfirmPush) ? (
                            <span style={{ display: "inline-flex", gap: "4px" }}>
                              <span class="muted endpoint-tag">{wfConfirmPush.endpoint}</span>
                              <button class="btn sm" onClick={() => setWfConfirmPush(null)}>
                                {t(lang, "goBack")}
                              </button>
                              <button
                                class="btn primary sm"
                                disabled={pushingDesktop}
                                onClick={()=>void applyDesktopPush()}
                              >
                                {lang === "en" ? "Confirm Push" : "确认推送"}
                              </button>
                            </span>
                          ) : (
                            <button class="btn sm" disabled={!pushTarget || pushingDesktop} onClick={() => setWfConfirmPush(currentPushTarget())}>
                              <IconUpload size={12} />
                              {t(lang, "saveToDesktop")}
                            </button>
                          ))}
                        {!selectedWf.guarded &&
                          (wfConfirmDelete && currentDelete(wfConfirmDelete) ? (
                            <span style={{ display: "inline-flex", gap: "4px" }}>
                              <button class="btn sm" onClick={() => setWfConfirmDelete(null)}>
                                {t(lang, "goBack")}
                              </button>
                              <button
                                class="btn danger sm"
                                onClick={() => void confirmWorkflowDelete(wfConfirmDelete)}
                              >
                                {t(lang, "confirmDelete")}
                              </button>
                            </span>
                          ) : (
                            <button class="btn danger sm" disabled={!deleteRevision} onClick={() => {
                              if (deleteRevision) setWfConfirmDelete({id:selectedWf.id,revision:deleteRevision,
                                scope:scopeEpoch.current,navigation:visibleTab.current.revision});
                            }}>
                              <IconTrash size={12} />
                              {t(lang, "delete")}
                            </button>
                          ))}
                      </div>
                    </div>

                    {reviewRevision && (
                      <div class="panel-section" role="status">
                        <p>{staleTemplate ? oldRevisionStopped : lang==="en"
                          ? "The saved template changed. Review the reloaded parameters before running again."
                          : "已重新读取更新的模板。请复核新版本参数，再决定是否运行。"}</p>
                        {staleTemplate && (
                          <button class="btn sm" disabled={working} onClick={()=>void loadSnapshot()}>
                            {lang==="en"?"Reload workflow template":"重新读取模板"}
                          </button>
                        )}
                      </div>
                    )}
                    {draftCheck?.fresh() && (
                      <>
                        <p class="muted" role="status">{draftCheck.message}</p>
                        {draftCheck.batch && <BatchPreview batch={draftCheck.batch} lang={lang} />}
                        {draftCheck.candidates && <NodeCandidateReview evidence={draftCheck.candidates.evidence} lang={lang}/>}
                      </>
                    )}
                    {candidateRead?.() && <p class="muted" role="status">{lang==="en"
                      ?"Checking local missing-node hints…":"正在核对本机缺失节点线索…"}</p>}

                    {wfTopology && wfTopology.wfId === selectedWf.id && (
                      <div class="topology-box">
                        <div class="row" style={{ marginBottom: "6px" }}>
                          <strong style={{ fontSize: "12px" }}>
                            {t(lang, "topology")} ({wfTopology.nodes.length})
                          </strong>
                          <button class="btn ghost sm icon-only" onClick={() => setWfTopology(null)}>
                            ✕
                          </button>
                        </div>
                        {wfTopology.nodes.map((n: any) => (
                          <div key={n.id} class="topo-node">
                            <span class="topo-id">#{n.id}</span>
                            <strong>{n.classType}</strong>
                            {n.title && <span class="muted">({n.title})</span>}
                            {Object.entries(n.inputs || {}).map(([k, v]: [string, any]) =>
                              v?.type === "link" ? (
                                <span key={k} class="topo-link">
                                  {k}←#{v.fromNodeId}:{v.fromSlot}
                                </span>
                              ) : (
                                <span key={k} class="topo-scalar">
                                  {k}={JSON.stringify(v?.value)}
                                </span>
                              ),
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    <div class="section-heading">
                      <span>{t(lang, "paramsTitle")}</span>
                      <span class="mono" style={{ fontWeight: 500 }}>
                        {pagedWorkflow ? editor.page?.total ?? selectedWf.parameterCount ?? "…" : activeParams.length}
                      </span>
                    </div>

                    {archiveGap?.form===formIdentity && (
                      <p role="status">{archiveGap.message}{" "}
                        <button class="btn sm" onClick={()=>setArchiveGap(null)}>
                          {lang==="en"?"Continue without the unmatched values":"不套用未匹配项，继续编辑"}
                        </button>
                      </p>
                    )}

                    {pagedWorkflow && (
                      <div class="panel-section">
                        <p class="muted">
                          {lang==="en"?"Only the current page is displayed. Edits on other pages stay in the draft; unedited fields keep their saved values."
                            :"仅显示当前参数页。跨页修改会保留，未修改项使用模板保存值。"}
                        </p>
                        {(!listedWf?.editorPaging || (editor.pageError && /read_editor|unsupported|未知操作|不支持|Invalid arguments/i.test(editor.pageError))) &&
                          !Object.keys(paramDraft).length && !Object.keys(advOverrides).length && !outputNodes.length && (
                          <div class="row">
                            <span class="muted">{lang==="en"?"This older service may need to load a large full editor response.":"旧服务可能需要读取体积较大的完整详情，不会自动读取。"}</span>
                            <button class="btn sm" onClick={()=>setLegacyLargeEditor({id:selectedWf.id,revision:selectedWf.updatedAt})}>
                              {lang==="en"?"Load full legacy details":"读取完整旧版详情"}
                            </button>
                          </div>
                        )}
                        {editor.identity && (
                          <div class="row">
                            <input class="input" aria-label={lang==="en"?"Find workflow parameters":"查找工作流参数"}
                              value={editor.search} maxLength={160} onInput={e=>editor.searchParams(e.currentTarget.value)}/>
                            <div class="toolbar-group">
                              <button class="btn sm" disabled={!editor.paramPrevious || !editor.page} onClick={()=>editor.pageParams("previous")}>
                                {lang==="en"?"Previous parameters":"上一页参数"}
                              </button>
                              <button class="btn sm" disabled={!editor.paramNext} onClick={()=>editor.pageParams("next")}>
                                {lang==="en"?"More parameters":"下一页参数"}
                              </button>
                            </div>
                          </div>
                        )}
                        {editor.pageError && <p role="status">{editor.pageError}{" "}
                          <button class="btn sm" onClick={editor.reload}>{lang==="en"?"Retry page":"重新读取本页"}</button>
                        </p>}
                        {editor.page?.items.length===0 && <p class="muted">{lang==="en"?"No parameters on this page.":"此页无匹配参数。"}</p>}
                        {archivePending && <p role="status">{lang==="en"?"Checking archived inputs…":"正在核对归档参数…"}</p>}
                        {editor.window?.kind==="choices" && (
                          <div class="panel-section">
                            <div class="row">
                              <span>{lang==="en"?"Choices: ":"候选："}<code>{editor.window.key}</code></span>
                              <button class="btn sm" onClick={editor.closeWindow}>{lang==="en"?"Close choices":"关闭候选"}</button>
                            </div>
                            {editor.windowLoading && <p class="muted">{lang==="en"?"Loading choices…":"正在加载候选…"}</p>}
                            {editor.windowError && <p role="status">{editor.windowError}</p>}
                            {editor.choices && (
                              <>
                                <p class="muted">{editor.choices.source==="live"?(lang==="en"?"Live device choices":"当前设备候选")
                                  : editor.choices.source==="saved"?(lang==="en"?"Saved choices (may not reflect the current device)":"模板保存的候选，可能与当前设备不同。")
                                  : (lang==="en"?"No verified choices available.":"没有可核对的候选。")}</p>
                                {!!editor.choices.omittedCount && <p class="muted">{lang==="en"?"Some oversized options were omitted.":"部分过长候选未显示。"}</p>}
                                <div class="toolbar-group">
                                  {editor.choices.items.map((choice,index)=>(
                                    <button class="btn sm" key={index} onClick={()=>{
                                      const p=activeParams.find(item=>item.key===editor.choices?.key && item.editable!==false);
                                      if(p){editEpoch.current++;setFieldValue(p,choice);}
                                    }}>{choice || (lang==="en"?"(empty)":"（空值）")}</button>
                                  ))}
                                </div>
                                <div class="toolbar-group">
                                  <button class="btn sm" disabled={!editor.windowPrevious} onClick={()=>editor.pageWindow("previous")}>{lang==="en"?"Previous choices":"上一页候选"}</button>
                                  <button class="btn sm" disabled={!editor.windowNext} onClick={()=>editor.pageWindow("next")}>{lang==="en"?"More choices":"下一页候选"}</button>
                                </div>
                              </>
                            )}
                            <button class="btn sm" disabled={editor.windowLoading} onClick={()=>editor.showChoices(editor.window!.key!,true)}>
                              {lang==="en"?"Read current device choices":"读取当前设备候选"}
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                    <div
                      onInput={() => {
                        editEpoch.current++;
                      }}
                      onChange={() => {
                        editEpoch.current++;
                      }}
                    >
                      {!pagedWorkflow && selectedWf.params.length > 256 && (
                        <p class="muted">仅展示前 256 项可编辑参数，未显示项保留原值。</p>
                      )}
                      {!formReady && (!pagedWorkflow || !!editor.identity && !editor.pageError && !staleTemplate) && (
                        <p class="muted" role="status">
                          {lang === "en" ? "Loading workflow parameters…" : "正在加载工作流参数…"}
                        </p>
                      )}
                      {formReady && !archivePending && (
                        <div class="param-grid">
                          {activeParams.slice(0, 256).map((p) => {
                            const val=fieldValue(p);
                            const valueOmitted=pagedWorkflow && !Object.hasOwn(paramDraft,p.key) &&
                              Boolean(p.omittedValues?.includes("currentValue") || (p.currentValue===undefined && p.omittedValues?.includes("defaultValue")));
                            if(pagedWorkflow && (p.editable===false || typeof p.key!=="string"))return (
                              <p class="muted">{p.labelZh}: {lang==="en"?"This field cannot be edited safely in the paged view.":"此参数不能在分页编辑器中安全修改。"}</p>
                            );
                            const isMedia =
                              p.kind === "image" || p.kind === "video" || p.kind === "audio";
                            const wide = isWideParam(p) || activeParams.length <= 2;
                            return (
                              <div key={p.key} class={`param-field ${wide ? "span-2" : ""}`}>
                                <div class="param-label-row">
                                  <label class="param-label">
                                    {p.labelZh} <span class="param-key">({p.key})</span>
                                  </label>
                                  {pagedWorkflow && !archiveBlocked && p.kind==="seed" && (seedStrategy==="increment" || seedStrategy==="random") && (
                                    <button class="btn sm" onClick={()=>{editEpoch.current++;setSeedKey(p.key);}}>
                                      {lang==="en"?"Use for batch Seed":"选为批量种子"}
                                    </button>
                                  )}
                                  {pagedWorkflow && !archiveBlocked && (p.choiceCount!==undefined || p.hasChoices || ["model","sampler","scheduler","vae","lora"].includes(p.kind)) && (
                                    <button class="btn sm" onClick={()=>editor.showChoices(p.key,false)}>
                                      {lang==="en"?"Browse choices":"浏览候选"}
                                    </button>
                                  )}
                                  {(uploadBlocks[p.key] || staleUpload(p.key)) && (
                                    <span role="status" class="muted" style={{ fontSize: "11px" }}>
                                      {uploadBlocks[p.key] || (lang==="en"?"Uploaded on a previous device visit.":"上传于之前的设备。")}{" "}
                                      <button
                                        class="btn sm"
                                        onClick={() => {
                                          retireUpload(p.key);
                                          editEpoch.current++;
                                          resetFieldValue(p);
                                        }}
                                      >
                                        {lang==="en"?"Restore saved input":"恢复原输入"}
                                      </button>
                                    </span>
                                  )}
                                  {isMedia && (
                                    <FilePicker accept={p.kind+"/*"}
                                      label={t(lang,"uploadMedia") + ": " + p.labelZh + " (" + p.key + ")"}
                                      onChange={e=>void handleMediaParamUpload(p,e)}>
                                      <IconUpload size={11} />
                                      {t(lang, "uploadMedia")}
                                    </FilePicker>
                                  )}
                                </div>

                                {valueOmitted ? (
                                  <p class="muted">{lang==="en"?"Saved value not included in this page; keeping it unchanged.":"保存值未在本页返回；不修改原值。"}{" "}
                                    <button class="btn sm" onClick={()=>void readExactFieldValue(p)}>
                                      {lang==="en"?"Read exact saved value":"读取完整保存值"}
                                    </button>
                                  </p>
                                ) : p.choices && p.choices.length > 0 && !pagedWorkflow ? (
                                  <select
                                    class="select"
                                    aria-label={p.labelZh}
                                    value={String(val)}
                                    onChange={(e)=>setFieldValue(p,e.currentTarget.value)}
                                  >
                                    {isMedia &&
                                      typeof paramDraft[p.key] === "string" &&
                                      !p.choices.includes(String(paramDraft[p.key])) && (
                                        <option value={String(paramDraft[p.key])}>
                                          {String(paramDraft[p.key])}
                                        </option>
                                      )}
                                    {p.choices.map((c) => (
                                      <option key={c} value={c}>
                                        {c}
                                      </option>
                                    ))}
                                  </select>
                                ) : p.valueType === "boolean" ? (
                                  <label class="bool-toggle">
                                    <input
                                      type="checkbox"
                                      aria-label={p.labelZh}
                                      checked={val === true}
                                      onChange={(e)=>setFieldValue(p,e.currentTarget.checked)}
                                    />
                                    <span>{val === true ? "true" : "false"}</span>
                                  </label>
                                ) : p.kind === "positive_prompt" || p.kind === "negative_prompt" ? (
                                  <textarea
                                    class="textarea"
                                    aria-label={p.labelZh}
                                    value={String(val)}
                                    onInput={(e)=>setFieldValue(p,e.currentTarget.value)}
                                  />
                                ) : p.kind === "seed" ? (
                                  <div class="seed-input-row">
                                    <input
                                      class="input"
                                      aria-label={p.labelZh}
                                      type="text"
                                      inputMode="numeric"
                                      value={String(val)}
                                      onInput={(e)=>setFieldValue(p,e.currentTarget.value)}
                                    />
                                    <button
                                      type="button"
                                      class="btn sm icon-only"
                                      title={lang === "en" ? "Random seed" : "随机种子"}
                                      aria-label={lang === "en" ? "Randomize seed" : "生成随机种子"}
                                      onClick={() => {
                                        editEpoch.current++;
                                        setFieldValue(p,randomSeedString());
                                      }}
                                    >
                                      <IconDice size={14} />
                                    </button>
                                  </div>
                                ) : (
                                  <input
                                    class="input"
                                    aria-label={p.labelZh}
                                    type={
                                      p.valueType === "integer" || p.valueType === "number"
                                        ? "number"
                                        : "text"
                                    }
                                    min={p.min}
                                    max={p.max}
                                    step={p.step ?? (p.valueType === "integer" ? 1 : "any")}
                                    value={String(val)}
                                    onInput={(e)=>setFieldValue(p,e.currentTarget.value)}
                                  />
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    {!selectedWf.guarded && (
                      <details class="panel-section" style={{ fontSize: "12px" }}>
                        <summary class="muted" style={{ cursor: "pointer", fontWeight: 550 }}>
                          {lang === "en"
                            ? "Advanced node input overrides (<nodeId>.<inputName>)"
                            : "高级节点标量直改 (<nodeId>.<inputName>)"}
                        </summary>
                        <div class="row" style={{ marginTop: "8px" }}>
                          <input
                            class="input mono"
                            style={{ flex: "1 1 150px" }}
                            placeholder="例如 3.cfg 或 5.denoise"
                            value={advKey}
                            onInput={(e) => setAdvKey(e.currentTarget.value)}
                          />
                          <input
                            class="input mono"
                            style={{ flex: "1 1 150px" }}
                            placeholder="标量值 (数字/文本/true/false)"
                            value={advVal}
                            onInput={(e) => setAdvVal(e.currentTarget.value)}
                          />
                          <button
                            type="button"
                            class="btn sm"
                            onClick={() => {
                              const k = advKey.trim();
                              if (!/^[^.]+\..+$/.test(k)) {
                                setStatusBanner("请输入 <nodeId>.<inputName> 格式");
                                return;
                              }
                              let parsed: unknown = advVal;
                              if (advVal === "true") parsed = true;
                              else if (advVal === "false") parsed = false;
                              else if (advVal.trim() !== "" && Number.isFinite(Number(advVal))) {
                                const numeric = Number(advVal);
                                // Direct Seed overrides also accept precise decimal JSON strings.
                                // Never round an integer edit through a JS number on the way there.
                                parsed = /^[+-]?\d+$/.test(advVal.trim()) && !Number.isSafeInteger(numeric) ? advVal.trim() : numeric;
                              }
                              editEpoch.current++;
                              setAdvOverrides((prev) => ({ ...prev, [k]: parsed }));
                              setAdvKey("");
                              setAdvVal("");
                            }}
                          >
                            {lang === "en" ? "Add" : "添加"}
                          </button>
                        </div>
                        {Object.keys(advOverrides).length > 0 && (
                          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "8px" }}>
                            {Object.entries(advOverrides).map(([k, v]) => (
                              <span key={k} class="pill mono">
                                {k}={String(v)}{" "}
                                <button
                                  type="button"
                                  class="btn ghost sm icon-only"
                                  style={{ padding: "0 3px" }}
                                  onClick={() => {
                                    editEpoch.current++;
                                    setAdvOverrides((prev) => {
                                      const n = { ...prev };
                                      delete n[k];
                                      return n;
                                    });
                                  }}
                                >
                                  ✕
                                </button>
                              </span>
                            ))}
                          </div>
                        )}
                      </details>
                    )}

                    {!selectedWf.guarded && (
                      <div class="panel-section">
                        <div class="row">
                          <button class="btn sm" type="button" onClick={() => void readWorkflowView("includeOutputNodes")}>
                            选择输出节点
                          </button>
                          <label class="check-chip">
                            <input
                              type="checkbox"
                              checked={frontPriority}
                              onChange={(e) => {
                                editEpoch.current++;
                                setFrontPriority(e.currentTarget.checked);
                              }}
                            />
                            {t(lang, "frontQueue")}
                          </label>
                        </div>
                        {pagedWorkflow && editor.window?.kind==="outputs" && (
                          <div class="toolbar-group">
                            <button class="btn sm" disabled={!editor.windowPrevious || editor.windowLoading} onClick={()=>editor.pageWindow("previous")}>
                              {lang==="en"?"Previous outputs":"上一页输出"}
                            </button>
                            <button class="btn sm" disabled={!editor.windowNext} onClick={()=>editor.pageWindow("next")}>
                              {lang==="en"?"More outputs":"下一页输出"}
                            </button>
                            <button class="btn sm" onClick={editor.closeWindow}>{lang==="en"?"Close outputs":"关闭输出选择"}</button>
                            {editor.windowLoading && <span role="status">{lang==="en"?"Loading outputs…":"正在读取输出…"}</span>}
                            {editor.windowError && <span role="status">{editor.windowError}</span>}
                            {editor.outputs?.catalogState==="unavailable" && <span role="status">{lang==="en"
                              ?"Live output catalog unavailable; keeping the current selection.":"未取得当前设备输出目录，保留现有选择。"}</span>}
                          </div>
                        )}
                        {!!outputNodes.length && (
                          <p class="muted">{lang==="en"?"Selected output IDs: ":"已选输出 ID："}<code>{outputNodes.join(", ")}</code>{" "}
                            <button class="btn sm" onClick={()=>{editEpoch.current++;setClearOutputsConfirm(true);}}>
                              {lang==="en"?"Change to all outputs…":"改为运行全部输出…"}
                            </button>
                          </p>
                        )}
                        {clearOutputsConfirm && (
                          <p role="status">{lang==="en"?"Removing the last selection changes the next run to all outputs.":"取消最后的选择后，下次运行将执行所有输出。"}{" "}
                            <button class="btn sm" onClick={()=>setClearOutputsConfirm(false)}>{t(lang,"goBack")}</button>{" "}
                            <button class="btn danger sm" onClick={()=>{editEpoch.current++;setOutputNodes([]);setClearOutputsConfirm(false);}}>
                              {lang==="en"?"Confirm all outputs":"确认改为全部输出"}
                            </button>
                          </p>
                        )}
                        {!!shownOutputs.length && (
                          <fieldset class="options-fieldset">
                            <legend>输出节点（留空运行全部）</legend>
                            {shownOutputs.map((node) => (
                              <label key={node.id} class="check-chip">
                                <input
                                  type="checkbox"
                                  checked={outputNodes.includes(node.id)}
                                  onChange={(e)=>toggleOutput(node.id,e.currentTarget.checked)}
                                />
                                {node.title} · {node.id}
                              </label>
                            ))}
                          </fieldset>
                        )}
                        {batchCount > 1 && (
                          <div class="batch-controls-grid">
                            <label class="check-chip">
                              <input
                                type="checkbox"
                                checked={startPaused}
                                onChange={(e) => {
                                  editEpoch.current++;
                                  setStartPaused(e.currentTarget.checked);
                                }}
                              />
                              先暂停提交
                            </label>
                            {(pagedWorkflow || selectedWf.params.some((p) => p.kind === "seed")) && (
                              <label class="inline-select-label">
                                批量 Seed
                                <select
                                  class="select"
                                  value={seedStrategy}
                                  onChange={(e) => {
                                    editEpoch.current++;
                                    const strategy = e.currentTarget.value as typeof seedStrategy;
                                    setSeedStrategy(strategy);
                                    if (strategy!=="increment" && strategy!=="random")setSeedKey("");
                                  }}
                                >
                                  <option value="">自动</option>
                                  <option value="fixed">固定</option>
                                  <option value="increment">递增</option>
                                  <option value="random">随机</option>
                                </select>
                              </label>
                            )}
                            {["random", "increment"].includes(seedStrategy) &&
                              (pagedWorkflow || selectedWf.params.filter((p) => p.kind === "seed").length > 1) && (
                                <label class="inline-select-label">
                                  Seed 输入
                                  <select
                                    class="select"
                                    value={seedKey}
                                    onChange={(e) => {
                                      editEpoch.current++;
                                      setSeedKey(e.currentTarget.value);
                                    }}
                                  >
                                    <option value="">选择节点</option>
                                    <option value="__ALL__">
                                      {lang === "en" ? "All samplers" : "全部 Seed (同步)"}
                                    </option>
                                    {pagedWorkflow && seedKey && seedKey!=="__ALL__" && <option value={seedKey}>{seedKey}</option>}
                                    {!pagedWorkflow && selectedWf.params
                                      .filter((p) => p.kind === "seed")
                                      .map((p) => (
                                        <option key={p.key} value={p.key}>
                                          {p.nodeTitle || p.nodeType} · {p.nodeId}
                                        </option>
                                      ))}
                                  </select>
                                </label>
                              )}
                          </div>
                        )}
                      </div>
                    )}

                    {uncertain && (
                      <div class="panel-section" role="status">
                        {unresolved?.legacyBatchCount && !unresolved.stoppedBatch && (
                          <p class="muted">{lang==="en"
                            ? "No stop point was returned. The first submission key describes only entry 1, not the whole batch. Check the original queue and history."
                            : "未返回批次停止位置。此提交键只对应首项，不代表整个批次。请核对原设备队列和历史。"}</p>
                        )}
                        {unresolved?.stoppedBatch && (
                          <p class="muted">
                            {lang==="en"
                              ? `Stopped at entry ${unresolved.stoppedBatch.stoppedIndex+1}. Later entries not attempted in this call: ${unresolved.stoppedBatch.notAttempted}. Do not rerun the whole batch.`
                              : `批次在第 ${unresolved.stoppedBatch.stoppedIndex+1} 项停止。本次未尝试后续 ${unresolved.stoppedBatch.notAttempted} 项；不要重跑整个批次。`}
                            {unresolved.stoppedBatch.jobIds.length>0 && <> {lang==="en"?"Recorded job IDs: ":"已登记任务 ID："}<code>{unresolved.stoppedBatch.jobIds.join(", ")}</code></>}
                          </p>
                        )}
                        <div class="row">
                          <span class="mono" style={{ fontSize: "11.5px" }}>
                            提交键：<code>{unresolved?.stoppedBatch?.stoppedKey ?? uncertain}</code>
                          </span>
                          <div class="toolbar-group">
                            <button
                              class="btn sm"
                              disabled={unresolved?.stage === "checking" || !!(unresolved?.legacyBatchCount && !unresolved.stoppedBatch)}
                              onClick={() => void recoverWorkflowSubmission(selectedWf.id)}
                            >
                              {unresolved?.stoppedBatch ? (lang==="en" ? "Check stopped entry" : "核对停止的条目") : "按原提交键找回"}
                            </button>
                            {unresolved?.stage === "unrecorded" && (
                              <button
                                class="btn sm"
                                onClick={() => {
                                  if (attempt.current.get(selectedWf.id) !== unresolved) return;
                                  retryIntent.current.set(selectedWf.id, unresolved);
                                  updateAttempt(selectedWf.id);
                                  setStatusBanner(
                                    "未自动提交。再次运行时，仅在原参数、工作流版本和设备不变时复用原键。",
                                  );
                                }}
                              >
                                我已核实未提交，允许使用原键重试
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    )}

                    {skillDraft && (
                      <div class="panel-section">
                        <div class="row" style={{ marginBottom: "8px" }}>
                          <label class="inline-select-label">
                            按需读取 Skill 文件
                            <select
                              class="select"
                              value={skillDraft.file.relPath}
                              onChange={e=>void skillEditor.open(selectedWf.id,e.currentTarget.value,!!selectedWf.guarded)}
                            >
                              {[...new Set(["SKILL.md", ...selectedWf.skillFiles])].map((x) => (
                                <option key={x} value={x}>
                                  {x}
                                </option>
                              ))}
                            </select>
                          </label>
                          <button
                            class="btn primary sm"
                            disabled={skillDraft.file.readOnly || !skillDraft.loaded || skillDraft.saving}
                            onClick={()=>void skillEditor.save()}
                          >
                            {t(lang, "saveSkill")}
                          </button>
                        </div>
                        <textarea
                          readOnly={skillDraft.file.readOnly || !skillDraft.loaded || skillDraft.saving}
                          class="textarea"
                          style={{ minHeight: "160px" }}
                          value={skillDraft.content}
                          onInput={e=>skillEditor.edit(e.currentTarget.value)}
                        />
                      </div>
                    )}

                    {hasStaleUpload() && <p class="muted" role="status">{staleUploadHint}</p>}
                    <div class="run-dock">
                      <div class="toolbar-group">
                        <button
                          disabled={!formReady || editingBlocked || staleTemplate || selectedWf.guarded || working || Object.keys(uploadBlocks).length>0}
                          title={
                            selectedWf.guarded
                              ? "原版本模板为只读，可以调整本次参数运行。"
                              : undefined
                          }
                          class="btn sm"
                          onClick={()=>void saveWorkflowDefaults()}
                        >
                          {t(lang, "saveParams")}
                        </button>
                        <button
                          class={`btn sm ${skillDraft ? "primary" : ""}`}
                          disabled={!formIdentity}
                          onClick={() => {
                            if (skillDraft) skillEditor.close();
                            else void skillEditor.open(selectedWf.id,"SKILL.md",!!selectedWf.guarded);
                          }}
                        >
                          {t(lang, "skillTitle")}
                        </button>
                      </div>

                      <div class="toolbar-group" style={{ gap: "8px" }}>
                        <span class="muted">{t(lang, "batchCount")}</span>
                        <select
                          class="select"
                          style={{ width: "64px", padding: "4px 6px" }}
                          aria-label={lang === "en" ? "Batch count" : "批次数量"}
                          value={String(batchCount)}
                          onChange={(e) => {
                            editEpoch.current++;
                            const count = Number(e.currentTarget.value) || 1;
                            setBatchCount(count);
                            if (count===1) {
                              setStartPaused(false);setSeedStrategy("");setSeedKey("");
                            }
                          }}
                        >
                          {[1, 2, 3, 4, 6, 8].map((n) => (
                            <option key={n} value={n}>
                              {n}
                            </option>
                          ))}
                        </select>
                        <button
                          class="btn primary run-cta"
                          disabled={
                            !formReady ||
                            editingBlocked ||
                            staleTemplate ||
                            working ||
                            !!uncertain ||
                            Object.keys(uploadBlocks).length > 0
                          }
                          onClick={() => void doRun()}
                        >
                          <IconPlay size={12} />
                          {t(lang, "runNow")}
                        </button>
                      </div>
                    </div>
                  </section>
                )}
              </div>
            )}
          </>
        )}

        {/* TAB 3: ASSETS */}
        {tab === "assets" && (
          <>
            <div class="command-bar">
              <div class="segmented" role="group" aria-label="Asset media filter">
                {(["all", "image", "video", "audio"] as const).map((k) => (
                  <button
                    key={k}
                    class={`btn sm ${assetFilter === k ? "primary" : ""}`}
                    onClick={() => {
                      setAssetPage(firstPage);
                      setAssetFilter(k);
                    }}
                  >
                    {k === "all" ? t(lang, "all") : k.toUpperCase()}
                  </button>
                ))}
              </div>
              <div style={{ display: "flex", gap: "6px", flex: "1 1 160px", maxWidth: "320px", minWidth: 0 }}>
                <input
                  class="input"
                  placeholder="搜索文件名、模型或工作流..."
                  value={assetSearch}
                  maxLength={256}
                  onInput={(e) => {
                    setAssetPage(firstPage);
                    setAssetSearch(e.currentTarget.value);
                  }}
                />
                {assetSearch && (
                  <button
                    type="button"
                    class="btn ghost sm icon-only"
                    aria-label="Clear search"
                    onClick={() => {
                      setAssetPage(firstPage);
                      setAssetSearch("");
                    }}
                  >
                    ✕
                  </button>
                )}
                <button class="btn sm" onClick={() => void runJobAction("open_dir")}>
                  <IconFolder size={12} />
                  {t(lang, "openFolder")}
                </button>
              </div>
            </div>

            {(nextAssetOffset!==undefined || assetOffset>0 || (state?.assetTotal ?? 0)>(state?.assets.length ?? 0)) && (
              <nav class="pager" aria-label="生成资产翻页">
                <button
                  class="btn sm"
                  disabled={!assetOffset}
                  onClick={() => setAssetPage(current=>current.offset===assetOffset ? previousPage(current,assetWindow.current) : current)}
                >
                  上一页资产
                </button>
                <small class="mono muted">
                  {assetPageReady ? state?.assets.length ? `${assetOffset+1}–${assetOffset+state.assets.length}` : "0" : "…"} /{" "}
                  {state?.assetTotal}
                </small>
                <button
                  class="btn sm"
                  disabled={nextAssetOffset===undefined}
                  onClick={() => nextAssetOffset!==undefined && setAssetPage(current=>nextPage(current,assetOffset,nextAssetOffset))}
                >
                  下一页资产
                </button>
              </nav>
            )}

            {!assetPageReady ? pageStatus() : filteredAssets.length === 0 ? (
              <div class="card empty-state">
                <span class="empty-state-icon">
                  <IconAssets size={20} />
                </span>
                <p>{t(lang, "noAssets")}</p>
              </div>
            ) : (
              <div class="assets-grid">
                {filteredAssets.map((a) => {
                  const thumbnail=thumbnailFor(archiveIdentity(a));
                  return <div class="card asset-card" key={a.id}>
                    <button
                      type="button"
                      class="thumb-box"
                      aria-label={a.filename}
                      onClick={() => handleOpenLightbox(a,true)}
                    >
                      {a.kind === "image" && thumbnail ? (
                        <>
                          <img src={thumbnail} alt={a.filename} />
                          <span class="thumb-kind-badge">{a.kind.toUpperCase()}</span>
                        </>
                      ) : (
                        <>
                          {a.kind === "video" ? (
                            <IconVideo size={26} />
                          ) : a.kind === "audio" ? (
                            <IconAudio size={26} />
                          ) : (
                            <IconAssets size={26} />
                          )}
                          <span class="mono muted" style={{ fontSize: "11px" }}>
                            {a.kind?.toUpperCase() || "FILE"}
                          </span>
                        </>
                      )}
                    </button>
                    <div class="asset-title" title={a.filename}>
                      {a.filename}
                    </div>
                    <div class="asset-sub" title={a.workflowName}>
                      {a.workflowName}
                    </div>
                    <div class="row" style={{ marginTop: "2px" }}>
                      {a.workflowId && (
                        <button
                          class="btn sm"
                          onClick={() => {
                            const values=a.paramsSummary;
                            const next=values && Object.keys(values).length ? {id:a.workflowId!,values} : null;
                            if(next || applyAssetParams.current) setAssetParamEpoch(n=>n+1);
                            applyAssetParams.current=next;
                            setSelectedWfId(a.workflowId!);
                            setTab("workflows");
                          }}
                        >
                          {a.paramsSummary && Object.keys(a.paramsSummary).length ? t(lang,"reuseParams")
                            : lang==="en"?"Open workflow":"打开关联工作流"}
                        </button>
                      )}
                      {confirmDelete?.id===a.id && archiveTargetCurrent(confirmDelete) ? (
                        <button
                          class="btn danger sm"
                          onClick={() => {
                            setConfirmDelete(null);
                            void runJobAction("delete_asset", { assetId: a.id, confirm: true },
                              () => archiveTargetCurrent(confirmDelete));
                          }}
                        >
                          {t(lang, "confirmDelete")}
                        </button>
                      ) : (
                        <button class="btn ghost danger-hover sm" onClick={() => setConfirmDelete({
                          id:a.id, identity:archiveIdentity(a), visit:pageVisit.current.stamp, scope:scopeEpoch.current,
                        })}>
                          {t(lang, "delete")}
                        </button>
                      )}
                    </div>
                  </div>;
                })}
              </div>
            )}
          </>
        )}

        {/* TAB 4: SETTINGS */}
        {tab === "settings" && (
          <div class="grid-2">
            <div class="card" style={{ gridColumn: "1 / -1" }}>
              <div class="row" style={{ marginBottom: "10px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  <strong style={{ fontSize: "13.5px" }}>{t(lang, "updateTitle")}</strong>
                  <span class="endpoint-tag">
                    v{state?.pluginInfo?.version || version}
                  </span>
                  {state?.pluginInfo?.version && (state.pluginInfo.version !== version || state.pluginInfo.reloadPending || updateApplied?.requiresReload) && (
                    <span class="pill queued" title={`Running v${version} / Disk v${state.pluginInfo.version}`}>
                      {lang === "en" ? `Reload pending (running v${version})` : `待重载生效 (运行中 v${version})`}
                    </span>
                  )}
                  <span class="pill" title={updateCheck?.officialCommitSha ?? state?.pluginInfo?.officialCommitSha}>
                    {buildLabel(updateCheck?.localBuildKind ?? state?.pluginInfo?.buildKind)}
                  </span>
                  {state?.pluginInfo?.installMode && (
                    <span class="pill">{state.pluginInfo.installMode}</span>
                  )}
                  {state?.pluginInfo?.localCommitSha && (
                    <span class="endpoint-tag">
                      @{state.pluginInfo.localCommitSha.slice(0, 7)}
                    </span>
                  )}
                  {updateCheck && (
                    <span
                      class={`pill ${
                        updateCheck.updateAvailable
                          ? "running"
                          : updateCheck.updateReason === "local_ahead"
                            ? "queued"
                            : "completed"
                      }`}
                    >
                      {updateCheck.updateAvailable && updateCheck.remoteBuildKind === "experimental"
                        ? t(lang,"experimentalUpdate")
                        : updateCheck.updateReason === "version_newer" || updateCheck.updateReason === "branch_changed" || updateCheck.updateReason === "commit_unknown"
                        ? t(lang, "updateAvailable")
                        : updateCheck.updateReason === "commit_ahead"
                          ? t(lang, "updateCommitAhead")
                          : updateCheck.updateReason === "local_ahead"
                            ? t(lang, "updateLocalAhead")
                            : t(lang, updateCheck.updateReason==="version_match_only" ? "updateVersionMatchOnly" : "updateUpToDate")}
                    </span>
                  )}
                </div>

                <div class="toolbar-group" style={{ flexWrap: "wrap" }}>
                  <label>
                    {t(lang,"updateBranch")}
                    <input type="text" value={selectedUpdateBranch} placeholder="main" maxLength={120}
                      disabled={updateChecking || updateApplying}
                      onInput={e=>{setCurrentUpdateBranch(e.currentTarget.value.trim());setUpdateBranch(e.currentTarget.value);setUpdateCheck(null);setUpdateConfirm(null);}} />
                  </label>
                  <button
                    class="btn sm"
                    disabled={updateChecking || updateApplying || !selectedUpdateBranch.trim()}
                    onClick={() => void handleCheckUpdate()}
                  >
                    <IconRefresh size={12} />
                    {updateChecking ? t(lang, "checkingUpdate") : t(lang, "checkUpdate")}
                  </button>
                  {updateCheck?.updateAvailable && updateCheck.installMode !== "host-profile" && !updateCheck.gitOperation && updateCheck.remoteCommitSha &&
                    (updateConfirm ? (
                      <span style={{ display: "inline-flex", gap: "6px", alignItems: "center" }}>
                        <button class="btn sm" onClick={() => setUpdateConfirm(null)}>
                          {t(lang, "goBack")}
                        </button>
                        <button
                          class="btn primary sm"
                          disabled={updateApplying}
                          onClick={() => void handleApplyUpdate()}
                        >
                          <IconDownload size={12} />
                          {updateApplying ? t(lang, "applyingUpdate") : `${t(lang, "confirmApplyUpdate")} · ${updateCheck.branch}`}
                        </button>
                      </span>
                    ) : (
                      <button
                        class="btn primary sm"
                        disabled={updateApplying}
                        onClick={() => setUpdateConfirm(updateQuote)}
                      >
                        <IconDownload size={12} />
                        {t(lang, updateCheck.remoteBuildKind === "experimental" ? "experimentalUpdate" : "applyUpdate")}
                      </button>
                    ))}
                </div>
              </div>

              {updateCheck ? (
                <div class="kv-grid">
                  <span class="kv-key">目标仓库 / 分支</span>
                  <span class="kv-val">
                    {updateCheck.repository} ({updateCheck.branch})
                  </span>
                  <span class="kv-key">目标版本</span>
                  <span class="kv-val">
                    v{updateCheck.remoteVersion}
                    {` · ${buildLabel(updateCheck.remoteBuildKind)}`}
                    {updateCheck.remoteCommitSha ? ` · @${updateCheck.remoteCommitSha.slice(0, 7)}` : ""}
                  </span>
                  {updateCheck.remoteOfficialCommitSha && (
                    <><span class="kv-key">版本对应的正式提交</span>
                      <span class="kv-val mono" title={updateCheck.remoteOfficialCommitSha}>@{updateCheck.remoteOfficialCommitSha.slice(0,12)}</span></>
                  )}
                  {updateCheck.remoteCommitMessage && (
                    <>
                      <span class="kv-key">最新提交</span>
                      <span class="kv-val">{updateCheck.remoteCommitMessage}</span>
                    </>
                  )}
                  {updateCheck.pluginRoot && (
                    <>
                      <span class="kv-key">插件目录 / 模式</span>
                      <span class="kv-val">
                        {updateCheck.installMode} · {updateCheck.pluginRoot}
                      </span>
                    </>
                  )}
                  <span class="kv-key">检测时间</span>
                  <span class="kv-val">{updateCheck.checkedAt}</span>
                </div>
              ) : (
                <div class="muted" style={{ fontSize: "12px" }}>
                  选择官方仓库分支，检测版本号和提交。版本号相同也可更新到所选分支的新提交。
                </div>
              )}

              {updateCheck?.installMode === "git" && (updateCheck.dirty || (updateCheck.localBranch && updateCheck.localBranch !== updateCheck.branch)) && (
                <div class="panel-section" style={{ marginTop: "8px", borderColor: "var(--agy-warn)", fontSize: "11.5px" }}>
                  {updateCheck.dirty
                    ? "检测到 Git 工作区存在未提交修改，自动快进更新会被安全拦截；请先提交或暂存后再试。"
                    : `确认后将切换到 ${updateCheck.branch}。现有目标分支必须能够快进。`}
                </div>
              )}

              {updateCheck?.commitCheckNote && (
                <div class="muted" style={{ marginTop: "6px", fontSize: "11.5px" }}>
                  {updateCheck.commitCheckNote}
                </div>
              )}

              {updateApplied && (
                <div
                  class="panel-section"
                  style={{
                    marginTop: "10px",
                    borderColor: updateApplied.updated ? "var(--agy-success)" : "var(--agy-warn)",
                  }}
                >
                  <div style={{ fontWeight: 600, fontSize: "12px" }}>{updateApplied.message}</div>
                  {updateApplied.requiresReload && (
                    <div class="muted" style={{ marginTop: "4px", fontSize: "11.5px" }}>
                      {t(lang, "reloadNotice")}
                    </div>
                  )}
                  {updateApplied.manualCommands && updateApplied.manualCommands.length > 0 && (
                    <pre class="log-console" style={{ marginTop: "8px", maxHeight: "110px" }}>
                      {updateApplied.manualCommands.join("\n")}
                    </pre>
                  )}
                </div>
              )}
            </div>

            <div class="card">
              <div class="row" style={{ marginBottom: "12px" }}>
                <strong style={{ fontSize: "14px" }}>{t(lang, "tabSettings")}</strong>
                <span class="endpoint-tag">v{version}</span>
              </div>

              {state?.viewRecoveryAvailable === true && (
                <details
                  class="migration"
                  onToggle={(e) => {
                    if (!e.currentTarget.open) {
                      setShowCode(false);
                      setRestoreEntry(false);
                    }
                  }}
                >
                  <summary>无宿主会话标识的视图恢复码</summary>
                  <p>
                    此页面未绑定原对话。关闭前可保存自己的恢复码；在同一台设备、本地配置下重新打开同一
                    Studio 后，可找回此视图以前提交的任务。持码者也能访问这些记录。不要发到对话中；本页不自动保存或发送它。
                  </p>
                  <button class="btn sm" onClick={() => setShowCode(!showCode)}>
                    {showCode ? "隐藏我的恢复码" : "显示我的视图恢复码"}
                  </button>
                  {showCode && (
                    <label style={{ display: "block", marginTop: "8px" }}>
                      我的视图恢复码
                      <input
                        aria-label="我的视图恢复码"
                        readOnly
                        class="input mono"
                        value={revealViewCode()}
                        onFocus={(e) => e.currentTarget.select()}
                      />
                      <button
                        class="btn sm"
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(revealViewCode());
                            setStatusBanner("已复制到本机剪贴板。");
                          } catch {
                            setStatusBanner("宿主不允许写剪贴板，请手动选中恢复码复制。");
                          }
                        }}
                      >
                        复制视图恢复码
                      </button>
                    </label>
                  )}
                  <button
                    class="btn sm"
                    onClick={() => {
                      setRestoreEntry(!restoreEntry);
                      setShowCode(false);
                    }}
                  >
                    使用已保存的视图恢复码
                  </button>
                  {restoreEntry && (
                    <div style={{ marginTop: "8px" }}>
                      <label style={{ display: "block" }}>
                        输入已保存的视图恢复码
                        <input
                          ref={restoreInput}
                          type="password"
                          class="input"
                          autoComplete="off"
                          spellcheck={false}
                          maxLength={64}
                        />
                      </label>
                      <p>
                        将清除本页当前的表单、预览和选择，已有任务继续在后台运行。若希望稍后返回，请先保存当前码。不会转移旧版数据授权。
                      </p>
                      <button
                        class="btn primary sm"
                        onClick={() => {
                          try {
                            resumeViewCode(restoreInput.current?.value || "");
                            onResume();
                          } catch (e) {
                            setStatusBanner(e instanceof Error ? e.message : "无法恢复视图。");
                          }
                        }}
                      >
                        确认恢复此视图
                      </button>
                    </div>
                  )}
                </details>
              )}

              <details class="migration">
                <summary>恢复旧版数据（可选）</summary>
                <p>
                  如曾使用 0.1.x 安装包，可用原会话码将获授权的任务、模板与资产直接显示在本
                  Studio；不会复制文件或启动生成。
                </p>
                {state?.linkedLegacy ? (
                  <span class="pill completed" style={{ marginRight: "8px" }}>
                    已关联旧记录。
                  </span>
                ) : (
                  <label style={{ display: "block", marginBottom: "6px" }}>
                    旧版会话码
                    <input
                      class="input mono"
                      ref={legacyKey}
                      type="password"
                      autoComplete="off"
                      spellcheck={false}
                      maxLength={32}
                    />
                  </label>
                )}
                <button
                  class="btn sm"
                  disabled={!state || migrationBusy}
                  onClick={()=>void changeLegacyLink()}
                >
                  {state?.linkedLegacy ? "解除关联（不删除）" : "恢复此会话的记录"}
                </button>
              </details>

              <div class="form-stack">
                <div class="form-field">
                  <label>{t(lang, "settingsApiUrl")}</label>
                  <input
                    class="input mono"
                    aria-label={t(lang, "settingsApiUrl")}
                    disabled={savingSettings}
                    value={activeSettings.comfyUrl || ""}
                    onInput={(e) =>
                      setSettingsDraft((s) => ({
                        ...s,
                        comfyUrl: (e.target as HTMLInputElement).value,
                      }))
                    }
                  />
                </div>
                <div class="form-field">
                  <label>{t(lang, "settingsTimeout")}</label>
                  <input
                    class="input mono"
                    type="number"
                    aria-label={t(lang, "settingsTimeout")}
                    min={1}
                    max={86400}
                    step={1}
                    disabled={savingSettings}
                    value={
                      Number.isNaN(activeSettings.defaultTimeoutSec)
                        ? ""
                        : (activeSettings.defaultTimeoutSec ?? 300)
                    }
                    onInput={(e) =>
                      setSettingsDraft((s) => ({
                        ...s,
                        defaultTimeoutSec: e.currentTarget.valueAsNumber,
                      }))
                    }
                  />
                </div>
                <div class="form-field">
                  <label>{t(lang, "settingsNotify")}</label>
                  <select
                    class="select"
                    aria-label={t(lang, "settingsNotify")}
                    value={activeSettings.notifyMode || "none"}
                    disabled={savingSettings}
                    onChange={(e) => {
                      setNotifyApproval(undefined);
                      setSettingsDraft((s) => ({
                        ...s,
                        notifyMode: (e.target as HTMLSelectElement)
                          .value as PluginSettings["notifyMode"],
                      }));
                    }}
                  >
                    <option value="none">none — 仅后台记录与原生任务返回唤醒 (默认)</option>
                    <option value="sidecar_send_message">
                      sidecar_send_message — Sidecar 通过 agentapi 续接原对话
                    </option>
                    <option value="sidecar_new_conversation">
                      sidecar_new_conversation — Sidecar 启动新会话汇报完成
                    </option>
                  </select>
                </div>
                <label class="bool-toggle" style={{ width: "fit-content" }}>
                  <input
                    type="checkbox"
                    checked={Boolean(activeSettings.debugLogging)}
                    disabled={savingSettings}
                    onChange={(e) =>
                      setSettingsDraft((s) => ({
                        ...s,
                        debugLogging: (e.target as HTMLInputElement).checked,
                      }))
                    }
                  />
                  <span>{t(lang, "settingsDebug")}</span>
                </label>

                {visibleNotifyApproval && (
                  <div class="panel-section" role="group" aria-label="开启 Agent 完成通知" style={{ marginTop: 0 }}>
                    <p style={{ margin: "0 0 8px", fontSize: "12px" }}>
                      {visibleNotifyApproval.draft.notifyMode === "sidecar_new_conversation"
                        ? "完成后 Sidecar 可能启动新对话并唤起模型。"
                        : "完成后 Sidecar 可能续接原对话并唤起模型。"}
                      仍需本机操作人授权和有效绑定，已保存不等于已投递。
                    </p>
                    <div class="toolbar-group">
                      <button class="btn sm" disabled={savingSettings} onClick={() => setNotifyApproval(undefined)}>
                        暂不开启
                      </button>
                      <button class="btn primary sm" disabled={savingSettings} onClick={() => void saveSettings(visibleNotifyApproval)}>
                        确认保存完成通知策略
                      </button>
                    </div>
                  </div>
                )}

                <div class="toolbar-group" style={{ marginTop: "2px", gap: "8px" }}>
                  <button
                    class="btn primary sm"
                    disabled={!!visibleNotifyApproval || savingSettings}
                    onClick={() => void saveSettings()}
                  >
                    {t(lang, "settingsSave")}
                  </button>
                  <button
                    class="btn sm"
                    disabled={reconnectingDevice || !deviceCanConfirm}
                    onClick={() => void reconnectDevice()}
                  >
                    <IconRefresh size={12} />
                    {t(lang, "reconnectWs")}
                  </button>
                </div>
              </div>
            </div>

            <div class="card">
              <div class="row" style={{ marginBottom: "10px" }}>
                <strong style={{ fontSize: "14px" }}>{t(lang, "wsStatus")}</strong>
                <span class={`pill ${wsConnected ? "completed" : state?.ws.reconnecting ? "queued" : "failed"}`}>
                  {wsConnected
                    ? t(lang, "connected")
                    : state?.ws.reconnecting
                      ? t(lang, "reconnecting")
                      : t(lang, "disconnected")}
                </span>
              </div>

              <div class="kv-grid">
                <span class="kv-key">URL</span>
                <span class="kv-val">{state?.ws.url || "—"}</span>
                <span class="kv-key">ClientId</span>
                <span class="kv-val">{state?.ws.clientId || "—"}</span>
                <span class="kv-key">Last Event</span>
                <span class="kv-val">{state?.ws.lastEventAt || "—"}</span>
                <span class="kv-key">Reconnect</span>
                <span class="kv-val">{state?.ws.reconnectAttempt ?? 0}</span>
                <span class="kv-key">Archive Dir</span>
                <span class="kv-val">{state?.settings.outputArchiveDir || "—"}</span>
              </div>

              <details class="migration" style={{ marginTop: "10px" }}>
                <summary>操作人已授权的本地目录</summary>
                <div class="kv-grid" style={{ marginTop: "8px" }}>
                  <span class="kv-key">工作流</span>
                  <span class="kv-val">{state?.settings.comfyWorkflowsDir || "未配置"}</span>
                  <span class="kv-key">模型</span>
                  <span class="kv-val">{state?.settings.comfyModelsDir || "未配置"}</span>
                  <span class="kv-key">ComfyUI 输出</span>
                  <span class="kv-val">{state?.settings.comfyOutputDir || "未配置"}</span>
                </div>
                <small class="muted" style={{ display: "block", marginTop: "6px" }}>
                  修改授权目录请使用本机操作人配置入口；面板不能扩大文件权限。
                </small>
              </details>

              <div class="row" style={{ margin: "12px 0 6px" }}>
                <strong style={{ fontSize: "13px" }}>{t(lang, "logsTitle")}</strong>
                <button class="btn ghost sm" onClick={() => void runJobAction("clear_logs")}>
                  <IconTrash size={12} />
                  {t(lang, "clearLogs")}
                </button>
              </div>
              <pre class="log-console">
                {(state?.logs || []).length === 0
                  ? "—"
                  : (state?.logs || []).slice(-30).map((l, idx) => (
                      <div
                        key={idx}
                        class={
                          l.level === "error"
                            ? "log-line-error"
                            : l.level === "warn"
                              ? "log-line-warn"
                              : l.level === "debug"
                                ? "log-line-debug"
                                : ""
                        }
                      >
                        {`${l.ts.slice(11, 19)} [${l.level}] ${l.scope}: ${l.message}`}
                      </div>
                    ))}
              </pre>
            </div>
          </div>
        )}
      </main>

      {/* Import Workflow Modal */}
      {importModalOpen && tab==="workflows" && (
        <StudioModal label={lang === "en" ? "Import ComfyUI workflow JSON" : "导入 ComfyUI 工作流 JSON"}
          busy={importing} onDismiss={() => showImportDialog(false)}>
            <div class="modal-header">
              <strong style={{ fontSize: "15px" }}>{lang === "en" ? "Import ComfyUI workflow JSON" : "导入 ComfyUI 工作流 JSON"}</strong>
              <button class="btn ghost sm icon-only" autoFocus aria-label={lang === "en" ? "Close import" : "关闭导入窗口"}
                onClick={() => showImportDialog(false)}>
                ✕
              </button>
            </div>
            {renderStatusBanner(true)}
            <div class="form-stack">
              <div class="form-field">
                <input
                  class="input"
                  placeholder="工作流名称 (例如 FLUX 产品摄影)"
                  disabled={importing}
                  value={importName}
                  onInput={(e) => setImportName((e.target as HTMLInputElement).value)}
                />
              </div>
              <div class="param-grid">
                <label class="form-field">
                  <span>分类</span>
                  <input
                    class="input"
                    maxLength={100}
                    disabled={importing}
                    value={importCategory}
                    onInput={(e) => setImportCategory(e.currentTarget.value)}
                  />
                </label>
                <label class="form-field">
                  <span>标签（逗号分隔）</span>
                  <input
                    class="input"
                    maxLength={600}
                    disabled={importing}
                    value={importTags}
                    onInput={(e) => setImportTags(e.currentTarget.value)}
                  />
                </label>
              </div>
              <label class="form-field">
                <span>工作流说明 / 使用经验</span>
                <textarea
                  class="textarea"
                  maxLength={3000}
                  disabled={importing}
                  value={importNotes}
                  onInput={(e) => setImportNotes(e.currentTarget.value)}
                />
              </label>
              <textarea
                class="textarea"
                style={{ minHeight: "180px" }}
                disabled={importing}
                placeholder="粘贴 ComfyUI UI 导出 JSON 或 API Prompt JSON..."
                value={importJsonText}
                onInput={(e) => setImportJsonText((e.target as HTMLTextAreaElement).value)}
              />
            </div>
            <div class="modal-footer">
              <button class="btn sm" onClick={() => showImportDialog(false)}>
                {lang === "en" ? "Cancel" : "取消"}
              </button>
              <button class="btn primary sm" disabled={importing || !importJsonText.trim()} onClick={() => void handleImportJson()}>
                <IconUpload size={12} />
                导入并提取参数
              </button>
            </div>
        </StudioModal>
      )}

      {detailId && appRef.current && (
        <JobDetails
          key={JSON.stringify([detailId,scopeEpoch.current,!!state?.linkedLegacy])}
          app={appRef.current}
          id={detailId}
          lang={lang}
          deviceView={JSON.stringify([visibleTab.current.revision,deviceVisit.current,scopeEpoch.current,!!state?.linkedLegacy])}
          summary={state?.jobs.find((j) => j.id === detailId)}
          onClose={() => setDetailJob(null)}
          onAsset={(a) => handleOpenLightbox(a)}
        />
      )}

      {/* Asset Lightbox Modal */}
      {lightboxAsset && (
        <StudioModal label={lightboxAsset.filename} onDismiss={closeLightbox}>
            <div class="modal-header">
              <div style={{ minWidth: 0 }}>
                <strong style={{ fontSize: "14.5px", wordBreak: "break-all" }}>
                  {lightboxAsset.filename}
                </strong>
                <div class="muted" style={{ fontSize: "11.5px" }}>
                  {lightboxAsset.workflowName}
                </div>
              </div>
              <button class="btn ghost sm icon-only" autoFocus aria-label={lang === "en" ? "Close preview" : "关闭预览"}
                onClick={closeLightbox}>
                ✕
              </button>
            </div>

            {renderStatusBanner(true)}
            {lightboxOversized && (
              <p class="muted" role="status">{lang==="en"
                ? "This linked output is too large for a safe preview. Use Copy path or Open folder to view the original if it is available locally."
                : "此关联输出过大，无法安全预览。如果原文件位于本机，可复制路径或打开文件夹查看。"}</p>
            )}
            {lightboxAsset.kind === "image" && lightboxDataUrl && (
              <div class="lightbox-stage">
                <img key={lightboxDataUrl} src={lightboxDataUrl} alt={lightboxAsset.filename}
                  onLoad={()=>setDecodedPreview(lightboxDataUrl)} />
              </div>
            )}
            {lightboxAsset.kind === "video" && lightboxDataUrl && (
              <div class="lightbox-stage">
                <video src={lightboxDataUrl} controls />
              </div>
            )}
            {lightboxAsset.kind === "audio" && lightboxDataUrl && (
              <div class="panel-section" style={{ marginTop: 0 }}>
                <audio src={lightboxDataUrl} controls style={{ width: "100%" }} />
              </div>
            )}

            <div class="modal-meta">
              <div class="kv-grid">
                <span class="kv-key">工作流</span>
                <span class="kv-val">{lightboxAsset.workflowName}</span>
                <span class="kv-key">时间</span>
                <span class="kv-val">{lightboxAsset.createdAt || "—"}</span>
                <span class="kv-key">任务</span>
                <span class="kv-val">{lightboxAsset.jobId}</span>
                {lightboxAsset.modelSummary && (
                  <>
                    <span class="kv-key">模型</span>
                    <span class="kv-val">{lightboxAsset.modelSummary}</span>
                  </>
                )}
                {lightboxAsset.localPath && (
                  <>
                    <span class="kv-key">本地路径</span>
                    <span class="kv-val">{lightboxAsset.localPath}</span>
                  </>
                )}
              </div>
              {lightboxAsset.paramsSummary && (
                <details style={{ marginTop: "8px" }}>
                  <summary class="muted" style={{ cursor: "pointer" }}>
                    本次提交的参数
                  </summary>
                  <pre style={{ marginTop: "6px" }}>
                    {JSON.stringify(lightboxAsset.paramsSummary, null, 2).slice(0, 16000)}
                  </pre>
                </details>
              )}
            </div>

            {forgetError && <p role="alert" class="error-callout">{forgetError}</p>}
            <div class="modal-footer">
              {forgetId === lightboxAsset.id ? (
                <span
                  role="group"
                  style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}
                >
                  <small class="muted">不删除本机文件。移除后将不再显示在本插件资产库。</small>
                  <button class="btn sm" onClick={() => setForgetId("")}>
                    返回
                  </button>
                  <button
                    class="btn danger sm"
                    disabled={forgetPending}
                    onClick={() => void forgetLightboxIndex(lightboxAsset)}
                  >
                    确认仅移除索引
                  </button>
                </span>
              ) : (
                <button class="btn sm" disabled={forgetPending} onClick={() => setForgetId(lightboxAsset.id)}>
                  仅从资产库移除…
                </button>
              )}
              <button class="btn sm" onClick={() => void copyAssetPath(lightboxAsset)}>
                <IconCopy size={12} />
                {t(lang, "copyPath")}
              </button>
              {copyFallback && (
                <label class="form-field" style={{ width: "100%", marginTop: "6px" }}>
                  <span>请在本地复制（Ctrl+C）</span>
                  <input
                    class="input mono"
                    ref={(el) => {
                      el?.select();
                    }}
                    readOnly
                    value={copyFallback}
                  />
                </label>
              )}
              {lightboxAsset.kind === "image" &&
                supportsCurrentChatMessage &&
                appRef.current?.getHostCapabilities()?.message?.image &&
                (assetAttach ? (
                  <span
                    role="group"
                    style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}
                  >
                    <span class="muted">宿主模型可能读取所选图片。</span>
                    <button class="btn sm" onClick={() => setAssetAttach(false)}>
                      不发送
                    </button>
                    <button
                      class="btn primary sm"
                      disabled={!mayAttachPreview}
                      onClick={() => {
                        setAssetAttach(false);
                        void handleSendJobToAgent(
                          { id: lightboxAsset.jobId,
                            status: state?.jobs.find(job=>job.id===lightboxAsset.jobId)?.status },
                          {selectedOutput:lightboxAsset.id},
                        );
                      }}
                    >
                      确认发送所选图片
                    </button>
                  </span>
                ) : (
                  <button class="btn sm"
                    disabled={!mayAttachPreview}
                    onClick={() => setAssetAttach(true)}>
                    将所选图片附到当前对话…
                  </button>
                ))}
              {lightboxAsset.localPath && (
                <button
                  class="btn sm"
                  onClick={() =>
                    void handleOpenFileInAntigravity(lightboxAsset.jobId,
                      (lightboxAsset as AssetRecord&{outputId?:string}).outputId ?? lightboxAsset.id,lightboxTargetCurrent(lightboxAsset))
                  }
                >
                  {t(lang, "openInSidePane")}
                </button>
              )}
              {lightboxDataUrl && appRef.current?.getHostCapabilities()?.downloadFile && (
                <button
                  class="btn sm"
                  onClick={() => void downloadAsset(lightboxAsset)}
                >
                  <IconDownload size={12} />
                  {t(lang, "download")}
                </button>
              )}
              <button
                class="btn primary sm"
                onClick={() => void runJobAction("open_dir", { assetId: lightboxAsset.id },lightboxTargetCurrent(lightboxAsset))}
              >
                <IconFolder size={12} />
                {t(lang, "openFolder")}
              </button>
            </div>
        </StudioModal>
      )}
    </div>
  );
}

function StudioHost() {
  // One MCP Apps connection for this iframe. Changing a recovery bearer drops
  // all old component state/caches and listeners, never reusing old records.
  const [bridge]=useState(()=>createStudioApp("agy-comfyui-studio", undefined, {
    surface: "panel",
    maxWidth: 620,
    maxHeight: 680,
  }));
  const [epoch,setEpoch]=useState(0);
  useEffect(()=>()=>{void bridge.close().catch(()=>{});},[bridge]);
  return <StudioApp key={epoch} bridge={bridge} onResume={()=>setEpoch(v=>v+1)}/>;
}
render(<StudioHost />, document.body);
