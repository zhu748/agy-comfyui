import { conditioningPromptInputNames, conditioningTextFields, primitiveTextNodes, promptRoleEvidence, textNodes } from "./conditioning.js";
import { DYNAMIC_COMBO_V3, displacedDynamicWidgets, dynamicComboChoiceSlots, parameterInputLookup } from "./input-schema.js";
import { isApiLink } from "./graph.js";
import { isSeedInput, isTextSamplingSeed, seedInteger, seedValue, type SeedTarget } from "./seed.js";
import { randomInt } from "node:crypto";
import type { ParamKind, WorkflowLoadAreaSlot, WorkflowParamSpec } from "../shared/types.js";

const SAMPLER_NODE_TYPES = new Set([
  "KSampler",
  "KSamplerAdvanced",
  "SamplerCustom",
  "SamplerCustomAdvanced",
  "RandomNoise",
  "BasicScheduler",
  "KSamplerSelect",
  "CFGGuider",
  "DualCFGGuider",
  "BasicGuider",
  "PerpNegGuider",
  "FluxGuidance",
  "Flux2Scheduler",
  "LTXVScheduler",
  "BetaSamplingScheduler",
  "AlignYourStepsScheduler",
  "GITScheduler",
  "PolyexponentialScheduler",
  "SDTurboScheduler",
  "KarrasScheduler",
  "ExponentialScheduler",
  "VPScheduler",
  "LaplaceScheduler",
  "SplitSigmas",
  "SplitSigmasDenoise",
  "SamplingPercentToSigma",
  "SamplerDPMPP_2M_SDE",
  "SamplerDPMPP_SDE",
  "SamplerDPMPP_3M_SDE",
  "SamplerDPMAdaptative",
  "SamplerER_SDE",
  "SamplerEulerAncestral",
  "SamplerEulerAncestralCFGPP",
  "SamplerLCMUpscale",
  "SamplerLMS",
  "SamplerLCMS",
  "ModelSamplingFlux",
  "ModelSamplingSD3",
  "ModelSamplingAuraFlow",
  "ModelSamplingDiscrete",
  "ModelSamplingContinuousEDM",
  "ModelSamplingContinuousV",
]);

const MEDIA_LOAD_NODES: Array<{
  types: RegExp;
  mediaType: "image" | "video" | "audio";
  inputName: string;
  labelZh: string;
}> = [
  { types: /^LoadImage(Mask)?$/i, mediaType: "image", inputName: "image", labelZh: "输入图片" },
  { types: /LoadVideo|VHS_LoadVideo/i, mediaType: "video", inputName: "video", labelZh: "输入视频" },
  { types: /LoadAudio|VHS_LoadAudio/i, mediaType: "audio", inputName: "audio", labelZh: "输入音频" },
];

function promptKey(negative: boolean, field: string): string {
  return field === "text" ? (negative ? "negative_prompt" : "positive_prompt") : `${negative ? "negative" : "positive"}_${field}`;
}

const friendlyPromptKeys = new Set(["prompt", "positive_prompt", "negative_prompt",
  ...conditioningPromptInputNames.flatMap(field => [promptKey(false, field), promptKey(true, field)])]);
export const isWorkflowPromptAlias = (key: string) => friendlyPromptKeys.has(key);

function activePromptBindings(graph: Record<string, any>, roles: ReturnType<typeof promptRoleEvidence>["roles"]) {
  const bindings = new Map<string, Array<{ nodeId: string; inputName: string; shared: boolean }>>();
  for (const [nodeId, role] of roles) {
    const node = graph[nodeId];
    const primitive = primitiveTextNodes.has(node.class_type);
    for (const inputName of primitive ? ["value"] : conditioningTextFields(node.class_type)) {
      if (typeof node.inputs[inputName] !== "string") continue;
      const target = { nodeId, inputName, shared: role.size === 2 };
      const keys = [...role].map(active => promptKey(active === "negative", primitive ? "text" : inputName));
      if (role.has("positive")) keys.push("prompt");
      for (const key of keys) {
        const targets = bindings.get(key) ?? [];
        targets.push(target);
        bindings.set(key, targets);
      }
    }
  }
  return bindings;
}

/** A friendly alias must identify one graph input, not whichever branch was
 * inserted first. Stored bindings may be used when still correct, but must
 * never be silently redirected. Explicit node/input edits are unaffected. */
function resolvePromptAliases(
  graph: Record<string, any>, specs: readonly WorkflowParamSpec[], overrides: Record<string, unknown>,
  objectInfo?: Record<string, unknown>, scopedToOutput = false,
): Record<string, unknown> {
  const requested = Object.keys(overrides).filter(isWorkflowPromptAlias);
  if (!requested.length) return overrides;
  const { roles, outputReachable, suppressed } = promptRoleEvidence(graph, objectInfo);
  const bindings = activePromptBindings(graph, roles);
  const values = { ...overrides };
  for (const key of requested) {
    const candidates = bindings.get(key);
    const storedAlias = specs.find(spec => spec.key === key) ??
      (key === "prompt" ? specs.find(spec => spec.key === "positive_prompt") : undefined);
    if (!candidates?.length) {
      // An explicit, live output selection may narrow aliases, but must not
      // pick an unclassified text socket based on its title or saved default.
      if (scopedToOutput) throw Error("所选输出没有可确认的对应提示词输入。请核对连线，或使用确切的节点 ID.输入名。");
      // Fallback is for genuinely unclassified roles (e.g. snippets), not a
      // known detached encoder or an old alias for the opposite proven role.
      const fallback = storedAlias ?? (key === "prompt" ? specs.find(spec => spec.kind === "positive_prompt") : undefined);
      const expectedRole = key.startsWith("negative_") ? "negative" : "positive";
      const traced = fallback && roles.get(fallback.nodeId);
      if (fallback && ((outputReachable && !outputReachable.has(fallback.nodeId)) ||
          (suppressed.has(fallback.nodeId) && !traced?.size) ||
          (traced?.size && !traced.has(expectedRole))))
        throw Error("提示词别名未指向作用于输出的对应提示词输入。请核对连线，或使用确切的节点 ID.输入名。");
      continue;
    }
    if (candidates.length !== 1)
      throw Error("提示词别名对应不唯一的活动输入，请使用确切的节点 ID.输入名。");
    const target = candidates[0];
    const matches = (spec: WorkflowParamSpec) => spec.nodeId === target.nodeId && spec.inputName === target.inputName;
    if (storedAlias && !matches(storedAlias))
      throw Error("保存的提示词别名与实际连线不符。请使用确切的节点 ID.输入名，或重新导入后核对参数。");
    const exact = storedAlias ?? specs.find(matches);
    if (!exact)
      throw Error("已保存的参数没有列出该提示词输入。请使用确切的节点 ID.输入名，或重新导入后核对参数。");
    if (exact.key === key) continue;
    if (Object.hasOwn(values, exact.key) && values[exact.key] !== values[key])
      throw Error(target.shared ? "此工作流的正反提示词连接同一文本输入，不能单独覆盖不同值。"
        : "同一提示词输入指定了冲突的值。请只使用一个参数键。");
    values[exact.key] = values[key];
    delete values[key];
  }
  return values;
}

export function extractWorkflowParams(apiPrompt: Record<string, any>, objectInfo?: Record<string, unknown>): {
  params: WorkflowParamSpec[];
  loadArea: WorkflowLoadAreaSlot[];
} {
  const params: WorkflowParamSpec[] = [];
  const loadArea: WorkflowLoadAreaSlot[] = [];

  // Follow executable conditioning through common wrappers instead of guessing from
  // encoder order or titles. This is shared with the guarded API workflow library.
  const { roles, outputReachable, suppressed } = promptRoleEvidence(apiPrompt, objectInfo);
  const promptBindings = activePromptBindings(apiPrompt, roles);

  let imgIdx = 0;
  let vidIdx = 0;
  let audIdx = 0;
  const usedKeys = new Set<string>();

  const claimKey = (preferred: string, nodeId: string, inputName: string, qualifiedOnly = false): string => {
    if (!qualifiedOnly && !usedKeys.has(preferred)) {
      usedKeys.add(preferred);
      return preferred;
    }
    const base = `node_${nodeId}_${inputName}`;
    let qualified = base;
    for (let n = 2; usedKeys.has(qualified); n++) qualified = `${base}_${n}`;
    usedKeys.add(qualified);
    return qualified;
  };

  for (const [nodeId, node] of Object.entries(apiPrompt)) {
    if (!node || typeof node !== "object") continue;
    const classType = String(node.class_type || "");
    const title = typeof node._meta?.title === "string" ? node._meta.title : undefined;
    const inputs = (node.inputs || {}) as Record<string, any>;

    const samplingSeed = "sampling_mode.seed";
    if (isTextSamplingSeed(classType, samplingSeed, inputs) && seedInteger(inputs[samplingSeed]) !== undefined) {
      params.push({
        key: claimKey("text_sampling_seed", nodeId, samplingSeed),
        label: "Text Sampling Seed", labelZh: "文本采样种子 (Seed)",
        kind: "seed", valueType: "integer", nodeId, nodeType: classType, nodeTitle: title,
        inputName: samplingSeed, defaultValue: inputs[samplingSeed], currentValue: inputs[samplingSeed],
      });
    }

    // 1. Prompt text & standalone guidance nodes
    if (classType === "FluxGuidance" && typeof inputs.guidance === "number") {
      params.push({
        key: claimKey("guidance", nodeId, "guidance"),
        label: "Flux Guidance",
        labelZh: "引导系数 (Flux Guidance)",
        kind: "cfg",
        valueType: "number",
        nodeId,
        nodeType: classType,
        nodeTitle: title,
        inputName: "guidance",
        defaultValue: inputs.guidance,
        currentValue: inputs.guidance,
        min: 0,
        max: 30,
        step: 0.5,
      });
    }

    const role = roles.get(nodeId);
    const linkedPrompt = !!role && primitiveTextNodes.has(classType);
    if (linkedPrompt || textNodes.has(classType) || (typeof inputs.text === "string" && /CLIPTextEncode/i.test(classType))) {
      const titleLower = (title || "").toLowerCase();
      // Preserve the legacy negative alias for one shared scalar, but reserve
      // both names above so an inactive literal cannot claim the positive alias.
      const isNegative = role?.has("negative") ?? (
        /(?:^|[^a-z0-9])neg(?:ative)?(?:$|[^a-z0-9])/.test(titleLower) ||
        titleLower.includes("负") ||
        titleLower.includes("反向")
      );
      const kind: ParamKind = isNegative ? "negative_prompt" : "positive_prompt";
      const textFields = linkedPrompt ? ["value"] : conditioningTextFields(classType);

      for (const field of textFields) {
        if (typeof inputs[field] !== "string") continue;
        const preferred = promptKey(isNegative, linkedPrompt ? "text" : field);
        params.push({
          key: claimKey(preferred, nodeId, field, (outputReachable !== undefined && !outputReachable.has(nodeId)) ||
            (suppressed.has(nodeId) && !role) ||
            (promptBindings.get(preferred)?.length ?? 0) > (role ? 1 : 0)),
          label: `${role?.size === 2 ? "Shared Positive/Negative" : isNegative ? "Negative" : "Positive"} Prompt (${field})`,
          labelZh: role?.size === 2 ? "正反共用提示词" : isNegative ? "反向提示词" : "正向提示词",
          kind,
          valueType: "string",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: field,
          defaultValue: inputs[field],
          currentValue: inputs[field],
        });
      }
      if (!linkedPrompt && typeof inputs.guidance === "number") {
        params.push({
          key: claimKey("guidance", nodeId, "guidance"),
          label: "Guidance",
          labelZh: "引导系数 (Guidance)",
          kind: "cfg",
          valueType: "number",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: "guidance",
          defaultValue: inputs.guidance,
          currentValue: inputs.guidance,
          min: 0,
          max: 30,
          step: 0.5,
        });
      }
      continue;
    }

    // 2. Sampler / noise parameters
    if (SAMPLER_NODE_TYPES.has(classType) || classType === "RandomNoise" || classType === "BasicScheduler" || classType === "CFGGuider") {
      const specEntries: Array<{
        inputName: string;
        preferred: string;
        label: string;
        labelZh: string;
        kind: ParamKind;
        valueType: WorkflowParamSpec["valueType"];
        min?: number;
        max?: number;
        step?: number;
      }> = [
        { inputName: "seed", preferred: "seed", label: "Seed", labelZh: "随机种子 (Seed)", kind: "seed", valueType: "integer", min: -1 },
        { inputName: "noise_seed", preferred: "seed", label: "Noise Seed", labelZh: "随机种子 (Seed)", kind: "seed", valueType: "integer", min: -1 },
        { inputName: "steps", preferred: "steps", label: "Steps", labelZh: "采样步数 (Steps)", kind: "steps", valueType: "integer", min: 1, max: 200, step: 1 },
        { inputName: "cfg", preferred: "cfg", label: "CFG Scale", labelZh: "提示词引导 (CFG)", kind: "cfg", valueType: "number", min: 0, max: 30, step: 0.5 },
        { inputName: "cfg_conds", preferred: "cfg_conds", label: "CFG Conds", labelZh: "主引导强度 (CFG Conds)", kind: "cfg", valueType: "number", min: 0, max: 100, step: 0.5 },
        { inputName: "cfg_cond2_negative", preferred: "cfg_cond2_negative", label: "CFG Negative", labelZh: "次引导强度 (CFG Neg)", kind: "cfg", valueType: "number", min: 0, max: 100, step: 0.5 },
        { inputName: "style", preferred: "style", label: "Guider Style", labelZh: "引导风格 (Style)", kind: "string", valueType: "string" },
        { inputName: "guidance", preferred: "guidance", label: "Guidance", labelZh: "Flux 引导强度 (Guidance)", kind: "cfg", valueType: "number", min: 0, max: 100, step: 0.5 },
        { inputName: "sampler_name", preferred: "sampler", label: "Sampler", labelZh: "采样器", kind: "sampler", valueType: "string" },
        { inputName: "scheduler", preferred: "scheduler", label: "Scheduler", labelZh: "调度器", kind: "scheduler", valueType: "string" },
        { inputName: "denoise", preferred: "denoise", label: "Denoise", labelZh: "重绘幅度 (Denoise)", kind: "denoise", valueType: "number", min: 0, max: 1, step: 0.05 },
        { inputName: "start_at_step", preferred: "start_at_step", label: "Start Step", labelZh: "起始步数", kind: "number", valueType: "integer", min: 0, max: 10000, step: 1 },
        { inputName: "end_at_step", preferred: "end_at_step", label: "End Step", labelZh: "结束步数", kind: "number", valueType: "integer", min: 1, max: 10000, step: 1 },
        { inputName: "max_shift", preferred: "max_shift", label: "Max Shift", labelZh: "最大偏移 (Max Shift)", kind: "number", valueType: "number", min: 0, max: 100, step: 0.01 },
        { inputName: "base_shift", preferred: "base_shift", label: "Base Shift", labelZh: "基础偏移 (Base Shift)", kind: "number", valueType: "number", min: 0, max: 100, step: 0.01 },
        { inputName: "shift", preferred: "shift", label: "Shift", labelZh: "时间步偏移 (Shift)", kind: "number", valueType: "number", min: 0, max: 100, step: 0.1 },
        { inputName: "stretch", preferred: "stretch", label: "Stretch", labelZh: "LTXV 拉伸", kind: "boolean", valueType: "boolean" },
        { inputName: "terminal", preferred: "terminal", label: "Terminal", labelZh: "终止步长 (Terminal)", kind: "number", valueType: "number", min: 0, max: 1, step: 0.01 },
        { inputName: "sampling", preferred: "sampling", label: "Sampling Mode", labelZh: "采样模式", kind: "string", valueType: "string" },
        { inputName: "zsnr", preferred: "zsnr", label: "Zero SNR", labelZh: "零终端信噪比 (ZSNR)", kind: "boolean", valueType: "boolean" },
        { inputName: "add_noise", preferred: "add_noise", label: "Add Noise", labelZh: "添加噪声", kind: "string", valueType: "string" },
        { inputName: "return_with_leftover_noise", preferred: "return_with_leftover_noise", label: "Return Leftover Noise", labelZh: "保留剩余噪声", kind: "string", valueType: "string" },
      ];

      for (const spec of specEntries) {
        const val = inputs[spec.inputName];
        if (val === undefined || Array.isArray(val)) continue;
        // SamplerCustom exposes a BOOLEAN; KSamplerAdvanced still exposes
        // the similarly named legacy string combo. Preserve the actual type.
        const valueType = spec.inputName === "add_noise" && typeof val === "boolean"
          ? "boolean" : spec.valueType;
        params.push({
          key: claimKey(spec.preferred, nodeId, spec.inputName),
          label: spec.label,
          labelZh: spec.labelZh,
          kind: spec.kind,
          valueType,
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: spec.inputName,
          defaultValue: val,
          currentValue: val,
          min: spec.min,
          max: spec.max,
          step: spec.step,
        });
      }
    }

    // 3. Latent resolution, video length, scale, tiled VAE, and batch size
    if (/Latent|Wan|ImageScale|ImageCrop|EmptyImage/i.test(classType) || typeof inputs.width === "number" || typeof inputs.height === "number" || typeof inputs.length === "number") {
      for (const dim of [
        { name: "width", key: "width", label: "Width", labelZh: "宽度 (Width)", kind: "width" as const, min: 64, max: 8192, step: 8 },
        { name: "height", key: "height", label: "Height", labelZh: "高度 (Height)", kind: "height" as const, min: 64, max: 8192, step: 8 },
        { name: "batch_size", key: "batch_size", label: "Batch Size", labelZh: "生成批次 (Batch Size)", kind: "batch_size" as const, min: 1, max: 64, step: 1 },
        { name: "length", key: "frames", label: "Frames", labelZh: "视频帧数 (Length)", kind: "frames" as const, min: 1, max: 4096, step: 1 },
      ]) {
        const val = inputs[dim.name];
        if (typeof val !== "number") continue;
        params.push({
          key: claimKey(dim.key, nodeId, dim.name),
          label: dim.label,
          labelZh: dim.labelZh,
          kind: dim.kind,
          valueType: "integer",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: dim.name,
          defaultValue: val,
          currentValue: val,
          min: dim.min,
          max: dim.max,
          step: dim.step,
        });
      }
      if (typeof inputs.scale_by === "number") {
        params.push({
          key: claimKey("scale_by", nodeId, "scale_by"),
          label: "Scale Factor",
          labelZh: "缩放倍率",
          kind: "number",
          valueType: "number",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: "scale_by",
          defaultValue: inputs.scale_by,
          currentValue: inputs.scale_by,
          min: 0.01,
          max: 16,
          step: 0.1,
        });
      }
    }
    if (/Tiled/i.test(classType)) {
      for (const [field, pref, label, labelZh, min, max] of [
        ["tile_size", "tile_size", "Tile Size", "分块大小", 64, 4096],
        ["overlap", "tile_overlap", "Tile Overlap", "分块重叠", 0, 1024],
        ["temporal_size", "temporal_size", "Temporal Tile Size", "时序分块大小", 8, 512],
        ["temporal_overlap", "temporal_overlap", "Temporal Overlap", "时序重叠", 0, 256],
      ] as const) {
        if (typeof inputs[field] === "number") {
          params.push({
            key: claimKey(pref, nodeId, field),
            label,
            labelZh,
            kind: "number",
            valueType: "integer",
            nodeId,
            nodeType: classType,
            nodeTitle: title,
            inputName: field,
            defaultValue: inputs[field],
            currentValue: inputs[field],
            min,
            max,
            step: 8,
          });
        }
      }
    }
    if (/Audio/i.test(classType)) {
      for (const [field, pref, label, labelZh, vt, min, max] of [
        ["duration", "duration", "Audio Duration", "音频时长 (秒)", "number", 0.01, 600],
        ["seconds", "duration", "Audio Duration", "音频时长 (秒)", "number", 0.01, 600],
        ["sample_rate", "sample_rate", "Sample Rate", "采样率", "integer", 1000, 192000],
        ["channels", "channels", "Channels", "声道数", "integer", 1, 8],
        ["seconds_start", "seconds_start", "Start Seconds", "起始时间 (秒)", "number", 0, 600],
        ["seconds_total", "seconds_total", "Total Seconds", "总时长 (秒)", "number", 0.01, 600],
      ] as const) {
        if (typeof inputs[field] === "number") {
          params.push({
            key: claimKey(pref, nodeId, field),
            label,
            labelZh,
            kind: "number",
            valueType: vt,
            nodeId,
            nodeType: classType,
            nodeTitle: title,
            inputName: field,
            defaultValue: inputs[field],
            currentValue: inputs[field],
            min,
            max,
          });
        }
      }
    }

    // 4. Models, LoRAs, ControlNets, Upscalers, & CLIP loaders
    for (const [inName, val] of Object.entries(inputs)) {
      if (typeof val !== "string" || Array.isArray(val)) continue;
      if (inName === "ckpt_name" || inName === "unet_name" || inName === "diffusion_model") {
        params.push({
          key: claimKey("model", nodeId, inName),
          label: `Model (${inName})`,
          labelZh: "基础模型",
          kind: "model",
          valueType: "string",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: inName,
          defaultValue: val,
          currentValue: val,
        });
      } else if (inName === "vae_name") {
        params.push({
          key: claimKey("vae", nodeId, inName),
          label: "VAE",
          labelZh: "VAE 模型",
          kind: "vae",
          valueType: "string",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: inName,
          defaultValue: val,
          currentValue: val,
        });
      } else if (inName === "lora_name") {
        params.push({
          key: claimKey("lora", nodeId, inName),
          label: "LoRA",
          labelZh: "LoRA 模型",
          kind: "lora",
          valueType: "string",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: inName,
          defaultValue: val,
          currentValue: val,
        });
      } else if (inName === "control_net_name") {
        params.push({
          key: claimKey("controlnet", nodeId, inName),
          label: "ControlNet Model",
          labelZh: "ControlNet 模型",
          kind: "model",
          valueType: "string",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: inName,
          defaultValue: val,
          currentValue: val,
        });
      } else if (inName === "model_name" && /Upscale|ModelPatch|Controlnet/i.test(classType)) {
        params.push({
          key: claimKey(/Upscale/i.test(classType) ? "upscale_model" : "model_patch", nodeId, inName),
          label: /Upscale/i.test(classType) ? "Upscale Model" : "Model Patch",
          labelZh: /Upscale/i.test(classType) ? "超分放大模型" : "模型补丁",
          kind: "model",
          valueType: "string",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: inName,
          defaultValue: val,
          currentValue: val,
        });
      } else if (["clip_name", "clip_name1", "clip_name2", "clip_name3", "clip_name4"].includes(inName)) {
        params.push({
          key: claimKey(inName, nodeId, inName),
          label: `CLIP (${inName})`,
          labelZh: classType === "CLIPVisionLoader" ? "视觉编码器" : "文本编码器",
          kind: "model",
          valueType: "string",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: inName,
          defaultValue: val,
          currentValue: val,
        });
      } else if (
        ["audio_encoder_name", "style_model_name", "gligen_name", "hypernetwork_name", "photomaker_model_name", "ipadapter_file"].includes(inName)
      ) {
        const shortPref = inName.replace(/_name$|_file$/, "");
        params.push({
          key: claimKey(shortPref, nodeId, inName),
          label: `Model (${inName})`,
          labelZh: inName === "audio_encoder_name" ? "音频编码器" : `附加模型 (${shortPref})`,
          kind: "model",
          valueType: "string",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: inName,
          defaultValue: val,
          currentValue: val,
        });
      }
    }

    if (classType === "CLIPSetLastLayer" && typeof inputs.stop_at_clip_layer === "number") {
      params.push({
        key: claimKey("stop_at_clip_layer", nodeId, "stop_at_clip_layer"),
        label: "CLIP Stop At Layer",
        labelZh: "CLIP 截断层数",
        kind: "number",
        valueType: "integer",
        nodeId,
        nodeType: classType,
        nodeTitle: title,
        inputName: "stop_at_clip_layer",
        defaultValue: inputs.stop_at_clip_layer,
        currentValue: inputs.stop_at_clip_layer,
        min: -24,
        max: -1,
        step: 1,
      });
    }
    if (/^Primitive(?:Int|Float|String|StringMultiline|Boolean)$/i.test(classType) && inputs.value !== undefined && !Array.isArray(inputs.value)) {
      const val = inputs.value;
      if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
        const vt: WorkflowParamSpec["valueType"] =
          typeof val === "boolean"
            ? "boolean"
            : typeof val === "string"
              ? "string"
              : classType === "PrimitiveInt"
                ? "integer"
                : "number";
        params.push({
          key: claimKey("primitive_value", nodeId, "value"),
          label: title || `${classType} #${nodeId}`,
          labelZh: title || `全局参数 #${nodeId}`,
          kind: vt === "boolean" ? "boolean" : vt === "string" ? "string" : "number",
          valueType: vt,
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: "value",
          defaultValue: val,
          currentValue: val,
        });
      }
    }

    if (/LoraLoader/i.test(classType)) {
      for (const [field, pref, label, labelZh] of [
        ["strength_model", "lora_strength_model", "LoRA Model Strength", "LoRA 模型权重"],
        ["strength_clip", "lora_strength_clip", "LoRA CLIP Strength", "LoRA CLIP 权重"],
      ] as const) {
        if (typeof inputs[field] === "number") {
          params.push({
            key: claimKey(pref, nodeId, field),
            label,
            labelZh,
            kind: "number",
            valueType: "number",
            nodeId,
            nodeType: classType,
            nodeTitle: title,
            inputName: field,
            defaultValue: inputs[field],
            currentValue: inputs[field],
            min: -10,
            max: 10,
            step: 0.05,
          });
        }
      }
    }

    if (/ControlNetApply/i.test(classType)) {
      for (const [field, pref, label, labelZh, maxVal] of [
        ["strength", "controlnet_strength", "ControlNet Strength", "ControlNet 强度", 2],
        ["start_percent", "controlnet_start", "ControlNet Start", "ControlNet 起始比例", 1],
        ["end_percent", "controlnet_end", "ControlNet End", "ControlNet 结束比例", 1],
      ] as const) {
        if (typeof inputs[field] === "number") {
          params.push({
            key: claimKey(pref, nodeId, field),
            label,
            labelZh,
            kind: "number",
            valueType: "number",
            nodeId,
            nodeType: classType,
            nodeTitle: title,
            inputName: field,
            defaultValue: inputs[field],
            currentValue: inputs[field],
            min: 0,
            max: maxVal,
            step: 0.05,
          });
        }
      }
    }

    // 5. Media Load Nodes -> Load Area slot assignment
    for (const rule of MEDIA_LOAD_NODES) {
      if (!rule.types.test(classType)) continue;
      const preferredInput = classType === "LoadVideo" ? "file" : rule.inputName;
      const actualInput =
        Object.hasOwn(inputs, preferredInput)
          ? preferredInput
          : Object.keys(inputs).find((k) => ["image", "video", "audio", "file"].includes(k)) ||
            preferredInput;
      const val = inputs[actualInput];
      if (Array.isArray(val)) continue;

      let slotId = "";
      if (rule.mediaType === "image") {
        imgIdx += 1;
        slotId = `image_${imgIdx}`;
      } else if (rule.mediaType === "video") {
        vidIdx += 1;
        slotId = `video_${vidIdx}`;
      } else {
        audIdx += 1;
        slotId = `audio_${audIdx}`;
      }

      const filename = typeof val === "string" ? val : undefined;
      loadArea.push({
        slotId,
        mediaType: rule.mediaType,
        label: title || `${rule.labelZh} (${slotId})`,
        nodeId,
        nodeType: classType,
        inputName: actualInput,
        filename,
      });

      params.push({
        key: claimKey(slotId, nodeId, actualInput),
        label: title || `${rule.mediaType} (${slotId})`,
        labelZh: `${rule.labelZh} (${slotId})`,
        kind: rule.mediaType,
        valueType: "string",
        nodeId,
        nodeType: classType,
        nodeTitle: title,
        inputName: actualInput,
        defaultValue: filename || "",
        currentValue: filename || "",
        loadAreaSlot: slotId,
      });
      break;
    }

    // 6. FPS / video / filename_prefix on save/video nodes
    if (typeof inputs.frame_rate === "number" || typeof inputs.fps === "number") {
      const fpsField = typeof inputs.frame_rate === "number" ? "frame_rate" : "fps";
      params.push({
        key: claimKey("fps", nodeId, fpsField),
        label: "FPS",
        labelZh: "帧率 (FPS)",
        kind: "fps",
        valueType: "number",
        nodeId,
        nodeType: classType,
        nodeTitle: title,
        inputName: fpsField,
        defaultValue: inputs[fpsField],
        currentValue: inputs[fpsField],
        min: 1,
        max: 120,
        step: 1,
      });
    }
    if (/SaveVideo|VHS_VideoCombine|SaveWEBM|SaveAnimatedPNG|SaveAnimatedWEBP/i.test(classType)) {
      if (typeof inputs.crf === "number") {
        params.push({
          key: claimKey("crf", nodeId, "crf"),
          label: "CRF Quality",
          labelZh: "视频画质 (CRF)",
          kind: "number",
          valueType: "number",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: "crf",
          defaultValue: inputs.crf,
          currentValue: inputs.crf,
          min: 0,
          max: 63,
          step: 1,
        });
      }
      if (typeof inputs.format === "string" && !Array.isArray(inputs.format)) {
        params.push({
          key: claimKey("video_format", nodeId, "format"),
          label: "Format",
          labelZh: "输出格式",
          kind: "string",
          valueType: "string",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: "format",
          defaultValue: inputs.format,
          currentValue: inputs.format,
        });
      }
      if (typeof inputs.codec === "string" && !Array.isArray(inputs.codec)) {
        params.push({
          key: claimKey("video_codec", nodeId, "codec"),
          label: "Codec",
          labelZh: "视频编码",
          kind: "string",
          valueType: "string",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: "codec",
          defaultValue: inputs.codec,
          currentValue: inputs.codec,
        });
      }
      if (typeof inputs.lossless === "boolean") {
        params.push({
          key: claimKey("lossless", nodeId, "lossless"),
          label: "Lossless",
          labelZh: "无损压缩",
          kind: "boolean",
          valueType: "boolean",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: "lossless",
          defaultValue: inputs.lossless,
          currentValue: inputs.lossless,
        });
      }
      for (const [k, v] of Object.entries(inputs)) {
        if (!/^format\.(?:codec(?:\.encoding(?:\.crf)?)?|quality)$/.test(k) || Array.isArray(v)) continue;
        if (typeof v === "number") {
          params.push({
            key: claimKey("crf", nodeId, k),
            label: `Video ${k}`,
            labelZh: `编码参数 (${k})`,
            kind: "number",
            valueType: "number",
            nodeId,
            nodeType: classType,
            nodeTitle: title,
            inputName: k,
            defaultValue: v,
            currentValue: v,
            min: 0,
            max: 63,
            step: 1,
          });
        } else if (typeof v === "string") {
          const last = k.split(".").at(-1) || k;
          params.push({
            key: claimKey(last === "codec" ? "video_codec" : last, nodeId, k),
            label: `Video ${k}`,
            labelZh: last === "codec" ? "视频编码" : `格式选项 (${k})`,
            kind: "string",
            valueType: "string",
            nodeId,
            nodeType: classType,
            nodeTitle: title,
            inputName: k,
            defaultValue: v,
            currentValue: v,
          });
        }
      }
    }
    if (/Audio/i.test(classType)) {
      for (const [k, v] of Object.entries(inputs)) {
        if (!["format", "quality", "format.quality"].includes(k) || typeof v !== "string" || Array.isArray(v)) continue;
        params.push({
          key: claimKey(k === "format" ? "audio_format" : "audio_quality", nodeId, k),
          label: `Audio ${k}`,
          labelZh: k === "format" ? "音频格式" : "音频音质",
          kind: "string",
          valueType: "string",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: k,
          defaultValue: v,
          currentValue: v,
        });
      }
    }
    if (typeof inputs.filename_prefix === "string" && /Save/i.test(classType)) {
      params.push({
        key: claimKey("filename_prefix", nodeId, "filename_prefix"),
        label: "Filename Prefix",
        labelZh: "输出文件名前缀",
        kind: "string",
        valueType: "string",
        nodeId,
        nodeType: classType,
        nodeTitle: title,
        inputName: "filename_prefix",
        defaultValue: inputs.filename_prefix,
        currentValue: inputs.filename_prefix,
      });
    }
  }

  return { params: withRegionCoordinates(apiPrompt,params), loadArea };
}

/** Add the editable scalar coordinates also for templates saved before they
 * were included in the parameter index. Existing keys and defaults win. */
export function withRegionCoordinates(graph:Record<string,any>,params:WorkflowParamSpec[]):WorkflowParamSpec[] {
  const extra:WorkflowParamSpec[]=[];
  const keys=new Set(params.map(param=>param.key));
  for(const [nodeId,node] of Object.entries(graph??{})){
    const nodeType=node?.class_type;
    if(nodeType!=="ImageCrop"&&nodeType!=="ImageCompositeMasked"&&nodeType!=="CropMask")continue;
    for(const inputName of ["x","y"]){
      const key=`${nodeId}.${inputName}`,value=node.inputs?.[inputName];
      if(!Number.isSafeInteger(value)||value<0||keys.has(key)||
         params.some(param=>param.nodeId===nodeId&&param.inputName===inputName))continue;
      extra.push({key,inputName,nodeId,nodeType,kind:"number",valueType:"integer",
        label:`${nodeType} ${inputName.toUpperCase()}`,labelZh:`${nodeType==="ImageCompositeMasked"?"贴回":"裁切"} ${inputName.toUpperCase()} 坐标`,
        defaultValue:value,currentValue:value,min:0,step:1});
    }
  }
  return extra.length?[...params,...extra]:params;
}

function resolveChoicesFromObjectInfoSpec(spec: unknown): string[] | undefined {
  if (!Array.isArray(spec) || spec.length === 0) return undefined;
  if (Array.isArray(spec[0])) {
    return spec[0].slice(0, 500).map((v) => String(v));
  }
  const typeStr = String(spec[0] || "").toUpperCase();
  const opts = spec[1];
  if (typeStr === "COMBO" && opts && typeof opts === "object" && Array.isArray((opts as any).options)) {
    return (opts as any).options.slice(0, 500).map((v: unknown) => String(v));
  }
  if (typeStr === DYNAMIC_COMBO_V3)
    return dynamicComboChoiceSlots(spec)?.filter((value): value is string => value !== undefined).slice(0, 500);
  return undefined;
}

export function enrichWorkflowParamsLive(
  params: WorkflowParamSpec[],
  objectInfo?: Record<string, any>,
  apiPrompt?: Record<string, unknown>,
): WorkflowParamSpec[] {
  if (!objectInfo) return params;
  const lookup = parameterInputLookup(params, objectInfo, apiPrompt);
  return params.map((param) => {
    const { spec, dynamicPath } = lookup(param);
    if (!Array.isArray(spec) && !dynamicPath) return param;
    if (dynamicPath) {
      const { choices: _choices, min: _min, max: _max, step: _step, ...rest } = param;
      param = rest;
    }
    if (!Array.isArray(spec)) return param;
    const choices = resolveChoicesFromObjectInfoSpec(spec);
    const enriched = { ...param };
    if (spec[0] === DYNAMIC_COMBO_V3) enriched.dynamicSelector = true;
    else delete enriched.dynamicSelector;
    if (choices) enriched.choices = choices;
    else delete enriched.choices;
    const options = spec[1];
    for (const bound of ["min", "max", "step"] as const) {
      const v = options?.[bound];
      if (typeof v === "number" && Number.isFinite(v) && (param.kind !== "seed" || Number.isSafeInteger(v)))
        enriched[bound] = v;
    }
    return enriched;
  });
}

export function extractWorkflowTopology(
  apiPrompt: Record<string, any>,
  options: { offset?: number; limit?: number; classFilter?: string } = {},
) {
  const offset = typeof options.offset === "number" && Number.isFinite(options.offset) && options.offset > 0
    ? Math.floor(options.offset)
    : 0;
  const limit = typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
    ? Math.min(200, Math.floor(options.limit))
    : 200;
  const filter = options.classFilter?.trim().toLowerCase();
  return Object.entries(apiPrompt || {})
    .filter(([, n]) => {
      if (!n || typeof n !== "object") return false;
      if (filter && !String((n as any).class_type || "").toLowerCase().includes(filter)) return false;
      return true;
    })
    .slice(offset, offset + limit)
    .map(([id, node]) => {
      const inputs: Record<string, unknown> = {};
      for (const [k, v] of Object.entries((node as any).inputs || {})) {
        if (isApiLink(v)) {
          inputs[k] = { type: "link", fromNodeId: v[0], fromSlot: v[1] };
        } else if (Array.isArray(v)) {
          inputs[k] = { type: "invalid_link" };
        } else if (typeof v === "string") {
          inputs[k] = { type: "value", value: v.length > 200 ? `${v.slice(0, 200)}…` : v };
        } else if (typeof v === "number" || typeof v === "boolean") {
          inputs[k] = { type: "value", value: v };
        }
      }
      return {
        id,
        classType: String((node as any).class_type || ""),
        ...(typeof (node as any)._meta?.title === "string" ? { title: (node as any)._meta.title } : {}),
        inputs,
      };
    });
}

const randomSeedRequest = Symbol("random Seed request");

function normalizeSeed(value: unknown): number | string | typeof randomSeedRequest {
  if (value === -1 || value === "-1" || value === "random") return randomSeedRequest;
  const integer = seedInteger(value);
  if (integer === undefined) throw Error("Seed 须为精确的无符号 64 位整数。整数较大时，请用十进制字符串。");
  return seedValue(integer);
}

export function generateRandomSeed(): number {
  return randomInt(1, 2_147_483_647);
}

/**
 * Applies user/agent parameter overrides onto a deep clone of the API prompt.
 * Supports:
 * - Semantic keys (positive_prompt, negative_prompt, seed, steps, cfg, width, height, image_1...)
 * - Direct node overrides ("<nodeId>.<inputName>": value)
 * - Auto-randomizing seed when value is -1 or "random"
 * - Integer rounding for integer params
 */
export function applyWorkflowParams(
  baseApiPrompt: Record<string, any>,
  paramSpecs: WorkflowParamSpec[],
  overrides: Record<string, unknown> = {},
  options: {
    randomSeed?: (target: SeedTarget, inputs: Readonly<Record<string, unknown>>) => number | string;
    additionalOverrideLayers?: readonly Record<string, unknown>[];
    promptRoleCatalog?: Record<string, unknown>;
    /** Internally selected, live-proven output subgraph; not an argument supplied by callers. */
    promptRoleGraph?: Record<string, any>;
  } = {},
): { prompt: Record<string, any>; resolvedParams: Record<string, unknown>; writtenInputs: ReadonlyMap<string, ReadonlySet<string>> } {
  const prompt = structuredClone(baseApiPrompt);
  const resolvedParams: Record<string, unknown> = {};
  const specByKey = new Map(paramSpecs.map((s) => [s.key, s]));
  const locationKey = (nodeId: string, inputName: string) => JSON.stringify([nodeId, inputName]);
  const specsByLocation = new Map<string, WorkflowParamSpec[]>();

  // Preserve current param values first and index an exact socket's aliases.
  for (const spec of paramSpecs) {
    const inputs = prompt[spec.nodeId]?.inputs;
    const present = inputs && Object.hasOwn(inputs, spec.inputName);
    // Do not report saved values for sockets absent from the actual payload.
    // Empty reviewed media placeholders remain available for assignment.
    const val = present ? inputs[spec.inputName] : spec.loadAreaSlot ? spec.currentValue ?? spec.defaultValue : undefined;
    if (val !== undefined) resolvedParams[spec.key] = val;
    const location = locationKey(spec.nodeId, spec.inputName);
    const related = specsByLocation.get(location) ?? [];
    related.push(spec);
    specsByLocation.set(location, related);
  }

  type Write = { nodeId: string; inputName: string; value: unknown; keys: Set<string> };
  const pending = new Map<string, Write>();
  const roleGraph = options.promptRoleGraph ?? baseApiPrompt;
  for (const layer of [overrides, ...(options.additionalOverrideLayers ?? [])]) {
    const writes = new Map<string, Write>();
    for (const [rawKey, rawVal] of Object.entries(resolvePromptAliases(roleGraph, paramSpecs, layer, options.promptRoleCatalog, options.promptRoleGraph !== undefined))) {
      if (rawVal === undefined) continue;

      const direct = /^([^.]+)\.(.+)$/.exec(rawKey);
      let nodeId: string, inputName: string, value: unknown = rawVal;
      const keys = new Set<string>();
      if (direct && Object.hasOwn(prompt, direct[1]) && prompt[direct[1]]?.inputs) {
        [, nodeId, inputName] = direct;
        const related = specsByLocation.get(locationKey(nodeId, inputName)) ?? [];
        keys.add(rawKey);
        for (const spec of related) keys.add(spec.key);
        if (related.some(s => s.kind === "seed") ||
          (!inputName.includes(".") && isSeedInput(inputName)) ||
          isTextSamplingSeed(prompt[nodeId].class_type, inputName, prompt[nodeId].inputs)) value = normalizeSeed(rawVal);
        else if (related.some(s => s.valueType === "integer") && typeof rawVal === "number" && Number.isFinite(rawVal))
          value = Math.round(rawVal);
      } else {
        const exact = specByKey.get(rawKey) ?? (rawKey === "prompt" ? specByKey.get("positive_prompt") : undefined);
        const matches = exact ? [exact] : paramSpecs.filter(s => s.loadAreaSlot === rawKey ||
          s.inputName === rawKey || (rawKey === "prompt" && s.kind === "positive_prompt"));
        if (matches.length > 1)
          throw Error("参数 " + rawKey + " 对应多个输入，请明确使用 " +
            matches.slice(0, 6).map(s => s.nodeId + "." + s.inputName).join(" / ") + "。");
        const spec = matches[0];
        if (!spec || !prompt[spec.nodeId]?.inputs) {
          if (isWorkflowPromptAlias(rawKey)) throw Error("未知工作流参数：" + rawKey + "。请用 get_workflow 查看可用参数。");
          continue;
        }
        ({ nodeId, inputName } = spec);
        const target = Object.hasOwn(prompt, nodeId) ? prompt[nodeId] : undefined;
        const inputs = target?.inputs;
        const present = inputs && Object.hasOwn(inputs, inputName);
        // Persisted metadata is not authority to recreate a retired socket or
        // overwrite a cable. A reviewed media slot may intentionally start empty.
        if (!inputs || target.class_type !== spec.nodeType ||
          (present ? !["string", "number", "boolean"].includes(typeof inputs[inputName]) : !spec.loadAreaSlot))
          throw Error("保存的参数与图中可编辑的标量输入不符：" + rawKey + "。请重新核对工作流。");
        for (const related of specsByLocation.get(locationKey(nodeId, inputName)) ?? []) keys.add(related.key);
        if (spec.kind === "seed") value = normalizeSeed(rawVal);
        else if (spec.valueType === "integer" || spec.valueType === "number") {
          const n = typeof rawVal === "number" || typeof rawVal === "string" && rawVal.trim() !== "" ? Number(rawVal) : NaN;
          if (!Number.isFinite(n)) throw Error("参数必须是有限数值：" + rawKey);
          value = spec.valueType === "integer" ? Math.round(n) : n;
        } else if (spec.valueType === "boolean") {
          if (![true, false, "true", "false", 0, 1].includes(rawVal as any)) throw Error("参数必须是布尔值：" + rawKey);
          value = rawVal === true || rawVal === "true" || rawVal === 1;
        } else if (spec.valueType === "string" && typeof rawVal !== "string") {
          throw Error("参数必须是字符串：" + rawKey);
        }
      }

      const location = locationKey(nodeId, inputName);
      const prior = writes.get(location);
      if (prior) {
        // JSON object order and alias spelling are not authority to choose a
        // different value. Compare normalized values before sampling a Seed.
        if (prior.value !== value)
          throw Error("同一参数层给工作流输入 " + nodeId + "." + inputName + " 指定了冲突的值。请只使用一个参数键。");
        for (const key of keys) prior.keys.add(key);
      } else {
        writes.set(location, { nodeId, inputName, value, keys });
      }
    }
    for (const [location, write] of writes) {
      // A later layer is explicitly stronger (per-item edits, then media).
      // Do not execute a random Seed that it replaced.
      for (const key of pending.get(location)?.keys ?? []) write.keys.add(key);
      pending.set(location, write);
    }
  }
  // Resolve random seeds only after all fixed values are applied. Dynamic
  // branch inference must see the final selector, not object-key order.
  for (const { nodeId, inputName, value } of pending.values()) {
    if (value !== randomSeedRequest) prompt[nodeId].inputs[inputName] = value;
  }
  const byNode = new Map<string, Set<string>>();
  for (const { nodeId, inputName } of pending.values()) {
    const keys = byNode.get(nodeId) ?? new Set<string>();
    keys.add(inputName);
    byNode.set(nodeId, keys);
  }
  const catalog = options.promptRoleCatalog;
  if (catalog) {
    for (const [nodeId, keys] of byNode) {
      const { class_type, inputs } = prompt[nodeId];
      if (!Object.hasOwn(catalog, class_type)) continue;
      const removed = displacedDynamicWidgets(catalog[class_type], baseApiPrompt[nodeId].inputs, inputs, keys);
      for (const key of removed) {
        delete inputs[key];
        for (const spec of specsByLocation.get(locationKey(nodeId, key)) ?? []) delete resolvedParams[spec.key];
      }
    }
  }
  for (const { nodeId, inputName, value, keys } of pending.values()) {
    const resolved = value === randomSeedRequest
      ? options.randomSeed
        ? options.randomSeed({ nodeId, nodeType: prompt[nodeId].class_type, inputName }, prompt[nodeId].inputs)
        : generateRandomSeed()
      : value;
    prompt[nodeId].inputs[inputName] = resolved;
    for (const key of keys) resolvedParams[key] = resolved;
  }
  return { prompt, resolvedParams, writtenInputs: byNode };
}
