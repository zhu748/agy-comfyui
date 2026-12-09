import {
  detectWorkflowFormat,
  indexUiLinks,
  isNonExecutableUiNodeType,
  resolveUiOrigin,
  unwrapWorkflowObject,
  type UiNode,
  type UiWorkflowGraph,
} from "./graph.js";

/**
 * Fallback widget lists for common built-in ComfyUI nodes when offline / without /object_info.
 * Entries ending in `:ctrl` denote control_after_generate widgets present in UI widgets_values
 * that do not exist as API inputs.
 */
const BUILTIN_WIDGET_FALLBACKS: Record<string, string[]> = {
  KSampler: ["seed", "seed:ctrl", "steps", "cfg", "sampler_name", "scheduler", "denoise"],
  KSamplerAdvanced: [
    "add_noise",
    "noise_seed",
    "noise_seed:ctrl",
    "steps",
    "cfg",
    "sampler_name",
    "scheduler",
    "start_at_step",
    "end_at_step",
    "return_with_leftover_noise",
  ],
  RandomNoise: ["noise_seed", "noise_seed:ctrl"],
  Seed: ["seed", "seed:ctrl"],
  BasicScheduler: ["scheduler", "steps", "denoise"],
  KSamplerSelect: ["sampler_name"],
  CFGGuider: ["cfg"],
  CLIPTextEncode: ["text"],
  CLIPTextEncodeSDXL: ["width", "height", "crop_w", "crop_h", "target_width", "target_height", "text_g", "text_l"],
  CLIPTextEncodeFlux: ["clip_l", "t5xxl", "guidance"],
  CheckpointLoaderSimple: ["ckpt_name"],
  UNETLoader: ["unet_name", "weight_dtype"],
  DualCLIPLoader: ["clip_name1", "clip_name2", "type", "device"],
  CLIPLoader: ["clip_name", "type", "device"],
  VAELoader: ["vae_name"],
  LoraLoader: ["lora_name", "strength_model", "strength_clip"],
  LoraLoaderModelOnly: ["lora_name", "strength_model"],
  EmptyLatentImage: ["width", "height", "batch_size"],
  EmptySD3LatentImage: ["width", "height", "batch_size"],
  EmptyHunyuanLatentVideo: ["width", "height", "length", "batch_size"],
  EmptyWanLatentVideo: ["width", "height", "length", "batch_size"],
  LoadImage: ["image", "upload"],
  LoadImageMask: ["image", "channel", "upload"],
  VHS_LoadVideo: ["video", "force_rate", "force_size", "custom_width", "custom_height", "frame_load_cap", "skip_first_frames", "select_every_nth"],
  VHS_VideoCombine: ["frame_rate", "loop_count", "filename_prefix", "format", "pingpong", "save_output"],
  SaveImage: ["filename_prefix"],
  SaveAnimatedWEBP: ["filename_prefix", "fps", "lossless", "quality", "method"],
  SaveAudio: ["filename_prefix"],
  SaveVideo: ["filename_prefix", "format", "codec"],
  PreviewImage: [],
  VAEDecode: [],
  VAEEncode: [],
  ConditioningZeroOut: [],
  ConditioningCombine: [],
};

const CONTROL_WIDGET_INPUTS = new Set(["seed", "noise_seed", "rand_seed"]);

/**
 * Unwraps ComfyUI V3 DynamicCombo nested objects (`{ value, values }`) into clean API values.
 */
export function flattenDynamicComboInputs(inputs: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(inputs)) {
    if (
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      typeof v.value === "string" &&
      v.values &&
      typeof v.values === "object"
    ) {
      out[k] = v.value;
      for (const [subKey, subVal] of Object.entries(v.values as Record<string, any>)) {
        if (!(subKey in inputs) && !(subKey in out)) {
          out[subKey] = subVal;
        }
      }
    } else {
      out[k] = v;
    }
  }
  return out;
}

function getWidgetNamesFromObjectInfo(
  nodeType: string,
  node: UiNode,
  objectInfo?: Record<string, any>,
): string[] | undefined {
  const def = objectInfo?.[nodeType];
  if (!def?.input) return undefined;

  const connectedWidgetNames = new Set(
    (node.inputs || [])
      .filter((i) => i.widget?.name && i.link !== null)
      .map((i) => String(i.widget!.name)),
  );

  const widgets: string[] = [];
  for (const section of ["required", "optional"] as const) {
    const group = def.input?.[section];
    if (!group || typeof group !== "object") continue;

    for (const [inputName, spec] of Object.entries<any>(group)) {
      const isWidget = isWidgetInputSpec(spec);
      if (!isWidget) continue;

      // Linked widgets still consume an entry in UI widgets_values ONLY if not hidden;
      // ComfyUI stores a placeholder in widgets_values for widget inputs unless connected-excluded,
      // Wait: actually in ComfyUI LiteGraph DOM widgets remain in widgets_values even when linked!
      widgets.push(inputName);

      // ComfyUI LiteGraph automatically inserts control_after_generate after INT widgets named seed/noise_seed
      // or when spec[1]?.control_after_generate === true
      const rawType = Array.isArray(spec) ? spec[0] : undefined;
      const opts = Array.isArray(spec) && spec[1] && typeof spec[1] === "object" ? spec[1] : {};
      if (
        opts.control_after_generate === true ||
        (rawType === "INT" && CONTROL_WIDGET_INPUTS.has(inputName) && opts.control_after_generate !== false)
      ) {
        widgets.push(`${inputName}:ctrl`);
      }

      void connectedWidgetNames;
    }
  }
  return widgets;
}

function isWidgetInputSpec(spec: unknown): boolean {
  if (!Array.isArray(spec) || spec.length === 0) return false;
  const first = spec[0];
  if (Array.isArray(first)) return true; // COMBO choices list
  const t = String(first || "").toUpperCase();
  if (["INT", "FLOAT", "STRING", "BOOLEAN", "COMBO", "DYNAMICCOMBO"].includes(t)) {
    return true;
  }
  const opts = spec[1];
  if (opts && typeof opts === "object" && "default" in opts) {
    return true;
  }
  return false;
}

export function convertWorkflowToApi(
  rawWorkflow: Record<string, any>,
  objectInfo?: Record<string, any>,
): { format: "api" | "ui"; apiPrompt: Record<string, any> } {
  const format = detectWorkflowFormat(rawWorkflow);
  const unwrapped = unwrapWorkflowObject(rawWorkflow);

  if (format === "api") {
    const cleaned: Record<string, any> = {};
    for (const [nodeId, node] of Object.entries(unwrapped)) {
      if (!node || typeof node !== "object") continue;
      cleaned[nodeId] = {
        ...node,
        inputs: flattenDynamicComboInputs({ ...(node.inputs || {}) }),
      };
    }
    return { format: "api", apiPrompt: cleaned };
  }

  const graph = unwrapped as UiWorkflowGraph;
  const nodeMap = new Map<string, UiNode>();
  const setNodeMap = new Map<string, UiNode>();

  for (const node of graph.nodes || []) {
    nodeMap.set(String(node.id), node);
    if (node.type === "SetNode" || node.type === "easy setNode") {
      const varName = Array.isArray(node.widgets_values)
        ? String(node.widgets_values[0] || "")
        : String(node.title || "");
      if (varName) setNodeMap.set(varName, node);
    }
  }

  const linkMap = indexUiLinks(graph);
  const apiPrompt: Record<string, any> = {};

  for (const node of graph.nodes || []) {
    // Mode 2 = muted, Mode 4 = bypassed
    if (node.mode === 2 || node.mode === 4) continue;
    if (isNonExecutableUiNodeType(node.type)) continue;

    const inputs: Record<string, any> = {};
    const nodeId = String(node.id);

    // 1. Resolve all widget values first
    const widgetNames =
      getWidgetNamesFromObjectInfo(node.type, node, objectInfo) ||
      BUILTIN_WIDGET_FALLBACKS[node.type];

    if (Array.isArray(node.widgets_values) && widgetNames) {
      let wIdx = 0;
      for (const wName of widgetNames) {
        if (wIdx >= node.widgets_values.length) break;
        const val = node.widgets_values[wIdx++];
        if (wName.endsWith(":ctrl") || wName === "upload") continue;
        inputs[wName] = val;
      }
    } else if (
      node.widgets_values &&
      !Array.isArray(node.widgets_values) &&
      typeof node.widgets_values === "object"
    ) {
      // Modern ComfyUI dictionary widgets_values format
      Object.assign(inputs, node.widgets_values as Record<string, unknown>);
    } else if (Array.isArray(node.widgets_values)) {
      // Fallback: map UI widget inputs declared on the node itself when widgetNames is unavailable
      const widgetInputs = (node.inputs || []).filter((i) => i.widget?.name);
      for (let i = 0; i < widgetInputs.length && i < node.widgets_values.length; i += 1) {
        const wName = widgetInputs[i]?.widget?.name || widgetInputs[i].name;
        if (wName && !(wName in inputs)) {
          inputs[wName] = node.widgets_values[i];
        }
      }
    }

    // 2. Resolve graph links (these override any local widget value for linked sockets)
    for (const inp of node.inputs || []) {
      if (inp.link === null || inp.link === undefined) continue;
      const origin = resolveUiOrigin(inp.link, nodeMap, linkMap, setNodeMap);
      if (!origin) continue;
      if (origin.kind === "literal") {
        inputs[inp.name] = origin.literalValue;
      } else if (origin.kind === "link" && origin.nodeId !== undefined) {
        inputs[inp.name] = [origin.nodeId, origin.slotIndex ?? 0];
      }
    }

    apiPrompt[nodeId] = {
      class_type: node.type,
      inputs: flattenDynamicComboInputs(inputs),
      ...(node.title ? { _meta: { title: node.title } } : {}),
    };
  }

  return { format: "ui", apiPrompt };
}
