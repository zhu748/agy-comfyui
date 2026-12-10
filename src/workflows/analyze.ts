import type { ComfyClient } from "../comfyui/client.js";
import type {
  WorkflowLoadAreaSlot,
  WorkflowParamSpec,
  WorkflowRecord,
  WorkflowValidationIssue,
  WorkflowValidationResult,
} from "../shared/types.js";
import { sanitizeSlug } from "../config/paths.js";
import { convertWorkflowToApi } from "./convert.js";
import { detectWorkflowFormat, findApiWorkflowCycle, isApiLink } from "./graph.js";
import { alignInstalledModelOptions } from "../scoped/library/graph.js";
import { neededModelFoldersForGraph, readModelFolders, workflowModelProblem, type ModelEvidence } from "./device-evidence.js";
export { neededModelFoldersForGraph };
export { alignInstalledModelOptions };
import { isWindowsDeviceName } from "./reference-name.js";
import { enrichWorkflowParamsLive, extractWorkflowParams } from "./params.js";
import { isKnownCoreMediaOutput, isKnownCoreOutput } from "./outputs.js";

const OUTPUT_NODE_PATTERNS = /SaveImage|PreviewImage|SaveAnimated|SaveVideo|SaveAudio|PreviewAudio|VHS_VideoCombine/i;

const DEFAULT_MODEL_FOLDERS = [
  "checkpoints",
  "loras",
  "vae",
  "diffusion_models",
  "unet",
  "text_encoders",
  "clip",
  "clip_vision",
  "audio_encoders",
  "controlnet",
  "upscale_models",
  "latent_upscale_models",
  "style_models",
  "gligen",
  "model_patches",
];

export interface AnalyzeContext extends ModelEvidence {
  objectInfo?: Record<string, any>;
}

export async function gatherAnalyzeContextForWorkflow(
  client?: ComfyClient,
  rawWorkflow?: Record<string, any>,
  signal?: AbortSignal,
): Promise<AnalyzeContext> {
  if (!client) return {};
  const target = client.getEndpointSignal();
  const readSignal = signal ? AbortSignal.any([target, signal]) : target;
  if (!rawWorkflow) return gatherAnalyzeContext(client, undefined, undefined, readSignal);
  let objectInfo: Record<string, any>;
  try {
    objectInfo = await client.getObjectInfo(undefined, readSignal);
  } catch {
    readSignal.throwIfAborted();
    return {};
  }
  let neededFolders: string[];
  try {
    const converted = convertWorkflowToApi(rawWorkflow, objectInfo);
    neededFolders = neededModelFoldersForGraph(converted.apiPrompt, objectInfo);
  } catch {
    // A conversion error cannot be fixed by fetching unrelated model lists.
    return { objectInfo };
  }
  if (neededFolders && neededFolders.length === 0) {
    return { objectInfo, modelsByFolder: {} };
  }
  return gatherAnalyzeContext(client, neededFolders, objectInfo, readSignal);
}

export async function gatherAnalyzeContext(
  client?: ComfyClient,
  neededFolders?: string[],
  preloadedObjectInfo?: Record<string, any>,
  signal?: AbortSignal,
): Promise<AnalyzeContext> {
  if (!client) return {};
  const ctx: AnalyzeContext = {};
  if (preloadedObjectInfo) {
    ctx.objectInfo = preloadedObjectInfo;
  } else {
    try {
      ctx.objectInfo = await client.getObjectInfo(undefined, signal);
    } catch {
      signal?.throwIfAborted();
      // offline or endpoint unavailable
    }
  }
  let targetFolders = neededFolders;
  if (!targetFolders) {
    let availableTypes: string[] = [];
    try {
      availableTypes = await client.getModelTypes(signal);
    } catch {
      signal?.throwIfAborted();
      // fallback to default folders when /models is unavailable
    }
    if (availableTypes.length > 0) {
      const availableSet = new Set(availableTypes);
      targetFolders = DEFAULT_MODEL_FOLDERS.filter((f) => availableSet.has(f));
    } else {
      targetFolders = ["checkpoints", "loras", "vae", "diffusion_models", "text_encoders", "clip_vision", "controlnet", "upscale_models"];
    }
  }
  ctx.modelsByFolder = await readModelFolders(client, targetFolders, signal);
  return ctx;
}

export function validateWorkflow(
  rawWorkflow: Record<string, any>,
  ctx: AnalyzeContext = {},
): WorkflowValidationResult {
  const { format, apiPrompt: converted } = convertWorkflowToApi(rawWorkflow, ctx.objectInfo);
  const apiPrompt = alignInstalledModelOptions(converted, ctx.objectInfo);
  const issues: WorkflowValidationIssue[] = [];
  const missingNodesSet = new Set<string>();
  const missingModels: WorkflowValidationResult["missingModels"] = [];
  const detectedMediaOutputs: string[] = [];
  const hasCatalog = ctx.objectInfo !== undefined && Object.keys(ctx.objectInfo).length > 0;
  let knownOutput = false;

  const nodeEntries = Object.entries(apiPrompt);
  if (nodeEntries.length === 0) {
    issues.push({
      severity: "error",
      code: "EMPTY_WORKFLOW",
      message: "Workflow contains zero executable nodes.",
    });
  }

  for (const [nodeId, node] of nodeEntries) {
    const classType = String(node?.class_type || "");
    if (!classType) {
      issues.push({
        severity: "error",
        code: "MISSING_CLASS_TYPE",
        nodeId,
        message: `Node ${nodeId} is missing class_type.`,
      });
      continue;
    }

    const def = ctx.objectInfo && Object.hasOwn(ctx.objectInfo, classType) ? ctx.objectInfo[classType] : undefined;
    const mediaOutput = def?.output_node !== false && (isKnownCoreMediaOutput(classType) || OUTPUT_NODE_PATTERNS.test(classType));
    knownOutput ||= mediaOutput || def?.output_node === true || (def?.output_node !== false && isKnownCoreOutput(classType));
    if (mediaOutput) detectedMediaOutputs.push(`${classType}#${nodeId}`);

    if (hasCatalog && !def) {
      missingNodesSet.add(classType);
      issues.push({
        severity: "error",
        code: "MISSING_NODE_TYPE",
        nodeId,
        nodeType: classType,
        message: `ComfyUI server does not have custom/node type "${classType}".`,
      });
    }

    const inputs = (node?.inputs || {}) as Record<string, any>;
    for (const [inputName, value] of Object.entries(inputs)) {
      // Check graph link integrity
      if (Array.isArray(value)) {
        let reason: string | undefined;
        if (!isApiLink(value)) {
          reason = "must be a [source node ID, non-negative integer output slot] pair";
        } else if (!Object.hasOwn(apiPrompt, value[0])) {
          reason = `references missing source node "${value[0]}"`;
        } else {
          const sourceType = apiPrompt[value[0]].class_type;
          const outputs = ctx.objectInfo && Object.hasOwn(ctx.objectInfo, sourceType)
            ? ctx.objectInfo[sourceType]?.output : undefined;
          if (Array.isArray(outputs) && value[1] >= outputs.length)
            reason = `references unavailable output slot ${value[1]} on source node "${value[0]}"`;
        }
        if (reason) {
          issues.push({
            severity: "error",
            code: "BROKEN_LINK",
            nodeId,
            nodeType: classType,
            inputName,
            message: `Node ${nodeId}.${inputName} ${reason}.`,
          });
        }
        continue;
      }

      const model = workflowModelProblem({ id: nodeId, classType, inputs, definition: def }, inputName, value, ctx);
      if (model) {
        issues.push(model.issue);
        if (model.missing) missingModels.push(model.missing);
      }
    }
  }

  const cycle = findApiWorkflowCycle(apiPrompt);
  if (cycle) {
    issues.push({
      severity: "error",
      code: "GRAPH_CYCLE",
      ...cycle,
      message: `Node ${cycle.nodeId}.${cycle.inputName} closes a workflow cycle. Fix the connection in ComfyUI and export the corrected graph.`,
    });
  }

  if (!knownOutput && nodeEntries.length > 0) {
    issues.push({
      severity: "warning",
      code: "NO_OUTPUT_NODE",
      message: "No SaveImage / PreviewImage / SaveVideo / SaveAudio node detected; ComfyUI may return empty outputs.",
    });
  }

  const hasError = issues.some((i) => i.severity === "error");
  return {
    valid: !hasError,
    format,
    nodeCount: nodeEntries.length,
    missingNodes: Array.from(missingNodesSet),
    missingModels,
    issues,
    detectedMediaOutputs,
    apiPrompt,
  };
}

export function enrichParamsWithObjectInfo(
  params: WorkflowParamSpec[],
  objectInfo?: Record<string, any>,
  apiPrompt?: Record<string, unknown>,
): WorkflowParamSpec[] {
  return enrichWorkflowParamsLive(params, objectInfo, apiPrompt);
}

export function inferWorkflowCategory(apiPrompt: Record<string, any>, loadArea: WorkflowLoadAreaSlot[]): string {
  return loadArea.some((slot) => slot.mediaType === "video") ||
    Object.values(apiPrompt).some((node) => /Video|Wan|Hunyuan/i.test(String(node?.class_type || "")))
    ? "video"
    : loadArea.some((slot) => slot.mediaType === "image")
      ? "img2img"
      : Object.values(apiPrompt).some((node) => /Audio/i.test(String(node?.class_type || "")))
        ? "audio"
        : "txt2img";
}

export function buildWorkflowRecord(options: {
  id?: string;
  name: string;
  category?: string;
  tags?: string[];
  description?: string;
  rawWorkflow: Record<string, any>;
  executionWorkflow?: Record<string, any>;
  objectInfo?: Record<string, any>;
  verified?: boolean;
  notes?: string;
}): WorkflowRecord {
  const converted = convertWorkflowToApi(options.executionWorkflow ?? options.rawWorkflow, options.objectInfo);
  if (options.executionWorkflow && converted.format !== "api")
    throw Error("Preset api_prompt.json must contain a ComfyUI API graph.");
  const format = options.executionWorkflow ? detectWorkflowFormat(options.rawWorkflow) : converted.format;
  const { apiPrompt } = converted;
  const extracted = extractWorkflowParams(apiPrompt, options.objectInfo);
  const params = enrichParamsWithObjectInfo(extracted.params, options.objectInfo, apiPrompt);
  const loadArea: WorkflowLoadAreaSlot[] = extracted.loadArea;
  const now = new Date().toISOString();
  // A duplicate workflow can have a suffix past the 64-char base slug.
  // Preserve existing canonical IDs during replace or preset round trips.
  const sourceId = options.id;
  const slug = sourceId && /^(?:[\p{L}\p{N}_-]{1,64}|[\p{L}\p{N}_-]{1,64}-[1-9][0-9]{0,13})$/u.test(sourceId)
    ? sourceId
    : sanitizeSlug(sourceId || options.name, "workflow");
  const id = isWindowsDeviceName(slug) ? `wf-${slug}` : slug;

  const inferredCategory = options.category || inferWorkflowCategory(apiPrompt, loadArea);

  return {
    id,
    name: options.name,
    category: inferredCategory,
    tags: options.tags || [inferredCategory, format],
    description:
      options.description ||
      `ComfyUI workflow (${format.toUpperCase()}, ${Object.keys(apiPrompt).length} nodes, ${params.length} parameters).`,
    sourceFormat: format,
    createdAt: now,
    updatedAt: now,
    rawWorkflow: options.rawWorkflow,
    apiPrompt,
    params,
    loadArea,
    skillId: `wf-${id}`,
    verified: options.verified ?? false,
    notes: options.notes,
  };
}
