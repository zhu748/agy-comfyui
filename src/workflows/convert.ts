import {
  canvasLinkForInput,
  identifyWorkflowSource,
  indexUiLinks,
  indexUiNodes,
  isNonExecutableUiNodeType,
  resolveUiInputOrigin,
  normalizeUiLink,
  type UiLinkTuple,
  type UiNode,
  type UiSubgraphDefinition,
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
  BasicGuider: [],
  DualCFGGuider: ["cfg_conds", "cfg_cond2_negative", "style"],
  FluxGuidance: ["guidance"],
  Flux2Scheduler: ["steps", "width", "height"],
  LTXVScheduler: ["steps", "max_shift", "base_shift", "stretch", "terminal"],
  LTXVConditioning: ["frame_rate"],
  ModelSamplingFlux: ["max_shift", "base_shift", "width", "height"],
  ModelSamplingSD3: ["shift"],
  ModelSamplingAuraFlow: ["shift"],
  ModelSamplingDiscrete: ["sampling", "zsnr"],
  SamplerCustom: ["add_noise", "noise_seed", "noise_seed:ctrl", "cfg"],
  SamplerCustomAdvanced: [],
  CLIPTextEncode: ["text"],
  CLIPTextEncodeSDXL: ["width", "height", "crop_w", "crop_h", "target_width", "target_height", "text_g", "text_l"],
  CLIPTextEncodeFlux: ["clip_l", "t5xxl", "guidance"],
  CLIPSetLastLayer: ["stop_at_clip_layer"],
  CheckpointLoaderSimple: ["ckpt_name"],
  CheckpointLoader: ["config_name", "ckpt_name"],
  UNETLoader: ["unet_name", "weight_dtype"],
  DualCLIPLoader: ["clip_name1", "clip_name2", "type", "device"],
  TripleCLIPLoader: ["clip_name1", "clip_name2", "clip_name3"],
  QuadrupleCLIPLoader: ["clip_name1", "clip_name2", "clip_name3", "clip_name4"],
  CLIPLoader: ["clip_name", "type", "device"],
  CLIPVisionLoader: ["clip_name"],
  AudioEncoderLoader: ["audio_encoder_name"],
  VAELoader: ["vae_name"],
  LoraLoader: ["lora_name", "strength_model", "strength_clip"],
  LoraLoaderModelOnly: ["lora_name", "strength_model"],
  ControlNetLoader: ["control_net_name"],
  DiffControlNetLoader: ["control_net_name"],
  ControlNetApply: ["strength"],
  ControlNetApplyAdvanced: ["strength", "start_percent", "end_percent"],
  UpscaleModelLoader: ["model_name"],
  LatentUpscaleModelLoader: ["model_name"],
  StyleModelLoader: ["style_model_name"],
  StyleModelApply: ["strength", "strength_type"],
  GLIGENLoader: ["gligen_name"],
  HypernetworkLoader: ["hypernetwork_name", "strength"],
  PhotoMakerLoader: ["photomaker_model_name"],
  EmptyImage: ["width", "height", "batch_size", "color"],
  EmptyLatentImage: ["width", "height", "batch_size"],
  EmptySD3LatentImage: ["width", "height", "batch_size"],
  EmptyFlux2LatentImage: ["width", "height", "batch_size"],
  EmptyHunyuanLatentVideo: ["width", "height", "length", "batch_size"],
  EmptyLTXVLatentVideo: ["width", "height", "length", "batch_size"],
  EmptyWanLatentVideo: ["width", "height", "length", "batch_size"],
  ImageScale: ["upscale_method", "width", "height", "crop"],
  ImageScaleBy: ["upscale_method", "scale_by"],
  LatentUpscale: ["upscale_method", "width", "height", "crop"],
  LatentUpscaleBy: ["upscale_method", "scale_by"],
  VAEDecodeTiled: ["tile_size", "overlap", "temporal_size", "temporal_overlap"],
  VAEEncodeTiled: ["tile_size", "overlap", "temporal_size", "temporal_overlap"],
  LoadImage: ["image", "upload"],
  LoadImageMask: ["image", "channel", "upload"],
  LoadVideo: ["file", "upload"],
  LoadAudio: ["audio", "upload"],
  CreateVideo: ["fps"],
  VHS_LoadVideo: ["video", "force_rate", "force_size", "custom_width", "custom_height", "frame_load_cap", "skip_first_frames", "select_every_nth"],
  VHS_VideoCombine: ["frame_rate", "loop_count", "filename_prefix", "format", "pingpong", "save_output"],
  SaveImage: ["filename_prefix"],
  SaveAnimatedWEBP: ["filename_prefix", "fps", "lossless", "quality", "method"],
  SaveAnimatedPNG: ["filename_prefix", "fps", "compress_level"],
  SaveWEBM: ["filename_prefix", "codec", "fps", "crf"],
  EmptyAudio: ["duration", "sample_rate", "channels"],
  EmptyLatentAudio: ["seconds", "batch_size"],
  SaveAudio: ["filename_prefix"],
  SaveAudioMP3: ["filename_prefix", "quality"],
  SaveAudioOpus: ["filename_prefix", "quality"],
  SaveVideo: ["filename_prefix", "format", "codec"],
  PrimitiveInt: ["value"],
  PrimitiveFloat: ["value"],
  PrimitiveString: ["value"],
  PrimitiveStringMultiline: ["value"],
  PrimitiveBoolean: ["value"],
  PreviewImage: [],
  VAEDecode: [],
  VAEEncode: [],
  VAEDecodeAudio: [],
  VAEEncodeAudio: [],
  ConditioningZeroOut: [],
  ConditioningCombine: [],
  ConditioningConcat: [],
  ConditioningAverage: ["conditioning_to_strength"],
  ConditioningSetAreaPercentage: ["width", "height", "x", "y", "strength"],
};

const CONTROL_WIDGET_INPUTS = new Set(["seed", "noise_seed", "rand_seed"]);

const DYNAMIC_COMBO_V3 = "COMFY_DYNAMICCOMBO_V3";
const INPUT_SECTIONS = ["required", "optional"] as const;

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function selectedComboInputs(spec: unknown, value: unknown): Record<string, any> | undefined {
  if (!Array.isArray(spec) || spec[0] !== DYNAMIC_COMBO_V3 || !Array.isArray(spec[1]?.options)) return undefined;
  const input = spec[1].options.find((o: unknown) => isRecord(o) && o.key === value)?.inputs;
  return isRecord(input) ? input : undefined;
}

function comboValue(value: unknown): { value: string; values: Record<string, any> } | undefined {
  return isRecord(value) && typeof value.value === "string" && isRecord(value.values)
    ? { value: value.value, values: value.values }
    : undefined;
}

/**
 * Older exports used `{ value, values }` envelopes for dynamic widgets.
 * The live V3 schema declares dotted branch names; without a schema preserve
 * the legacy flat-envelope compatibility behavior.
 */
export function flattenDynamicComboInputs(
  inputs: Record<string, any>,
  inputSchema?: Record<string, any>,
): Record<string, any> {
  const out: Record<string, any> = Object.assign(Object.create(null), inputs);
  const expand = (prefix: string, values: Record<string, any>, schema?: Record<string, any>, depth = 0) => {
    if (depth > 12) return;
    for (const [name, candidate] of Object.entries(values)) {
      const key = prefix ? `${prefix}.${name}` : name;
      if (prefix && Object.hasOwn(out, key)) continue; // explicit dotted values override envelope defaults
      const section = INPUT_SECTIONS.find(section => isRecord(schema?.[section]) && Object.hasOwn(schema[section], name));
      const spec = section ? schema![section][name] : undefined;
      const wrapped = !schema || spec?.[0] === DYNAMIC_COMBO_V3 ? comboValue(candidate) : undefined;
      const entry = wrapped?.value ?? candidate;
      if (prefix || wrapped) out[key] = entry;
      if (!wrapped) continue;
      const branch = selectedComboInputs(spec, wrapped.value);
      if (branch) {
        expand(key, wrapped.values, branch, depth + 1);
      } else if (!schema) {
        for (const [child, value] of Object.entries(wrapped.values)) {
          if (!Object.hasOwn(out, child)) out[child] = value;
        }
      }
    }
  };
  expand("", inputs, inputSchema);
  return { ...out };
}

function positionalWidgetInputs(
  def: Record<string, any>,
  node: UiNode,
  values: unknown[],
): Record<string, any> {
  const out: Record<string, any> = Object.create(null);
  let cursor = 0;
  const read = (schema: Record<string, any>, inputOrder: unknown, prefix = "", depth = 0) => {
    if (depth > 12) throw new Error(`Workflow node ${node.id} (${node.type}): dynamic widgets are nested too deeply. Export the API workflow instead.`);
    for (const section of INPUT_SECTIONS) {
      const group = schema[section];
      if (!isRecord(group)) continue;
      const declaredOrder = isRecord(inputOrder) && Array.isArray(inputOrder[section]) ? inputOrder[section] : [];
      const names = new Set([...declaredOrder.filter((n: unknown) => typeof n === "string" && Object.hasOwn(group, n)), ...Object.keys(group)]);
      for (const name of names) {
        if (cursor >= values.length) return;
        const spec = group[name];
        if (!isWidgetInputSpec(spec)) continue;
        const key = prefix ? `${prefix}.${name}` : name;
        const value = values[cursor++];
        out[key] = value;
        const [type, rawOptions] = spec;
        const options = isRecord(rawOptions) ? rawOptions : undefined;
        if (type === DYNAMIC_COMBO_V3) {
          const wrapped = comboValue(value);
          const branch = selectedComboInputs(spec, wrapped?.value ?? value);
          if (!branch) throw new Error(`Workflow node ${node.id} (${node.type}).${key}: unknown dynamic combo choice. Export the API workflow instead.`);
          if (!wrapped) read(branch, undefined, key, depth + 1);
          continue;
        }
        if (options?.control_after_generate === true ||
          (type === "INT" && CONTROL_WIDGET_INPUTS.has(name) && options?.control_after_generate !== false)) cursor++;
        if (options?.image_upload === true || options?.video_upload === true || options?.audio_upload === true) cursor++;
      }
    }
  };
  read(def.input, def.input_order);
  return out;
}

function isWidgetInputSpec(spec: unknown): spec is unknown[] {
  if (!Array.isArray(spec) || spec.length === 0) return false;
  const first = spec[0];
  const opts = spec[1];
  if (opts && typeof opts === "object" && (opts as Record<string, unknown>).forceInput === true) {
    return false;
  }
  if (Array.isArray(first)) return true; // COMBO choices list
  const t = String(first || "").toUpperCase();
  if (["INT", "FLOAT", "STRING", "BOOLEAN", "COMBO", "DYNAMICCOMBO", DYNAMIC_COMBO_V3].includes(t)) {
    return true;
  }
  if (opts && typeof opts === "object" && "default" in opts) {
    return true;
  }
  return false;
}

function apiExportRequired(node: UiNode, reason: string): Error {
  return new Error(`Workflow node ${node.id} (${node.type}): ${reason}. Export Workflow (API) in ComfyUI and import that file.`);
}

/** A promoted Widget on a modern subgraph is a literal at one of its typed input ports.
 * Do not guess when an older frontend serialized opaque proxy metadata or omitted widget names. */
function subgraphWidgets(node: UiNode, def: UiSubgraphDefinition): Map<number, string | number | boolean> {
  const promoted = new Map<number, string | number | boolean>();
  const proxy = node.properties?.proxyWidgets;
  if (Array.isArray(proxy) && proxy.length)
    throw apiExportRequired(node, "legacy proxy widgets require frontend migration");
  const values = node.widgets_values;
  if (!values) return promoted;
  const sockets = (node.inputs ?? []).filter(v => v.widget?.name);
  let entries: Array<[string, unknown]>;
  if (Array.isArray(values)) {
    if (!values.length) return promoted;
    if (sockets.length !== values.length)
      throw apiExportRequired(node, "cannot identify the promoted widget positions");
    entries = sockets.map((s, i) => [s.widget!.name!, values[i]]);
  } else if (isRecord(values)) {
    entries = Object.entries(values);
  } else {
    throw apiExportRequired(node, "unsupported promoted widget data");
  }
  for (const [widget, value] of entries) {
    const host = sockets.find(s => s.widget?.name === widget);
    if (host?.link != null) continue; // the actual network link is authoritative
    const port = host?.name ?? widget;
    const slots = (def.inputs ?? []).flatMap((v, i) => v.name === port ? [i] : []);
    if (slots.length !== 1 || promoted.has(slots[0]))
      throw apiExportRequired(node, `ambiguous promoted input "${port}"`);
    if (typeof value !== "string" && typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value)))
      throw apiExportRequired(node, `unsupported promoted input value for "${port}"`);
    promoted.set(slots[0], value);
  }
  return promoted;
}

function flattenUiSubgraphs(
  rootGraph: UiWorkflowGraph,
  subgraphsById = new Map(
    (rootGraph.definitions?.subgraphs || []).map((sg) => [String(sg.id), sg] as const),
  ),
  counters = { nextNode: 10000, nextLink: 10000, nodes: 0, links: 0 },
  ancestry = new Set<string>(),
): UiWorkflowGraph {
  if (subgraphsById.size === 0) return rootGraph;
  counters.nodes += rootGraph.nodes?.length ?? 0;
  counters.links += rootGraph.links?.length ?? 0;
  if (counters.nodes > 5000 || counters.links > 50000)
    throw new Error("Workflow subgraph expansion exceeds the canvas limits. Export Workflow (API) from ComfyUI instead.");

  // Check IDs before expanding/reassigning them: collisions here otherwise vanish
  // in the flattened output while their links may be wired to the wrong node.
  const scopedNodes = indexUiNodes(rootGraph.nodes || []);
  const scopedLinks = indexUiLinks(rootGraph);
  // Expansion rewrites socket pointers from the link table. Before doing so,
  // check both representations so it cannot silently adopt an orphan cable or
  // conceal a stale pointer. Subgraph boundary targets are not real UiNodes.
  for (const node of scopedNodes.values()) {
    for (let slot = 0; slot < (node.inputs?.length ?? 0); slot++) {
      canvasLinkForInput(node, slot, scopedLinks);
    }
  }
  const subgraphOutputSlots = new Set<number>();
  for (const link of scopedLinks.values()) {
    // The only non-node endpoints allowed inside a definition are the
    // frontend's subgraph input and output boundary sentinels. Without
    // this check the rewiring loop discards a dangling origin and clears a
    // real inner socket, silently changing the converted execution graph.
    if (!scopedNodes.has(link.originNodeId) && !(ancestry.size && link.originNodeId === "-10"))
      throw Error(`Canvas link ${link.id} refers to missing node ${link.originNodeId}. Correct the connections in ComfyUI or export Workflow (API).`);
    const target = scopedNodes.get(link.targetNodeId);
    if (!target && !(ancestry.size && link.targetNodeId === "-20"))
      throw Error(`Canvas link ${link.id} refers to missing target node ${link.targetNodeId}. Correct the connections in ComfyUI or export Workflow (API).`);
    if (!target) {
      if (subgraphOutputSlots.has(link.targetSlot))
        throw Error(`Subgraph output slot ${link.targetSlot} has multiple source links. Correct the connections in ComfyUI or export Workflow (API).`);
      subgraphOutputSlots.add(link.targetSlot);
    }
    if (target && canvasLinkForInput(target, link.targetSlot, scopedLinks)?.id !== link.id)
      throw Error(`Canvas link ${link.id} has no matching socket at node ${target.id} input slot ${link.targetSlot}. Correct the connections in ComfyUI or export Workflow (API).`);
  }

  const nodes: UiNode[] = (rootGraph.nodes || []).map((n) => ({
    ...n,
    inputs: n.inputs ? n.inputs.map((i) => ({ ...i })) : undefined,
    outputs: n.outputs ? n.outputs.map((o) => ({ ...o, links: o.links ? [...o.links] : o.links })) : undefined,
  }));
  let links: UiLinkTuple[] = [];
  for (const row of rootGraph.links || []) {
    const t = normalizeUiLink(row);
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

    if (ancestry.has(node.type) || ancestry.size >= 8)
      throw apiExportRequired(node, "recursive or deeply nested subgraph");
    const promoted = subgraphWidgets(node, sgDef);

    const sgLinksRaw: UiLinkTuple[] = [];
    for (const row of sgDef.links || []) {
      const t = normalizeUiLink(row);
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
      new Set([...ancestry, node.type]),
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
    const subOutOrigin = new Map<number,
      { originNodeId: string; originSlot: number } | { inputSlot: number }
    >();

    for (const row of flatSg.links || []) {
      const l = normalizeUiLink(row);
      if (!l) continue;
      const [, origIdRaw, origSlot, tgtIdRaw, tgtSlot, lType] = l;
      const origStr = String(origIdRaw);
      const tgtStr = String(tgtIdRaw);

      if (origStr === "-10") {
        if (tgtStr === "-20") {
          subOutOrigin.set(tgtSlot, { inputSlot: origSlot });
          continue;
        }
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

    // Serialized host inputs may be compressed/reordered; prefer a unique
    // name match to the definition's stable port name, then legacy position.
    const portIndex = (direction: "inputs" | "outputs", slot: number) => {
      const name = node[direction]?.[slot]?.name;
      const matches = name === undefined ? [] : (sgDef[direction] ?? []).flatMap((p, i) => p.name === name ? [i] : []);
      if (matches.length > 1) throw apiExportRequired(node, `ambiguous subgraph ${direction} port "${name}"`);
      return matches.length === 1 ? matches[0] : slot;
    };
    const incoming = new Map<number, { id: number | string; slot: number }>();
    for (const l of links) {
      if (String(l[3]) !== String(node.id) || String(l[1]) === String(node.id)) continue;
      const input = portIndex("inputs", l[4]);
      if (incoming.has(input)) throw apiExportRequired(node, `multiple cables feeding subgraph input ${l[4]}`);
      incoming.set(input, { id: l[1], slot: l[2] });
    }
    const nextLinks: typeof links = [];
    const linkPort = (port: number, source: { id: number | string; slot: number }) => {
      for (const t of subInTargets.get(port) ?? []) {
        const id = counters.nextLink++;
        nextLinks.push([id, source.id, source.slot, t.targetNodeId, t.targetSlot, t.type]);
        const target = clonedInners.get(t.targetNodeId)?.inputs?.[t.targetSlot];
        if (target) target.link = id;
      }
    };
    for (const [port, value] of promoted) {
      if (incoming.has(port)) continue;
      const id = String(counters.nextNode++);
      expandedNodes.push({ id, type: "PrimitiveNode", widgets_values: [value] });
      const origin = { id, slot: 0 };
      incoming.set(port, origin);
      linkPort(port, origin);
    }

    // Rewire parent links targeting or leaving the subgraph instance node.
    for (const l of links) {
      let [lid, origId, origSlot, tgtId, tgtSlot, lType] = l;
      if (String(origId) === String(node.id)) {
        const mappedOut = subOutOrigin.get(portIndex("outputs", origSlot));
        if (mappedOut && "inputSlot" in mappedOut) {
          const parent = incoming.get(mappedOut.inputSlot);
          if (!parent) throw apiExportRequired(node, `subgraph output ${origSlot} has no connected or promoted source`);
          origId = parent.id;
          origSlot = parent.slot;
        } else if (mappedOut) {
          origId = mappedOut.originNodeId;
          origSlot = mappedOut.originSlot;
        } else {
          throw apiExportRequired(node, `subgraph output ${origSlot} has no resolvable source`);
        }
      }
      if (String(tgtId) === String(node.id)) {
        const port = portIndex("inputs", tgtSlot);
        if (!subInTargets.has(port) && ![...subOutOrigin.values()].some(v => "inputSlot" in v && v.inputSlot === port))
          throw apiExportRequired(node, `subgraph input ${tgtSlot} has no resolvable target`);
        linkPort(port, { id: origId, slot: origSlot });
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
  const { format, graph: unwrapped } = identifyWorkflowSource(rawWorkflow);

  if (format === "api") {
    const cleaned: Record<string, any> = {};
    for (const [nodeId, node] of Object.entries(unwrapped)) {
      if (!node || typeof node !== "object") continue;
      cleaned[nodeId] = {
        ...node,
        inputs: flattenDynamicComboInputs(node.inputs, objectInfo?.[node.class_type]?.input),
      };
    }
    return { format: "api", apiPrompt: cleaned };
  }

  const graph = flattenUiSubgraphs(unwrapped as UiWorkflowGraph);
  const nodeMap = indexUiNodes(graph.nodes || []);
  const setNodeMap = new Map<string, UiNode[]>();

  for (const node of graph.nodes || []) {
    if ((node.type === "SetNode" || node.type === "easy setNode") && node.mode !== 2 && node.mode !== 4) {
      const varName = Array.isArray(node.widgets_values)
        ? String(node.widgets_values[0] || "")
        : String(node.title || "");
      if (varName) {
        const setters = setNodeMap.get(varName) ?? [];
        setters.push(node);
        setNodeMap.set(varName, setters);
      }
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
    const def = objectInfo?.[node.type];
    const widgetNames = BUILTIN_WIDGET_FALLBACKS[node.type];

    if (Array.isArray(node.widgets_values) && isRecord(def?.input)) {
      Object.assign(inputs, positionalWidgetInputs(def, node, node.widgets_values));
    } else if (Array.isArray(node.widgets_values) && widgetNames) {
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
    for (const [slot, inp] of (node.inputs || []).entries()) {
      if (inp.link === null || inp.link === undefined) continue;
      const origin = resolveUiInputOrigin(node, slot, nodeMap, linkMap, setNodeMap);
      if (!origin) continue;
      if (origin.kind === "literal") {
        inputs[inp.name] = origin.literalValue;
      } else if (origin.kind === "link" && origin.nodeId !== undefined) {
        inputs[inp.name] = [origin.nodeId, origin.slotIndex ?? 0];
      }
    }

    apiPrompt[nodeId] = {
      class_type: node.type,
      inputs: flattenDynamicComboInputs(inputs, def?.input),
      ...(node.title ? { _meta: { title: node.title } } : {}),
    };
  }

  return { format: "ui", apiPrompt };
}
