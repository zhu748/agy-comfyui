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
import { alignInstalledModelOptions, resolveInstalledModelName, safeComfyName } from "../scoped/library/graph.js";
import { resolveWorkflowInputSpec } from "./input-schema.js";
export { alignInstalledModelOptions };
import { isWindowsDeviceName } from "./reference-name.js";
import { enrichWorkflowParamsLive, extractWorkflowParams } from "./params.js";
import { isKnownCoreMediaOutput, isKnownCoreOutput } from "./outputs.js";

const OUTPUT_NODE_PATTERNS = /SaveImage|PreviewImage|SaveAnimated|SaveVideo|SaveAudio|PreviewAudio|VHS_VideoCombine/i;

const MODEL_INPUT_TO_FOLDER: Record<string, string[]> = {
  ckpt_name: ["checkpoints"],
  unet_name: ["diffusion_models", "unet"],
  diffusion_model: ["diffusion_models", "unet"],
  vae_name: ["vae"],
  lora_name: ["loras"],
  clip_name: ["text_encoders", "clip"],
  clip_name1: ["text_encoders", "clip"],
  clip_name2: ["text_encoders", "clip"],
  clip_name3: ["text_encoders", "clip"],
  clip_name4: ["text_encoders", "clip"],
  audio_encoder_name: ["audio_encoders"],
  control_net_name: ["controlnet"],
  model_name: ["upscale_models", "latent_upscale_models", "sams", "facerestore_models", "model_patches"],
  style_model_name: ["style_models"],
  gligen_name: ["gligen"],
  hypernetwork_name: ["hypernetworks"],
  photomaker_model_name: ["photomaker"],
  ipadapter_file: ["ipadapter"],
};

const CLASS_INPUT_TO_FOLDER: Record<string, Record<string, string[]>> = {
  CheckpointLoader: { ckpt_name: ["checkpoints"] },
  unCLIPCheckpointLoader: { ckpt_name: ["checkpoints"] },
  UNETLoader: { unet_name: ["diffusion_models", "unet"] },
  VAELoader: { vae_name: ["vae"] },
  CLIPLoader: { clip_name: ["text_encoders", "clip"] },
  DualCLIPLoader: { clip_name1: ["text_encoders", "clip"], clip_name2: ["text_encoders", "clip"] },
  TripleCLIPLoader: { clip_name1: ["text_encoders", "clip"], clip_name2: ["text_encoders", "clip"], clip_name3: ["text_encoders", "clip"] },
  QuadrupleCLIPLoader: { clip_name1: ["text_encoders", "clip"], clip_name2: ["text_encoders", "clip"], clip_name3: ["text_encoders", "clip"], clip_name4: ["text_encoders", "clip"] },
  CLIPVisionLoader: { clip_name: ["clip_vision"] },
  AudioEncoderLoader: { audio_encoder_name: ["audio_encoders"] },
  LoraLoader: { lora_name: ["loras"] },
  LoraLoaderModelOnly: { lora_name: ["loras"] },
  UpscaleModelLoader: { model_name: ["upscale_models"] },
  LatentUpscaleModelLoader: { model_name: ["latent_upscale_models", "upscale_models"] },
  ModelPatchLoader: { model_name: ["model_patches"] },
  QwenImageDiffsynthControlnet: { model_name: ["model_patches"] },
  ControlNetLoader: { control_net_name: ["controlnet"] },
  DiffControlNetLoader: { control_net_name: ["controlnet"] },
  StyleModelLoader: { style_model_name: ["style_models"] },
  GLIGENLoader: { gligen_name: ["gligen"] },
  HypernetworkLoader: { hypernetwork_name: ["hypernetworks"] },
  PhotoMakerLoader: { photomaker_model_name: ["photomaker"] },
};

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

function getModelFoldersForInput(classType: string, inputName: string): string[] | undefined {
  const byClass = Object.hasOwn(CLASS_INPUT_TO_FOLDER, classType) ? CLASS_INPUT_TO_FOLDER[classType] : undefined;
  if (byClass && Object.hasOwn(byClass, inputName)) return byClass[inputName];
  return Object.hasOwn(MODEL_INPUT_TO_FOLDER, inputName) ? MODEL_INPUT_TO_FOLDER[inputName] : undefined;
}

function declaredModelChoices(def: unknown, input: string, values: Record<string, unknown>): readonly unknown[] | undefined {
  const { spec } = resolveWorkflowInputSpec(def, input, key => Object.hasOwn(values, key) ? values[key] : undefined);
  if (!Array.isArray(spec)) return undefined;
  const choices = Array.isArray(spec[0]) ? spec[0] : spec[0] === "COMBO" ? spec[1]?.options : undefined;
  // A declared empty enum is definitive. Mixed choices may still contain
  // string names; never replace the node's contract with a folder list.
  return Array.isArray(choices) ? choices : undefined;
}

export interface AnalyzeContext {
  objectInfo?: Record<string, any>;
  modelsByFolder?: Record<string, string[]>;
}

/** Determine only the model folders needed to validate a specific API graph against objectInfo. */
export function neededModelFoldersForGraph(
  apiPrompt: Record<string, any>,
  objectInfo?: Record<string, any>,
): string[] {
  const folders = new Set<string>();
  for (const node of Object.values(apiPrompt || {})) {
    if (!node || typeof node !== "object") continue;
    const classType = String((node as any).class_type || "");
    if (!classType) continue;
    const def = objectInfo && Object.hasOwn(objectInfo, classType) ? objectInfo[classType] : undefined;
    const inputs = (node as any).inputs || {};
    for (const [inputName, value] of Object.entries(inputs)) {
      if (typeof value !== "string") continue;
      const mappedFolders = getModelFoldersForInput(classType, inputName);
      if (!mappedFolders || mappedFolders.length === 0) continue;
      const declared = declaredModelChoices(def, inputName, inputs);
      // Do not query generic folders if this node explicitly declares zero choices.
      if (declared === undefined) {
        for (const f of mappedFolders) folders.add(f);
      }
    }
  }
  return Array.from(folders);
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
  const modelsByFolder: Record<string, string[]> = {};
  if (targetFolders.length > 0) {
    await Promise.all(
      targetFolders.map(async (folder) => {
        try {
          modelsByFolder[folder] = await client.getModels(folder, signal);
        } catch {
          signal?.throwIfAborted();
          // ignore missing folders
        }
      }),
    );
  }
  ctx.modelsByFolder = modelsByFolder;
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

      // Check local model file existence when live model lists are available
      const modelFolders = getModelFoldersForInput(classType, inputName);
      if (typeof value === "string" && value.trim() && modelFolders) {
        // The node may customize /models or use a different folder alias. Its own live
        // input choices are the executable contract, not the generic folder catalog.
        const declared = declaredModelChoices(def, inputName, inputs);
        const availableLists = modelFolders
          .map((f) => ctx.modelsByFolder?.[f])
          .filter((arr): arr is string[] => Array.isArray(arr));
        if (declared !== undefined || availableLists.length > 0) {
          const match = declared === undefined ? undefined : resolveInstalledModelName(value, declared);
          const normalizedTarget = value.replaceAll("\\", "/");
          const found = match
            ? match.state === "exact"
            : safeComfyName(value) && availableLists.some(list => list.some(item =>
                safeComfyName(item) && item.replaceAll("\\", "/") === normalizedTarget));
          if (!found) {
            if (match?.state === "ambiguous" || match?.state === "separator_alias") {
              const ambiguous = match.state === "ambiguous";
              issues.push({
                severity: "error",
                code: ambiguous ? "AMBIGUOUS_MODEL_NAME" : "MODEL_NAME_REQUIRES_ADVERTISED_SPELLING",
                nodeId, nodeType: classType, inputName,
                message: ambiguous
                  ? "More than one installed model spelling matches this input. Select one exact choice from the node's live model list."
                  : "Select the exact model name advertised by this input. The workflow's spelling does not match the live choice.",
              });
              continue;
            }
            missingModels.push({
              nodeId,
              inputName,
              value,
              modelType: modelFolders[0],
            });
            issues.push({
              severity: "error",
              code: "MISSING_MODEL",
              nodeId,
              nodeType: classType,
              inputName,
              message: `Model "${value}" for ${classType}.${inputName} not found in ComfyUI (${modelFolders.join("/")}).`,
            });
          }
        }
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
