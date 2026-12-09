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
import { extractWorkflowParams } from "./params.js";

const OUTPUT_NODE_PATTERNS = /SaveImage|PreviewImage|SaveAnimated|SaveVideo|SaveAudio|VHS_VideoCombine/i;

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
  control_net_name: ["controlnet"],
  model_name: ["upscale_models", "sams", "facerestore_models"],
  style_model_name: ["style_models"],
  gligen_name: ["gligen"],
};

const CLASS_INPUT_TO_FOLDER: Record<string, Record<string, string[]>> = {
  CLIPVisionLoader: { clip_name: ["clip_vision"] },
  UpscaleModelLoader: { model_name: ["upscale_models"] },
  ControlNetLoader: { control_net_name: ["controlnet"] },
  DiffControlNetLoader: { control_net_name: ["controlnet"] },
  StyleModelLoader: { style_model_name: ["style_models"] },
  GLIGENLoader: { gligen_name: ["gligen"] },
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
  "controlnet",
  "upscale_models",
  "style_models",
  "gligen",
];

function getModelFoldersForInput(classType: string, inputName: string): string[] | undefined {
  return CLASS_INPUT_TO_FOLDER[classType]?.[inputName] || MODEL_INPUT_TO_FOLDER[inputName];
}

export interface AnalyzeContext {
  objectInfo?: Record<string, any>;
  modelsByFolder?: Record<string, string[]>;
}

export async function gatherAnalyzeContext(
  client?: ComfyClient,
  neededFolders?: string[],
): Promise<AnalyzeContext> {
  if (!client) return {};
  const ctx: AnalyzeContext = {};
  try {
    ctx.objectInfo = await client.getObjectInfo();
  } catch {
    // offline or endpoint unavailable
  }
  let targetFolders = neededFolders;
  if (!targetFolders) {
    let availableTypes: string[] = [];
    try {
      availableTypes = await client.getModelTypes();
    } catch {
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
  await Promise.all(
    targetFolders.map(async (folder) => {
      try {
        modelsByFolder[folder] = await client.getModels(folder);
      } catch {
        // ignore missing folders
      }
    }),
  );
  ctx.modelsByFolder = modelsByFolder;
  return ctx;
}

export function validateWorkflow(
  rawWorkflow: Record<string, any>,
  ctx: AnalyzeContext = {},
): WorkflowValidationResult {
  const { format, apiPrompt } = convertWorkflowToApi(rawWorkflow, ctx.objectInfo);
  const issues: WorkflowValidationIssue[] = [];
  const missingNodesSet = new Set<string>();
  const missingModels: WorkflowValidationResult["missingModels"] = [];
  const detectedMediaOutputs: string[] = [];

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

    if (OUTPUT_NODE_PATTERNS.test(classType)) {
      detectedMediaOutputs.push(`${classType}#${nodeId}`);
    }

    if (ctx.objectInfo && Object.keys(ctx.objectInfo).length > 0 && !(classType in ctx.objectInfo)) {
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
      if (Array.isArray(value) && value.length >= 2) {
        const targetId = String(value[0]);
        if (!(targetId in apiPrompt)) {
          issues.push({
            severity: "error",
            code: "BROKEN_LINK",
            nodeId,
            nodeType: classType,
            inputName,
            message: `Node ${nodeId}.${inputName} links to missing node "${targetId}".`,
          });
        }
        continue;
      }

      // Check local model file existence when live model lists are available
      const modelFolders = getModelFoldersForInput(classType, inputName);
      if (typeof value === "string" && value.trim() && modelFolders && ctx.modelsByFolder) {
        const availableLists = modelFolders
          .map((f) => ctx.modelsByFolder?.[f])
          .filter((arr): arr is string[] => Array.isArray(arr));
        if (availableLists.length > 0) {
          const normalizedTarget = value.replace(/\\/g, "/");
          const found = availableLists.some((list) =>
            list.some((item) => item.replace(/\\/g, "/") === normalizedTarget),
          );
          if (!found) {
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

  if (detectedMediaOutputs.length === 0 && nodeEntries.length > 0) {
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
): WorkflowParamSpec[] {
  if (!objectInfo) return params;
  return params.map((p) => {
    const def = objectInfo[p.nodeType];
    const spec = def?.input?.required?.[p.inputName] || def?.input?.optional?.[p.inputName];
    if (!Array.isArray(spec)) return p;
    const updated = { ...p };
    if (Array.isArray(spec[0])) {
      updated.choices = spec[0].map(String);
    } else if (spec[1] && typeof spec[1] === "object") {
      if (typeof spec[1].min === "number") updated.min = spec[1].min;
      if (typeof spec[1].max === "number") updated.max = spec[1].max;
      if (typeof spec[1].step === "number") updated.step = spec[1].step;
    }
    return updated;
  });
}

export function buildWorkflowRecord(options: {
  id?: string;
  name: string;
  category?: string;
  tags?: string[];
  description?: string;
  rawWorkflow: Record<string, any>;
  objectInfo?: Record<string, any>;
  verified?: boolean;
  notes?: string;
}): WorkflowRecord {
  const { format, apiPrompt } = convertWorkflowToApi(options.rawWorkflow, options.objectInfo);
  const extracted = extractWorkflowParams(apiPrompt);
  const params = enrichParamsWithObjectInfo(extracted.params, options.objectInfo);
  const loadArea: WorkflowLoadAreaSlot[] = extracted.loadArea;
  const now = new Date().toISOString();
  const id = sanitizeSlug(options.id || options.name, "workflow");

  const inferredCategory =
    options.category ||
    (loadArea.some((l) => l.mediaType === "video") ||
    Object.values(apiPrompt).some((n: any) => /Video|Wan|Hunyuan/i.test(String(n?.class_type || "")))
      ? "video"
      : loadArea.some((l) => l.mediaType === "image")
        ? "img2img"
        : Object.values(apiPrompt).some((n: any) => /Audio/i.test(String(n?.class_type || "")))
          ? "audio"
          : "txt2img");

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
