import { isSeedInput, seedInteger, seedValue } from "./seed.js";
import { randomInt } from "node:crypto";
import type { ParamKind, WorkflowLoadAreaSlot, WorkflowParamSpec } from "../shared/types.js";

const PROMPT_NODE_TYPES = new Set([
  "CLIPTextEncode",
  "CLIPTextEncodeSDXL",
  "CLIPTextEncodeFlux",
  "ConditioningCombine",
]);

const SAMPLER_NODE_TYPES = new Set([
  "KSampler",
  "KSamplerAdvanced",
  "SamplerCustom",
  "SamplerCustomAdvanced",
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

export function extractWorkflowParams(apiPrompt: Record<string, any>): {
  params: WorkflowParamSpec[];
  loadArea: WorkflowLoadAreaSlot[];
} {
  const params: WorkflowParamSpec[] = [];
  const loadArea: WorkflowLoadAreaSlot[] = [];

  // Identify which CLIPTextEncode nodes feed positive vs negative sampler inputs
  const positiveNodeIds = new Set<string>();
  const negativeNodeIds = new Set<string>();

  for (const node of Object.values(apiPrompt)) {
    if (!node || typeof node !== "object") continue;
    const inputs = node.inputs || {};
    if (Array.isArray(inputs.positive) && inputs.positive.length > 0) {
      positiveNodeIds.add(String(inputs.positive[0]));
    }
    if (Array.isArray(inputs.negative) && inputs.negative.length > 0) {
      negativeNodeIds.add(String(inputs.negative[0]));
    }
    // Trace through FluxGuidance / Conditioning nodes cleanly one hop
    if (node.class_type === "FluxGuidance" && Array.isArray(inputs.conditioning)) {
      positiveNodeIds.add(String(inputs.conditioning[0]));
    }
  }

  let imgIdx = 0;
  let vidIdx = 0;
  let audIdx = 0;
  const usedKeys = new Set<string>();

  const claimKey = (preferred: string, nodeId: string, inputName: string): string => {
    if (!usedKeys.has(preferred)) {
      usedKeys.add(preferred);
      return preferred;
    }
    const qualified = `node_${nodeId}_${inputName}`;
    usedKeys.add(qualified);
    return qualified;
  };

  for (const [nodeId, node] of Object.entries(apiPrompt)) {
    if (!node || typeof node !== "object") continue;
    const classType = String(node.class_type || "");
    const title = typeof node._meta?.title === "string" ? node._meta.title : undefined;
    const inputs = (node.inputs || {}) as Record<string, any>;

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

    if (PROMPT_NODE_TYPES.has(classType) || (typeof inputs.text === "string" && /CLIPTextEncode/i.test(classType))) {
      const titleLower = (title || "").toLowerCase();
      const isNegative =
        negativeNodeIds.has(nodeId) ||
        titleLower.includes("neg") ||
        titleLower.includes("负") ||
        titleLower.includes("反向");
      const kind: ParamKind = isNegative ? "negative_prompt" : "positive_prompt";
      const textFields =
        classType === "CLIPTextEncodeFlux"
          ? (["clip_l", "t5xxl"] as const)
          : classType === "CLIPTextEncodeSDXL"
            ? (["text_g", "text_l"] as const)
            : (["text"] as const);

      for (const field of textFields) {
        if (typeof inputs[field] !== "string") continue;
        const preferred =
          field === "text" ? (isNegative ? "negative_prompt" : "positive_prompt") : `${isNegative ? "negative" : "positive"}_${field}`;
        params.push({
          key: claimKey(preferred, nodeId, field),
          label: `${isNegative ? "Negative" : "Positive"} Prompt (${field})`,
          labelZh: isNegative ? "反向提示词" : "正向提示词",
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
      if (typeof inputs.guidance === "number") {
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
        { inputName: "sampler_name", preferred: "sampler", label: "Sampler", labelZh: "采样器", kind: "sampler", valueType: "string" },
        { inputName: "scheduler", preferred: "scheduler", label: "Scheduler", labelZh: "调度器", kind: "scheduler", valueType: "string" },
        { inputName: "denoise", preferred: "denoise", label: "Denoise", labelZh: "重绘幅度 (Denoise)", kind: "denoise", valueType: "number", min: 0, max: 1, step: 0.05 },
        { inputName: "start_at_step", preferred: "start_at_step", label: "Start Step", labelZh: "起始步数", kind: "number", valueType: "integer", min: 0, max: 200, step: 1 },
        { inputName: "end_at_step", preferred: "end_at_step", label: "End Step", labelZh: "结束步数", kind: "number", valueType: "integer", min: 1, max: 10000, step: 1 },
        { inputName: "add_noise", preferred: "add_noise", label: "Add Noise", labelZh: "添加噪声", kind: "string", valueType: "string" },
        { inputName: "return_with_leftover_noise", preferred: "return_with_leftover_noise", label: "Return Leftover Noise", labelZh: "保留剩余噪声", kind: "string", valueType: "string" },
      ];

      for (const spec of specEntries) {
        const val = inputs[spec.inputName];
        if (val === undefined || Array.isArray(val)) continue;
        params.push({
          key: claimKey(spec.preferred, nodeId, spec.inputName),
          label: spec.label,
          labelZh: spec.labelZh,
          kind: spec.kind,
          valueType: spec.valueType,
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

    // 3. Latent resolution & batch size
    if (/Latent/i.test(classType) || (typeof inputs.width === "number" && typeof inputs.height === "number")) {
      for (const dim of [
        { name: "width", key: "width", label: "Width", labelZh: "宽度 (Width)", kind: "width" as const, min: 64, max: 4096, step: 8 },
        { name: "height", key: "height", label: "Height", labelZh: "高度 (Height)", kind: "height" as const, min: 64, max: 4096, step: 8 },
        { name: "batch_size", key: "batch_size", label: "Batch Size", labelZh: "生成批次 (Batch Size)", kind: "batch_size" as const, min: 1, max: 16, step: 1 },
        { name: "length", key: "frames", label: "Frames", labelZh: "视频帧数 (Length)", kind: "frames" as const, min: 1, max: 512, step: 1 },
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
      } else if (inName === "model_name" && /Upscale/i.test(classType)) {
        params.push({
          key: claimKey("upscale_model", nodeId, inName),
          label: "Upscale Model",
          labelZh: "超分放大模型",
          kind: "model",
          valueType: "string",
          nodeId,
          nodeType: classType,
          nodeTitle: title,
          inputName: inName,
          defaultValue: val,
          currentValue: val,
        });
      } else if (["clip_name", "clip_name1", "clip_name2", "clip_name3"].includes(inName)) {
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
      const actualInput =
        rule.inputName in inputs
          ? rule.inputName
          : Object.keys(inputs).find((k) => ["image", "video", "audio", "file"].includes(k)) ||
            rule.inputName;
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
    if (/SaveVideo|VHS_VideoCombine|SaveWEBM/i.test(classType)) {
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

  return { params, loadArea };
}

function resolveChoicesFromObjectInfoSpec(spec: unknown): string[] | undefined {
  if (!Array.isArray(spec) || spec.length === 0) return undefined;
  if (Array.isArray(spec[0])) {
    return spec[0].map((v) => String(v)).slice(0, 500);
  }
  const typeStr = String(spec[0] || "").toUpperCase();
  const opts = spec[1];
  if (typeStr === "COMBO" && opts && typeof opts === "object" && Array.isArray((opts as any).options)) {
    return (opts as any).options.map((v: unknown) => String(v)).slice(0, 500);
  }
  return undefined;
}

export function enrichWorkflowParamsLive(
  params: WorkflowParamSpec[],
  objectInfo?: Record<string, any>,
): WorkflowParamSpec[] {
  if (!objectInfo) return params;
  return params.map((param) => {
    const nodeDef = objectInfo[param.nodeType];
    const spec =
      nodeDef?.input?.required?.[param.inputName] ||
      nodeDef?.input?.optional?.[param.inputName];
    const choices = resolveChoicesFromObjectInfoSpec(spec);
    if (!choices || choices.length === 0) return param;
    return { ...param, choices };
  });
}

export function extractWorkflowTopology(apiPrompt: Record<string, any>) {
  return Object.entries(apiPrompt || {})
    .filter(([, n]) => n && typeof n === "object")
    .slice(0, 200)
    .map(([id, node]) => {
      const inputs: Record<string, unknown> = {};
      for (const [k, v] of Object.entries((node as any).inputs || {})) {
        if (Array.isArray(v) && v.length >= 2) {
          inputs[k] = { type: "link", fromNodeId: String(v[0]), fromSlot: Number(v[1] ?? 0) };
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

function resolveSeed(value: unknown): number | string {
  if (value === -1 || value === "-1" || value === "random") return generateRandomSeed();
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
): { prompt: Record<string, any>; resolvedParams: Record<string, unknown> } {
  const prompt = structuredClone(baseApiPrompt);
  const resolvedParams: Record<string, unknown> = {};
  const specByKey = new Map(paramSpecs.map((s) => [s.key, s]));

  // Preserve current param values first
  for (const spec of paramSpecs) {
    const val = spec.currentValue ?? spec.defaultValue;
    if (val !== undefined) {
      resolvedParams[spec.key] = val;
    }
  }

  for (const [rawKey, rawVal] of Object.entries(overrides)) {
    if (rawVal === undefined) continue;

    // 1. Direct "nodeId.inputName" override
    const dotMatch = /^([^.]+)\.(.+)$/.exec(rawKey);
    if (dotMatch && prompt[dotMatch[1]]?.inputs) {
      const [, nId, inName] = dotMatch;
      const value = isSeedInput(inName) ? resolveSeed(rawVal) : rawVal;
      prompt[nId].inputs[inName] = value;
      resolvedParams[rawKey] = value;
      continue;
    }

    // 2. Semantic / LoadArea slot match
    const spec =
      specByKey.get(rawKey) ||
      paramSpecs.find(
        (s) =>
          s.loadAreaSlot === rawKey ||
          s.inputName === rawKey ||
          (rawKey === "prompt" && s.kind === "positive_prompt"),
      );

    if (!spec || !prompt[spec.nodeId]?.inputs) {
      continue;
    }

    let nextVal: unknown = rawVal;
    if (spec.kind === "seed") {
      nextVal = resolveSeed(rawVal);
    } else if (spec.valueType === "integer") {
      const n = Number(rawVal);
      if (Number.isFinite(n)) nextVal = Math.round(n);
    } else if (spec.valueType === "number") {
      const n = Number(rawVal);
      if (Number.isFinite(n)) nextVal = n;
    } else if (spec.valueType === "boolean") {
      nextVal = Boolean(rawVal === true || rawVal === "true" || rawVal === 1);
    }

    prompt[spec.nodeId].inputs[spec.inputName] = nextVal;
    resolvedParams[spec.key] = nextVal;
  }

  return { prompt, resolvedParams };
}
