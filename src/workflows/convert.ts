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
      if (
        opts.image_upload === true ||
        opts.video_upload === true ||
        opts.audio_upload === true
      ) {
        widgets.push("upload");
      }

      void connectedWidgetNames;
    }
  }
  return widgets;
}

function isWidgetInputSpec(spec: unknown): boolean {
  if (!Array.isArray(spec) || spec.length === 0) return false;
  const first = spec[0];
  const opts = spec[1];
  if (opts && typeof opts === "object" && (opts as Record<string, unknown>).forceInput === true) {
    return false;
  }
  if (Array.isArray(first)) return true; // COMBO choices list
  const t = String(first || "").toUpperCase();
  if (["INT", "FLOAT", "STRING", "BOOLEAN", "COMBO", "DYNAMICCOMBO"].includes(t)) {
    return true;
  }
  if (opts && typeof opts === "object" && "default" in opts) {
    return true;
  }
  return false;
}

function normalizeLinkTuple(
  row:
    | [number, number | string, number, number | string, number, string]
    | { id: number; origin_id: number | string; origin_slot: number; target_id: number | string; target_slot: number; type?: string },
): [number, number | string, number, number | string, number, string] | null {
  if (Array.isArray(row) && row.length >= 5) {
    return [
      Number(row[0]),
      row[1],
      Number(row[2] ?? 0),
      row[3],
      Number(row[4] ?? 0),
      String(row[5] || "*"),
    ];
  }
  if (row && typeof row === "object" && "id" in row) {
    return [
      Number(row.id),
      row.origin_id,
      Number(row.origin_slot ?? 0),
      row.target_id,
      Number(row.target_slot ?? 0),
      String(row.type || "*"),
    ];
  }
  return null;
}

function flattenUiSubgraphs(
  rootGraph: UiWorkflowGraph,
  subgraphsById = new Map(
    (rootGraph.definitions?.subgraphs || []).map((sg) => [String(sg.id), sg] as const),
  ),
  counters = { nextNode: 10000, nextLink: 10000 },
  depth = 0,
): UiWorkflowGraph {
  if (subgraphsById.size === 0 || depth > 8) return rootGraph;

  let nodes: UiNode[] = (rootGraph.nodes || []).map((n) => ({
    ...n,
    inputs: n.inputs ? n.inputs.map((i) => ({ ...i })) : undefined,
    outputs: n.outputs ? n.outputs.map((o) => ({ ...o, links: o.links ? [...o.links] : o.links })) : undefined,
  }));
  let links: Array<[number, number | string, number, number | string, number, string]> = [];
  for (const row of rootGraph.links || []) {
    const t = normalizeLinkTuple(row);
    if (t) links.push(t);
  }

  for (const n of nodes) {
    const numId = Number(n.id);
    if (Number.isFinite(numId) && numId >= counters.nextNode) counters.nextNode = Math.trunc(numId) + 1;
  }
  for (const l of links) {
    if (Number.isFinite(l[0]) && l[0] >= counters.nextLink) counters.nextLink = Math.trunc(l[0]) + 1;
  }

  const expandedNodes: UiNode[] = [];
  for (const node of nodes) {
    const sgDef = subgraphsById.get(String(node.type));
    // Leave muted/bypassed subgraph nodes unexpanded so mode===2 / mode===4 routing still applies cleanly
    if (!sgDef || node.mode === 2 || node.mode === 4) {
      expandedNodes.push(node);
      continue;
    }

    const sgLinksRaw: Array<[number, number | string, number, number | string, number, string]> = [];
    for (const row of sgDef.links || []) {
      const t = normalizeLinkTuple(row);
      if (t) sgLinksRaw.push(t);
    }

    // Recursively flatten nested subgraphs inside sgDef first
    const flatSg = flattenUiSubgraphs(
      {
        nodes: (sgDef.nodes || []).map((inner) => ({ ...inner })),
        links: sgLinksRaw,
        definitions: rootGraph.definitions,
      },
      subgraphsById,
      counters,
      depth + 1,
    );

    const innerIdMap = new Map<string, string>();
    const clonedInners = new Map<string, UiNode>();
    for (const inner of flatSg.nodes || []) {
      const freshId = String(counters.nextNode++);
      innerIdMap.set(String(inner.id), freshId);
      const clone: UiNode = {
        ...inner,
        id: freshId,
        inputs: inner.inputs ? inner.inputs.map((i) => ({ ...i, link: null })) : undefined,
        outputs: inner.outputs ? inner.outputs.map((o) => ({ ...o, links: o.links ? [...o.links] : o.links })) : undefined,
      };
      clonedInners.set(freshId, clone);
      expandedNodes.push(clone);
    }

    const subInTargets = new Map<number, Array<{ targetNodeId: string; targetSlot: number; type: string }>>();
    const subOutOrigin = new Map<number, { originNodeId: string; originSlot: number }>();

    for (const l of flatSg.links || []) {
      const [, origIdRaw, origSlot, tgtIdRaw, tgtSlot, lType] = l;
      const origStr = String(origIdRaw);
      const tgtStr = String(tgtIdRaw);

      if (origStr === "-10") {
        const mappedTgt = innerIdMap.get(tgtStr);
        if (mappedTgt) {
          const list = subInTargets.get(origSlot) || [];
          list.push({ targetNodeId: mappedTgt, targetSlot: tgtSlot, type: lType });
          subInTargets.set(origSlot, list);
        }
        continue;
      }
      if (tgtStr === "-20") {
        const mappedOrig = innerIdMap.get(origStr);
        if (mappedOrig) {
          subOutOrigin.set(tgtSlot, { originNodeId: mappedOrig, originSlot: origSlot });
        }
        continue;
      }

      const mappedOrig = innerIdMap.get(origStr);
      const mappedTgt = innerIdMap.get(tgtStr);
      if (!mappedOrig || !mappedTgt) continue;
      const freshLinkId = counters.nextLink++;
      links.push([freshLinkId, mappedOrig, origSlot, mappedTgt, tgtSlot, lType]);
      const tgtNode = clonedInners.get(mappedTgt);
      if (tgtNode?.inputs?.[tgtSlot]) {
        tgtNode.inputs[tgtSlot].link = freshLinkId;
      }
    }

    // Rewire parent links targeting or leaving the subgraph instance node
    const nextLinks: typeof links = [];
    for (const l of links) {
      let [lid, origId, origSlot, tgtId, tgtSlot, lType] = l;
      if (String(origId) === String(node.id)) {
        const mappedOut = subOutOrigin.get(origSlot);
        if (mappedOut) {
          origId = mappedOut.originNodeId;
          origSlot = mappedOut.originSlot;
        }
      }
      if (String(tgtId) === String(node.id)) {
        const targets = subInTargets.get(tgtSlot) || [];
        for (const t of targets) {
          const freshLinkId = counters.nextLink++;
          nextLinks.push([freshLinkId, origId, origSlot, t.targetNodeId, t.targetSlot, lType]);
          const innerTgt = clonedInners.get(t.targetNodeId);
          if (innerTgt?.inputs?.[t.targetSlot]) {
            innerTgt.inputs[t.targetSlot].link = freshLinkId;
          }
        }
        continue;
      }
      nextLinks.push([lid, origId, origSlot, tgtId, tgtSlot, lType]);
    }
    links = nextLinks;
  }

  return { ...rootGraph, nodes: expandedNodes, links };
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

  const graph = flattenUiSubgraphs(unwrapped as UiWorkflowGraph);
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
