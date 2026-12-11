export type UiLanguage = "zh-CN" | "en";

export type RunMode = "sync" | "async";

export type JobStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "canceled"
  | "unresolved";

export type NotifyMode =
  | "none"
  | "sidecar_send_message"
  | "sidecar_new_conversation";

export interface NativeNoticePlan {
  mode: Exclude<NotifyMode, "none">;
  epoch: string; // Revoked by notification-mode OFF/changes.
  bindingTag: string; // Opaque revision only; contains no conversation ID, project ID or bearer.
}
export interface NativeDelivery {
  status: "attempted" | "accepted" | "not_sent" | "unknown";
  at: string;
  reason?:
    | "agentapi_missing"
    | "agentapi_exit_or_timeout"
    | "revoked_or_stopped"
    | "no_authorized_receipt";
}
export interface ComfyEndpointDiscovery {
  url: string;
  source: "manual" | "port_lock" | "env" | "probe";
  port: number;
  pid?: number;
  installationName?: string;
  timestamp?: number;
  reachable: boolean;
  latencyMs?: number;
  error?: string;
}

export interface ComfySystemStats {
  system?: {
    os?: string;
    comfyui_version?: string;
    python_version?: string;
    pytorch_version?: string;
    required_frontend_version?: string;
    installed_templates_version?: string;
    required_templates_version?: string;
    embedded_python?: boolean;
    ram_total?: number;
    ram_free?: number;
  };
  devices?: Array<{
    name: string;
    type: string;
    index?: number;
    vram_total?: number;
    vram_free?: number;
    torch_vram_total?: number;
    torch_vram_free?: number;
  }>;
}

export type MediaKind = "image" | "video" | "audio" | "unknown";

export interface ComfyMediaRef {
  filename: string;
  subfolder: string;
  type: "output" | "input" | "temp";
  nodeId?: string;
  nodeIds?: string[]; // multiple nodes may reference one physical Comfy output
  kind?: MediaKind;
  format?: string;
}

export interface JobOutputMedia extends ComfyMediaRef {
  id: string;
  mimeType: string;
  sizeBytes?: number;
  localPath?: string;
  width?: number;
  height?: number;
  createdAt: string;
}

export interface JobPreviewFrame {
  nodeId?: string;
  mimeType: string;
  dataUrl: string;
  updatedAt: string;
  promptId?: string;
}

export interface JobNodeProgressState {
  value: number;
  max: number;
  state: string;
  displayNodeId?: string;
  realNodeId?: string;
}

export interface JobProgress {
  percent: number | null; // null when indeterminate (e.g. VAE decode or no max steps)
  isDeterminate: boolean;
  label: string;
  step?: number;
  maxSteps?: number;
  currentNodeId?: string;
  currentNodeTitle?: string;
  currentNodeType?: string;
  queuePosition?: number;
  cachedNodeCount?: number;
  executedNodeCount?: number;
  totalNodes?: number;
  /** Internal native lower-bound evidence (legacy summary numbers were unverified). */
  nativeNodeCountEvidence?: { cached?: number; processed: number };
  nodeStates?: Record<string, JobNodeProgressState>;
}

export interface JobNodeText {
  nodeId: string;
  nodeTitle?: string;
  text: string;
  updatedAt: string;
  completeness?: "complete" | "truncated"; // absent in older snapshots
  sourceUnits?: number; // exact observed source length, when available
  source?: "websocket" | "history";
  conflictingSnapshot?: true;
}

export interface JobTextRetention {
  version: 1;
  /** Bounded exact IDs whose captured text was not kept or was archived away. */
  evictedNodeIds: string[];
  olderEvictions: boolean;
  legacyUnknown?: true;
}

export interface ComfyJob {
  managedBatchId?: string; // internal linkage used to retain terminal evidence through pruning
  archiveIndexOnly?: boolean; // limited identity retained for archived assets after job-history pruning
  pendingAckSearchStoppedAt?: string; // exhausted bounded ID recovery; manual recheck remains available
  origin?: "external";
  submissionStatus?: "accepted" | "rejected";
  submissionIssues?: { nodeId: string; code?: string; message: string }[];
  outputNodes?: string[];
  pendingPromptAck?: boolean; // set before POST; retained until server identity is proven

  studioScope?: string; // trusted native Studio context; not an MCP credential
  receiptKeepUntil?: number; // keep metadata while a native read-only receipt is valid
  historySignalAt?: string; // durable, non-authoritative end hint for targeted history recovery
  observedMediaNodes?: string[]; // bounded evidence from this job's executed events, before history is committed
  observedMediaKeys?: string[]; // bounded hashes of exact (node, type, subfolder, filename) references
  pendingTerminalOutputs?: true; // failed/interrupted device execution can publish outputs after its terminal event
  revision?: number; // monotonic v1-compatible revision for event/recovery arbitration
  id: string; // stable internal agy-comfyui job ID
  comfyUrl?: string; // Comfy instance pinned when this job was submitted
  comfyEndpointInferred?: true; // legacy recovery default, not proof for a queue row binding
  promptId: string; // UUID pre-assigned for ComfyUI /prompt & WS correlation
  clientId: string; // WebSocket clientId active at submission
  conversationId?: string; // _meta["antigravity.google/root_conversation_id"]
  workflowId?: string;
  workflowName: string;
  mode: RunMode;
  status: JobStatus;
  progress: JobProgress;
  paramsUsed?: Record<string, unknown>;
  promptGraph?: Record<string, any>;
  outputs: JobOutputMedia[];
  textOutputs?: JobNodeText[];
  textRetention?: JobTextRetention;
  preview?: JobPreviewFrame;
  error?: {
    message: string;
    nodeId?: string;
    nodeType?: string;
    exceptionType?: string;
    traceback?: string[];
  };
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  notifiedAgent?: boolean;
  noticePlan?: NativeNoticePlan;
  notificationDelivery?: NativeDelivery;
  requeuedFromJobId?: string;
}

export type WorkflowFormat = "api" | "ui";

export type ParamKind =
  | "positive_prompt"
  | "negative_prompt"
  | "seed"
  | "steps"
  | "cfg"
  | "sampler"
  | "scheduler"
  | "denoise"
  | "width"
  | "height"
  | "batch_size"
  | "frames"
  | "fps"
  | "model"
  | "vae"
  | "lora"
  | "image"
  | "video"
  | "audio"
  | "number"
  | "string"
  | "boolean";

export interface WorkflowParamSpec {
  key: string; // unique param key e.g. "positive_prompt", "node_3_seed"
  label: string;
  labelZh: string;
  kind: ParamKind;
  valueType: "string" | "number" | "integer" | "boolean";
  nodeId: string;
  nodeType: string;
  nodeTitle?: string;
  inputName: string;
  defaultValue: unknown;
  currentValue?: unknown;
  required?: boolean;
  min?: number;
  max?: number;
  step?: number;
  /** An exposed selector observed in the device's V3 input schema. Saved hints
   * only trigger another live read; they never authorize discarding a field. */
  dynamicSelector?: true;
  choices?: string[];
  loadAreaSlot?: string; // mapped load area slot for media inputs e.g. "image_1"
  description?: string;
}

export interface WorkflowLoadAreaSlot {
  slotId: string; // e.g. "image_1", "video_1", "audio_1"
  mediaType: "image" | "video" | "audio";
  label: string;
  nodeId: string;
  nodeType: string;
  inputName: string;
  filename?: string;
}

export interface WorkflowRecord {
  id: string; // slug id e.g. "flux-product-photo"
  name: string;
  category: string;
  tags: string[];
  description: string;
  sourceFormat: WorkflowFormat;
  createdAt: string;
  updatedAt: string;
  rawWorkflow: Record<string, any>; // original JSON preserved
  apiPrompt: Record<string, any>; // validated/converted API format
  params: WorkflowParamSpec[];
  loadArea: WorkflowLoadAreaSlot[];
  skillId?: string;
  verified?: boolean;
  notes?: string;
}

export interface WorkflowValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  nodeId?: string;
  nodeType?: string;
  inputName?: string;
}

export interface WorkflowValidationResult {
  valid: boolean;
  format: WorkflowFormat;
  nodeCount: number;
  missingNodes: string[];
  missingModels: Array<{
    nodeId: string;
    inputName: string;
    value: string;
    modelType?: string;
  }>;
  issues: WorkflowValidationIssue[];
  detectedMediaOutputs: string[];
  apiPrompt: Record<string, any>;
}

export interface AssetRecord extends JobOutputMedia {
  studioScope?: string; // preserve origin when old job metadata is pruned
  jobId: string;
  promptId: string;
  workflowId?: string;
  workflowName: string;
  paramsSummary?: Record<string, unknown>;
  modelSummary?: string;
  conversationId?: string;
}

export interface LogEntry {
  ts: string;
  level: "debug" | "info" | "warn" | "error";
  scope: string;
  message: string;
  data?: unknown;
}

export interface PluginSettings {
  comfyUrl: string; // default "http://127.0.0.1:8188"
  autoDetect: boolean;
  allowRemote: boolean; // security boundary: default false (loopback only)
  extraAllowedDirs: string[]; // user-approved extra local folders for reading/writing media
  outputArchiveDir: string; // managed local archive inside PLUGIN_DATA
  archiveOutputs: boolean; // keep a local media copy in addition to the device output
  comfyOutputDir?: string; // optional explicit ComfyUI output dir for local open/cleanup
  comfyModelsDir?: string;
  comfyWorkflowsDir?: string;
  defaultTimeoutSec: number;
  language: UiLanguage;
  notifyMode: NotifyMode; // default "none" - must NEVER auto-start new sessions unless user opts in
  autoWakeOriginalConversation: boolean; // default false; wait_job wakes directly via MCP return
  debugLogging: boolean;
  wsReconnectMaxDelayMs: number;
}

export interface StoreSnapshot {
  notificationEpoch?: string;
  version: 1;
  settings: PluginSettings;
  workflows: Record<string, WorkflowRecord>;
  jobs: Record<string, ComfyJob>;
  assets: Record<string, AssetRecord>;
  pendingWakeups: Array<{
    jobId: string;
    promptId: string;
    conversationId?: string;
    workflowName: string;
    status: JobStatus;
    createdAt: string;
  }>;
}

export interface WsStatusSnapshot {
  connected: boolean;
  reconnecting: boolean;
  url?: string;
  clientId: string;
  queueRemaining: number;
  lastEventAt?: string;
  lastError?: string;
  reconnectAttempt: number;
  serverFeatures?: Record<string, unknown>;
}

export interface ExternalExecutionSnapshot {
  promptId: string;
  currentNodeId?: string;
  step?: number;
  maxSteps?: number;
  percent: number | null;
  label: string;
  startedAt: string;
  updatedAt: string;
}
