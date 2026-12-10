import {
  checkCanvasLinks,
  checkSubgraphPortLinks,
  identifyWorkflowSource,
  indexUiLinks,
  indexUiNodes,
  isNonExecutableUiNodeType,
  createUiInputResolver,
  normalizeUiLink,
  type UiCanvasScope,
  type UiLinkTuple,
  type UiNode,
  type UiSubgraphDefinition,
  type UiWorkflowGraph,
} from "./graph.js";
import { stockPreviewAnyModule } from "./outputs.js";
import { DYNAMIC_COMBO_V3, resolveWorkflowInputSpec, selectedDynamicComboInputs } from "./input-schema.js";

/**
 * Fallback widget lists for common built-in ComfyUI nodes when offline / without /object_info.
 * Entries ending in `:ctrl` or `:upload` are optional legacy UI-only slots, not API inputs.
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
  ModelSamplingAuraFlow: ["shift", "sampling"],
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
  ImageInvert: [], // Core input is an IMAGE socket, not a serialized API widget.
  ImageScale: ["upscale_method", "width", "height", "crop"],
  ImageScaleBy: ["upscale_method", "scale_by"],
  LatentUpscale: ["upscale_method", "width", "height", "crop"],
  LatentUpscaleBy: ["upscale_method", "scale_by"],
  VAEDecodeTiled: ["tile_size", "overlap", "temporal_size", "temporal_overlap"],
  VAEEncodeTiled: ["tile_size", "overlap", "temporal_size", "temporal_overlap"],
  LoadImage: ["image", "image:upload"],
  LoadImageMask: ["image", "channel", "image:upload"],
  LoadVideo: ["file", "file:upload"],
  LoadAudio: ["audio", "audio:upload"],
  CreateVideo: ["fps", "bit_depth", "color_space", "chroma_subsampling", "codec"],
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
  PrimitiveInt: ["value", "value:ctrl"],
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
const GENERATE_CONTROL_VALUES = new Set<unknown>(["fixed", "increment", "decrement", "randomize"]);
const UPLOAD_WIDGET_VALUES = new Set<unknown>(["image", "audio", "video", "upload control"]);

// Current editors can omit UI-only slots entirely; only consume an actual
// legacy marker, not the next API widget. Older KSampler canvases used
// booleans for the generate control (the frontend migrates these on load).
function isGenerateControlSlot(node: UiNode, value: unknown): boolean {
  return GENERATE_CONTROL_VALUES.has(value) ||
    ((node.type === "KSampler" || node.type === "KSamplerAdvanced") && typeof value === "boolean");
}

const INPUT_SECTIONS = ["required", "optional"] as const;

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
  if (!inputSchema) {
    for (const [key, candidate] of Object.entries(inputs)) {
      const wrapped = comboValue(candidate);
      if (!wrapped) continue;
      out[key] = wrapped.value;
      for (const [child, value] of Object.entries(wrapped.values))
        if (!Object.hasOwn(out, child)) out[child] = value;
    }
    return { ...out };
  }
  const definition = { input: inputSchema };
  // A graph can have an already-flat selector with a legacy envelope at
  // one of its dotted children. Resolve each child only after its parents
  // (including parents added by an envelope) have their actual wire values.
  // Explicit dotted inputs take precedence even if listed before the root.
  const byDepth: string[][] = [];
  const schedule = (key: string) => {
    if (key.length <= 256 && comboValue(out[key]))
      (byDepth[key.split(".").length - 1] ??= []).push(key);
  };
  for (const key of Object.keys(inputs)) schedule(key);
  for (let depth = 0; depth < byDepth.length; depth++) {
    for (const key of byDepth[depth] ?? []) {
      // An exact key can itself contain dots; the common resolver keeps
      // exact declarations authoritative rather than parsing every dot.
      const { spec } = resolveWorkflowInputSpec(definition, key, name => out[name]);
      if (!Array.isArray(spec) || spec[0] !== DYNAMIC_COMBO_V3) continue;
      const wrapped = comboValue(out[key]);
      if (!wrapped) continue;
      if (!selectedDynamicComboInputs(spec, wrapped.value))
        throw Error(`Workflow input ${key}: unknown or ambiguous dynamic combo choice. Refresh the node catalog or export Workflow (API).`);
      out[key] = wrapped.value;
      for (const [child, value] of Object.entries(wrapped.values)) {
        const path = `${key}.${child}`;
        if (Object.hasOwn(out, path)) continue;
        out[path] = value;
        schedule(path);
      }
    }
  }
  return { ...out };
}

function positionalWidgetInputs(
  def: Record<string, any>,
  node: UiNode,
  values: unknown[],
): Record<string, any> {
  const out: Record<string, any> = Object.create(null);
  let cursor = 0;
  let trailingUploadSlots = 0;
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
          const branch = selectedDynamicComboInputs(spec, wrapped?.value ?? value);
          if (!branch) throw new Error(`Workflow node ${node.id} (${node.type}).${key}: unknown or ambiguous dynamic combo choice. Export the API workflow or refresh the node catalog.`);
          if (!wrapped) read(branch, undefined, key, depth + 1);
          continue;
        }
        const control = options?.control_after_generate;
        if ((control === true || typeof control === "string" && control !== "" ||
          type === "INT" && CONTROL_WIDGET_INPUTS.has(name) && control !== false) &&
          isGenerateControlSlot(node, values[cursor])) cursor++;
        if (options?.image_upload === true || options?.video_upload === true || options?.audio_upload === true) {
          if (UPLOAD_WIDGET_VALUES.has(values[cursor])) cursor++;
          else trailingUploadSlots++;
        }
      }
    }
  };
  read(def.input, def.input_order);
  // Older media widgets may serialize their non-API button after the node's
  // own inputs (for example the LoadImageMask channel), or alongside its combo.
  while (trailingUploadSlots > 0 && UPLOAD_WIDGET_VALUES.has(values[cursor])) {
    trailingUploadSlots--;
    cursor++;
  }
  if (cursor < values.length)
    throw apiExportRequired(node, "the device schema does not account for every serialized widget");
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

// These stock exporter layouts can be reconstructed without granting them
// live validity. Current SaveVideo moved a legacy root codec into the format
// branch. Only its named widget shadow distinguishes the identical-looking
// three-position legacy layout from a modern export without a device.
function offlineExporterWidgets(node: UiNode, values: unknown[]): Record<string, unknown> | undefined {
  const named = node.widgets_values_named;
  const hasNames = isRecord(named);
  const modernVideo = node.type === "SaveVideo" && hasNames && Object.hasOwn(named, "format.codec");
  if (node.type !== "SaveAudioAdvanced" && !modernVideo) return;
  const fail = (): never => { throw apiExportRequired(node, "unsupported or inconsistent stock exporter widget layout"); };
  const [prefix, format, detail] = values;
  if (typeof prefix !== "string" || typeof format !== "string") return fail();
  const keys = ["filename_prefix", "format"];
  if (node.type === "SaveAudioAdvanced") {
    const qualities = format === "mp3" ? ["V0", "128k", "320k"] :
      format === "opus" ? ["64k", "96k", "128k", "192k", "320k"] : undefined;
    if (qualities) {
      if (typeof detail !== "string" || !qualities.includes(detail)) return fail();
      keys.push("format.quality");
    } else if (format !== "flac") return fail();
  } else {
    const allCodecs = ["auto", "h264", "av1", "prores"];
    const codecs = format === "mov" ? ["prores"] :
      format === "webm" ? ["auto", "av1"] :
      format === "mp4" ? ["auto", "h264", "av1"] :
      format === "auto" || format === "mkv" ? allCodecs : [];
    const codecWidgets = (key: string, allowed: readonly string[]) => {
      const codec = values[keys.length];
      if (typeof codec !== "string" || !allowed.includes(codec)) return fail();
      keys.push(key);
      const encodingKey = key + ".encoding";
      if (!hasNames || !Object.hasOwn(named, encodingKey)) return;
      if (codec !== "h264" && codec !== "av1") return fail();
      const encoding = values[keys.length];
      if (encoding !== "auto" && encoding !== "re-encode") return fail();
      keys.push(encodingKey);
      if (encoding === "re-encode") {
        const crf = values[keys.length];
        if (typeof crf !== "number" || !Number.isFinite(crf) || crf < 0 || crf > (codec === "h264" ? 51 : 63))
          return fail();
        keys.push(encodingKey + ".crf");
      }
    };
    codecWidgets("format.codec", codecs);
    // The frontend may still persist the separate compatibility selector.
    // Preserve it only at its exact location; it is not the active codec.
    if (hasNames && Object.hasOwn(named, "codec")) codecWidgets("codec", allCodecs);
  }
  if (values.length !== keys.length || (named !== undefined &&
      (!hasNames || Object.keys(named).length !== keys.length ||
        keys.some((key, index) => !Object.hasOwn(named, key) || !Object.is(named[key], values[index]))))) return fail();
  return Object.fromEntries(keys.map((key, index) => [key, values[index]]));
}

/** A promoted widget on a modern subgraph is a literal at one of its typed input ports. */
function subgraphWidgets(
  node: UiNode, def: UiSubgraphDefinition, subgraphs: ReadonlyMap<string, UiSubgraphDefinition>,
): Map<number, string | number | boolean> {
  const promoted = new Map<number, string | number | boolean>();
  const proxy = node.properties?.proxyWidgets;
  const values = node.widgets_values;
  if (proxy !== undefined && !(Array.isArray(proxy) && proxy.length === 0)) {
    const fail = () => apiExportRequired(node, "legacy proxy widgets require frontend migration");
    // Stock blueprints can carry display-only proxy references and an empty
    // host value array. No instance override can be restored in this case:
    // keep the direct executable child's serialized widget and ordinary
    // boundary links. Do not recreate legacy virtual/recursive widget routes,
    // handle special preview widgets, or guess the positions of host values.
    if (!Array.isArray(proxy) || proxy.length > 5000 || !Array.isArray(values) || values.length !== 0 ||
      !Array.isArray(def.nodes) || def.nodes.length > 5000) throw fail();
    const inner = new Map(def.nodes.map(n => [String(n?.id), n]));
    const seen = new Set<string>();
    for (const entry of proxy) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" ||
        typeof entry[1] !== "string" || !entry[1] || entry[1].startsWith("$$")) throw fail();
      const target = inner.get(entry[0]);
      const address = JSON.stringify(entry);
      if (!target || typeof target.type !== "string" || isNonExecutableUiNodeType(target.type) ||
        subgraphs.has(target.type) || seen.has(address)) throw fail();
      seen.add(address);
    }
    return promoted;
  }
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

/** Current frontend exports can nest definition registries. All definitions
 * are keyed by one workflow-wide ID; refuse conflicting IDs rather than picking
 * whichever copy was encountered first. */
function collectCanvasSubgraphs(canvas: UiWorkflowGraph): Map<string, UiSubgraphDefinition> {
  const result = new Map<string, UiSubgraphDefinition>();
  const pending: { defs: UiSubgraphDefinition[]; depth: number }[] = [];
  let discovered = 0;
  const include = (defs: UiSubgraphDefinition[] | undefined, depth: number) => {
    if (defs === undefined) return;
    if (!Array.isArray(defs) || (discovered += defs.length) > 5000 || depth > 32)
      throw Error("Invalid or oversized canvas subgraph definitions. Export Workflow (API) from ComfyUI to resolve the graph.");
    pending.push({ defs, depth });
  };
  include(canvas.definitions?.subgraphs, 0);
  while (pending.length) {
    const { defs, depth } = pending.pop()!;
    for (const def of defs) {
      if (typeof def?.id !== "string" || !def.id || result.has(def.id))
        throw Error("Invalid or duplicate canvas subgraph definition ID. Export Workflow (API) from ComfyUI to resolve the graph.");
      result.set(def.id, def);
      include(def.definitions?.subgraphs, depth + 1);
    }
  }
  return result;
}

function flattenUiSubgraphs(
  rootGraph: UiWorkflowGraph,
  subgraphsById: Map<string, UiSubgraphDefinition>,
  scopes: WeakMap<UiNode, UiCanvasScope>,
  scope: UiCanvasScope,
  counters = { nextNode: 10000, nextLink: 10000, nodes: 0, links: 0, usedNodes: new Set<string>(), usedLinks: new Set<number>() },
  ancestry = new Set<string>(),
  boundary?: UiSubgraphDefinition,
): UiWorkflowGraph {
  counters.nodes += rootGraph.nodes?.length ?? 0;
  counters.links += rootGraph.links?.length ?? 0;
  if (counters.nodes > 5000 || counters.links > 50000)
    throw new Error("Workflow subgraph expansion exceeds the canvas limits. Export Workflow (API) from ComfyUI instead.");

  // Check IDs before expanding/reassigning them: collisions here otherwise vanish
  // in the flattened output while their links may be wired to the wrong node.
  const scopedNodes = indexUiNodes(rootGraph.nodes || []);
  const scopedLinks = indexUiLinks(rootGraph);
  if (ancestry.size > 0 && (scopedNodes.has("-10") || scopedNodes.has("-20")))
    throw Error("Subgraph nodes cannot reuse virtual boundary IDs. Export Workflow (API) from ComfyUI to resolve the graph.");
  checkCanvasLinks(scopedNodes, scopedLinks, !!boundary);
  if (boundary) checkSubgraphPortLinks(boundary, scopedLinks);
  if (!subgraphsById.size) return rootGraph;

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

  // Preserve common generated IDs when possible, without placing the
  // allocator above a near-limit input ID (MAX_SAFE_INTEGER + 2 can round
  // back to MAX_SAFE_INTEGER + 1). Every exact original and generated ID is
  // reserved even when it doesn't advance the cursor.
  const headroom = Number.MAX_SAFE_INTEGER - 1_000_000;
  for (const n of nodes) {
    const id = String(n.id), numeric = Number(id);
    counters.usedNodes.add(id);
    if (Number.isSafeInteger(numeric) && numeric >= counters.nextNode && numeric < headroom)
      counters.nextNode = numeric + 1;
  }
  for (const [id] of links) {
    counters.usedLinks.add(id);
    if (id >= counters.nextLink && id < headroom) counters.nextLink = id + 1;
  }
  const nextNodeId = () => {
    if (counters.nextNode >= Number.MAX_SAFE_INTEGER) counters.nextNode = 10000;
    while (counters.usedNodes.has(String(counters.nextNode))) counters.nextNode++;
    const id = String(counters.nextNode++);
    counters.usedNodes.add(id);
    return id;
  };
  const nextLinkId = () => {
    if (counters.nextLink >= Number.MAX_SAFE_INTEGER) counters.nextLink = 10000;
    while (counters.usedLinks.has(counters.nextLink)) counters.nextLink++;
    const id = counters.nextLink++;
    counters.usedLinks.add(id);
    return id;
  };

  const expandedNodes: UiNode[] = [];
  for (const node of nodes) {
    const sgDef = subgraphsById.get(String(node.type));
    // Leave muted/bypassed subgraph nodes unexpanded so mode===2 / mode===4 routing still applies cleanly
    if (!sgDef || node.mode === 2 || node.mode === 4) {
      scopes.set(node, scope);
      expandedNodes.push(node);
      continue;
    }

    if (ancestry.has(node.type) || ancestry.size >= 8)
      throw apiExportRequired(node, "recursive or deeply nested subgraph");
    const promoted = subgraphWidgets(node, sgDef, subgraphsById);

    // Recursively flatten nested subgraphs inside sgDef first
    const flatSg = flattenUiSubgraphs(
      {
        nodes: (sgDef.nodes || []).map((inner) => ({ ...inner })),
        links: sgDef.links || [],
        definitions: rootGraph.definitions,
      },
      subgraphsById,
      scopes,
      { parent: scope },
      counters,
      new Set([...ancestry, node.type]),
      sgDef,
    );

    const innerIdMap = new Map<string, string>();
    const clonedInners = new Map<string, UiNode>();
    for (const inner of flatSg.nodes || []) {
      const freshId = nextNodeId();
      innerIdMap.set(String(inner.id), freshId);
      const clone: UiNode = {
        ...inner,
        id: freshId,
        inputs: inner.inputs ? inner.inputs.map((i) => ({ ...i, link: null })) : undefined,
        outputs: inner.outputs ? inner.outputs.map((o) => ({ ...o, links: o.links ? [...o.links] : o.links })) : undefined,
      };
      // Cloning a definition produces a new instance, but cloning its
      // flattened nodes again must retain each descendant's exact ancestry.
      const originalScope = scopes.get(inner);
      if (originalScope) scopes.set(clone, originalScope);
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
      const freshLinkId = nextLinkId();
      links.push([freshLinkId, mappedOrig, origSlot, mappedTgt, tgtSlot, lType]);
      const tgtNode = clonedInners.get(mappedTgt);
      if (tgtNode?.inputs?.[tgtSlot]) {
        tgtNode.inputs[tgtSlot].link = freshLinkId;
      }
    }

    // An exact name can find a reordered port, but each connected instance
    // socket must still map to a distinct definition port. Multiple cables
    // from one output socket are ordinary fanout, not a competing identity.
    const makePortIndex = (direction: "inputs" | "outputs") => {
      const ports = sgDef[direction];
      const byName = new Map<string, number>();
      const claimed = new Map<number, number>();
      let completeNameTable = ports !== undefined;
      for (const [i, port] of (ports ?? []).entries()) {
        if (typeof port.name !== "string" || !port.name) { completeNameTable = false; continue; }
        byName.set(port.name, byName.has(port.name) ? -1 : i);
      }
      return (slot: number) => {
        const name = node[direction]?.[slot]?.name;
        const matched = name === undefined ? undefined : byName.get(name);
        if (matched === -1) throw apiExportRequired(node, `ambiguous subgraph ${direction} port "${name}"`);
        if (ports && matched === undefined && (slot >= ports.length || (name !== undefined && completeNameTable)))
          throw apiExportRequired(node, `subgraph ${direction} no longer matches the definition at port ${slot}`);
        const index = matched ?? slot;
        const prior = claimed.get(index);
        if (prior !== undefined && prior !== slot)
          throw apiExportRequired(node, `two subgraph ${direction} sockets map to the same definition port`);
        claimed.set(index, slot);
        return index;
      };
    };
    const inputIndex = makePortIndex("inputs"), outputIndex = makePortIndex("outputs");
    const incoming = new Map<number, { id: number | string; slot: number }>();
    for (const l of links) {
      if (String(l[3]) !== String(node.id) || String(l[1]) === String(node.id)) continue;
      const input = inputIndex(l[4]);
      if (incoming.has(input)) throw apiExportRequired(node, `multiple cables feeding subgraph input ${l[4]}`);
      incoming.set(input, { id: l[1], slot: l[2] });
    }
    const nextLinks: typeof links = [];
    const linkPort = (port: number, source: { id: number | string; slot: number }) => {
      for (const t of subInTargets.get(port) ?? []) {
        const id = nextLinkId();
        nextLinks.push([id, source.id, source.slot, t.targetNodeId, t.targetSlot, t.type]);
        const target = clonedInners.get(t.targetNodeId)?.inputs?.[t.targetSlot];
        if (target) target.link = id;
      }
    };
    for (const [port, value] of promoted) {
      if (incoming.has(port)) continue;
      const id = nextNodeId();
      expandedNodes.push({ id, type: "PrimitiveNode", widgets_values: [value] });
      const origin = { id, slot: 0 };
      incoming.set(port, origin);
      linkPort(port, origin);
    }

    // Rewire parent links targeting or leaving the subgraph instance node.
    for (const l of links) {
      let [lid, origId, origSlot, tgtId, tgtSlot, lType] = l;
      if (String(origId) === String(node.id)) {
        const mappedOut = subOutOrigin.get(outputIndex(origSlot));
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
        const port = inputIndex(tgtSlot);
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

  const canvas = unwrapped as UiWorkflowGraph;
  const rootScope: UiCanvasScope = {};
  const scopes = new WeakMap<UiNode, UiCanvasScope>();
  const graph = flattenUiSubgraphs(canvas, collectCanvasSubgraphs(canvas), scopes, rootScope);
  const nodeMap = indexUiNodes(graph.nodes || []);

  const linkMap = indexUiLinks(graph);
  const resolveUiInputOrigin = createUiInputResolver(nodeMap, linkMap, rootScope, scopes);
  const apiPrompt: Record<string, any> = {};

  for (const node of graph.nodes || []) {
    // Mode 2 = muted, Mode 4 = bypassed
    if (node.mode === 2 || node.mode === 4) continue;
    if (isNonExecutableUiNodeType(node.type)) continue;

    const inputs: Record<string, any> = {};
    const nodeId = String(node.id);

    // 1. Resolve all widget values first
    const def = objectInfo?.[node.type];
    const widgetNames = Object.hasOwn(BUILTIN_WIDGET_FALLBACKS, node.type) ? BUILTIN_WIDGET_FALLBACKS[node.type] : undefined;
    const offlineExporter = def === undefined && Array.isArray(node.widgets_values) && node.widgets_values.length
      ? offlineExporterWidgets(node, node.widgets_values) : undefined;

    if (offlineExporter) {
      Object.assign(inputs, offlineExporter);
    } else if (node.type === "PreviewAny" && Array.isArray(node.widgets_values) &&
      node.widgets_values.length <= 3 && node.widgets_values.every(value => value === null) &&
      (def === undefined || (isRecord(def) && def.python_module === stockPreviewAnyModule &&
        isRecord(def.input?.required) && Object.keys(def.input.required).length === 1 &&
        def.input.required.source?.[0] === "*" && !Object.keys(def.input.optional ?? {}).length))) {
      // The built-in frontend's text display and controls are not prompt
      // inputs. Stock canvases may retain up to three null placeholders.
      // The source socket is resolved below; never drop unknown widget data.
    } else if (Array.isArray(node.widgets_values) && isRecord(def?.input)) {
      Object.assign(inputs, positionalWidgetInputs(def, node, node.widgets_values));
    } else if (Array.isArray(node.widgets_values) && widgetNames) {
      let wIdx = 0;
      for (const wName of widgetNames) {
        if (wIdx >= node.widgets_values.length) break;
        const value = node.widgets_values[wIdx];
        if (wName.endsWith(":ctrl")) {
          if (isGenerateControlSlot(node, value)) wIdx++;
        } else if (wName.endsWith(":upload")) {
          if (UPLOAD_WIDGET_VALUES.has(value)) wIdx++;
        } else {
          inputs[wName] = value;
          wIdx++;
        }
      }
      if (wIdx < node.widgets_values.length)
        throw apiExportRequired(node, "the known layout does not account for every serialized widget");
    } else if (
      node.widgets_values &&
      !Array.isArray(node.widgets_values) &&
      typeof node.widgets_values === "object"
    ) {
      // Modern ComfyUI dictionary widgets_values format
      Object.assign(inputs, node.widgets_values as Record<string, unknown>);
    } else if (Array.isArray(node.widgets_values)) {
      // Fallback: map UI widget inputs declared on the node itself when widgetNames is unavailable
      const values = node.widgets_values;
      const widgetNames = (node.inputs || []).flatMap(input =>
        typeof input.widget?.name === "string" && input.widget.name ? [input.widget.name] : []);
      // Without a live definition or a reviewed built-in layout, a shorter
      // socket list cannot locate unnamed/unserialized extension controls.
      if (values.length && (widgetNames.length !== values.length || new Set(widgetNames).size !== widgetNames.length))
        throw apiExportRequired(node, "cannot identify all serialized widget positions");
      for (let i = 0; i < values.length; i += 1)
        inputs[widgetNames[i]] = values[i];
    }

    // 2. Resolve graph links (these override any local widget value for linked sockets).
    // Slot numbers are distinct canvas addresses, but the executor has one
    // input per name. Never let the iteration order choose which cable survives.
    const linkedNames = new Set<string>();
    for (const [slot, inp] of (node.inputs || []).entries()) {
      if (inp.link === null || inp.link === undefined) continue;
      if (typeof inp.name !== "string" || !inp.name || linkedNames.has(inp.name))
        throw apiExportRequired(node, "linked sockets do not identify distinct executable input names");
      linkedNames.add(inp.name);
      const origin = resolveUiInputOrigin(node, slot);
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
