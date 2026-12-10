export type Workflow = Record<
  string,
  { class_type: string; inputs: Record<string, unknown>; _meta?: Record<string, unknown> }
>;
export type JobStatus =
  | 'submitting'
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'unknown';
export type JobPhase = JobStatus;
export const phase = (status: JobStatus) => status;
export type MediaKind = 'image' | 'video' | 'audio' | 'other';
export interface OutputRef {
  id: string;
  filename: string;
  subfolder: string;
  type: 'output' | 'temp';
  nodeId: string;
  kind: MediaKind;
  mime: string;
}
export interface BytesMedia {
  bytes: Buffer;
  mime: string;
  filename: string;
}
export interface Job {
  id: string;
  scope: string;
  promptId?: string;
  label: string;
  workflowId?: string;
  /** Exact parent of an explicit retry. Never copied to the Comfy request. */
  retryOfJobId?: string;
  params?: Record<string, unknown>;
  status: JobStatus;
  nodeId?: string;
  nodeType?: string;
  step?: number;
  totalSteps?: number;
  nodePercent?: number;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  finishedAt?: number;
  hasPreview: boolean;
  previewRevision?: number;
  outputs: OutputRef[];
  error?: string;
  cachedNodes: string[];
  cancelRequested?: boolean;
}
/** Internal host grant; it must never appear on the public Job or in the ComfyUI request. */
export const validNotificationTag = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,145}$/.test(v);
export interface RunInput {
  /** Internal retry provenance, not an agent-supplied workflow parameter. */
  retryOfJobId?: string;
  workflow: Workflow;
  workflowId?: string;
  label?: string;
  params?: Record<string, unknown>;
  scope: string;
  idempotencyKey?: string;
  /** Display-only resolved settings; raw params remain the idempotency input. */
  effectiveParams?: Record<string, unknown>;
  notificationTag?: string;
}
export interface EngineOptions {
  dataDir: string;
  projectId?: string;
  baseUrl?: string;
  requestTimeoutMs?: number;
  connectTimeoutMs?: number;
  previewLimit?: number;
}
export interface StoredJob {
  job: Job;
  graph: Workflow;
  key?: string;
  signature: string;
  server: string;
  requestSent?: boolean;
  acknowledged?: boolean;
  /** Only jobs admitted by a text-capable engine persist its separate text record. */
  textCaptureVersion?: 1;
  effectiveParams?: Record<string, unknown>;
  historyComplete?: boolean;
  /** Device execution failed or was interrupted; late history may contain earlier node outputs. */
  pendingTerminalOutputs?: true;
  queuedCancel?: boolean;
  notificationTag?: string;
}
export interface WaitOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (j: Job) => void;
}
