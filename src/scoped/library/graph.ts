import { primitiveTextNodes, promptRoles, textNodes } from "../../workflows/conditioning.js";
import { identifyWorkflowSource, isApiLink } from "../../workflows/graph.js";
import { DYNAMIC_COMBO_V3, dynamicComboChoiceSlots, dynamicComboOptions, selectedDynamicComboInputs } from "../../workflows/input-schema.js";
import { isSeedInput, isTextSamplingSeed, parseWorkflowJson, seedInteger, validateSeedForInputSpec } from "../../workflows/seed.js";
/** Plain JSON API prompts, never executable files or Comfy frontend widget guesses. */
export type Primitive = string | number | boolean;
export type WorkflowGraph = Record<string, {
    class_type: string;
    inputs: Record<string, unknown>;
    _meta?: {
        title: string;
    };
}>;
export type ObjectInfo = Record<string, unknown>;
export type ParamKind = 'positive' | 'negative' | 'prompt' | 'seed' | 'width' | 'height' | 'steps' | 'batch' | 'model' | 'image' | 'video' | 'audio' | 'option' | 'number';
export interface WorkflowParameter {
    key: string;
    nodeId: string;
    input: string;
    label: string;
    kind: ParamKind;
    type: 'string' | 'number' | 'boolean';
    value: Primitive;
    min?: number;
    max?: number;
    integer?: boolean;
    options?: string[];
}
export interface ValidationOptions {
    /** Internal: native API's verified local file or exact successful input upload. Never accept as an MCP argument. */
    deviceInputMedia?: readonly {relativePath:string; mime:string}[];
    trustedClasses?: readonly string[];
    /** Successful /upload/image receipts for this exact studio and endpoint, supplied by the runtime, never by MCP arguments. */
    uploadedMedia?: readonly {
        relativePath: string;
        mime: string;
    }[];
}
export interface ValidationResult {
    valid: boolean;
    errors: string[];
    warnings: string[];
    liveValidated: boolean;
}
export const MAX_GRAPH_BYTES = 1024 * 1024;
const danger = new Set(['prototype', '__proto__', 'constructor']);
const idRe = /^[a-zA-Z0-9_:-]{1,96}$/;
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
export const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
/** Standard reviewed local-generation classes. This is deliberately not "all installed nodes".
 * Third-party Python implementations with a matching class, and pickled model files, must
 * already be trusted by the owner of the running ComfyUI instance. */
export const LOCAL_NODE_CLASSES = new Set(`
CheckpointLoader CheckpointLoaderSimple unCLIPCheckpointLoader VAELoader UNETLoader CLIPLoader DualCLIPLoader TripleCLIPLoader QuadrupleCLIPLoader CLIPVisionLoader CLIPVisionEncode AudioEncoderLoader
LoraLoader LoraLoaderModelOnly UpscaleModelLoader LatentUpscaleModelLoader ImageUpscaleWithModel HypernetworkLoader PhotoMakerLoader CLIPSetLastLayer
PrimitiveInt PrimitiveFloat PrimitiveString PrimitiveStringMultiline PrimitiveBoolean
CLIPTextEncode CLIPTextEncodeSDXL CLIPTextEncodeSDXLRefiner CLIPTextEncodeFlux FluxGuidance
ConditioningCombine ConditioningConcat ConditioningAverage ConditioningZeroOut ConditioningSetArea ConditioningSetAreaPercentage ConditioningSetMask ConditioningSetTimestepRange ConditioningSetProperties InstructPixToPixConditioning SD_4XUpscale_Conditioning LTXVConditioning
KSampler KSamplerAdvanced EmptyLatentImage EmptySD3LatentImage EmptyFlux2LatentImage EmptyHunyuanLatentVideo EmptyHunyuanLatentVideo15 EmptyLTXVLatentVideo EmptyMochiLatentVideo EmptyWanLatentVideo
ModelSamplingDiscrete ModelSamplingSD3 ModelSamplingFlux ModelSamplingAuraFlow ModelSamplingContinuousEDM ModelSamplingContinuousV
VAEEncode VAEEncodeTiled VAEEncodeForInpaint VAEDecode VAEDecodeTiled InpaintModelConditioning
ImageScale ImageScaleBy ImageScaleToTotalPixels ImageCrop ImageBatch ImageFromBatch ImagePadForOutpaint ImageCompositeMasked ImageInvert ImageBlur ImageSharpen ImageQuantize EmptyImage GetImageSize
SolidMask FeatherMask InvertMask GrowMask CropMask ThresholdMask MaskComposite MaskToImage ImageToMask LatentCompositeMasked SetLatentNoiseMask
LatentUpscale LatentUpscaleBy LatentAdd LatentSubtract LatentMultiply LatentInterpolate LatentCut LatentBlend RepeatLatentBatch LatentFromBatch LatentComposite LatentCrop
LoadImage LoadImageMask PreviewImage SaveImage SaveAnimatedWEBP SaveAnimatedPNG ControlNetLoader DiffControlNetLoader ControlNetApply ControlNetApplyAdvanced
StyleModelLoader StyleModelApply GLIGENLoader GLIGENTextBoxApply DifferentialDiffusion PerturbedAttentionGuidance
RandomNoise DisableNoise KSamplerSelect BasicScheduler Flux2Scheduler LTXVScheduler BasicGuider CFGGuider DualCFGGuider PerpNegGuider SamplerCustom SamplerCustomAdvanced
SamplerDPMPP_2M_SDE SamplerDPMPP_SDE SamplerDPMPP_3M_SDE SamplerDPMAdaptative SamplerER_SDE SamplerEulerAncestral SamplerEulerAncestralCFGPP SamplerLCMUpscale SamplerLMS SamplerLCMS
SplitSigmas SplitSigmasDenoise SamplingPercentToSigma FlipSigmas KarrasScheduler ExponentialScheduler PolyexponentialScheduler VPScheduler LaplaceScheduler AlignYourStepsScheduler GITScheduler BetaSamplingScheduler SDTurboScheduler
WanImageToVideo WanFirstLastFrameToVideo WanVaceToVideo Wan22ImageToVideoLatent WanCameraImageToVideo WanPhantomSubjectToVideo
LoadVideo CreateVideo SaveVideo SaveWEBM GetVideoComponents LoadAudio PreviewAudio SaveAudio SaveAudioAdvanced SaveAudioMP3 SaveAudioOpus EmptyAudio
VAEDecodeAudio VAEEncodeAudio EmptyLatentAudio ConditioningStableAudioSeconds
`.trim().split(/\s+/));
const pathClasses: Record<string, Record<string, ParamKind>> = {
    CheckpointLoader: { ckpt_name: 'model' }, CheckpointLoaderSimple: { ckpt_name: 'model' }, unCLIPCheckpointLoader: { ckpt_name: 'model' },
    VAELoader: { vae_name: 'model' }, UNETLoader: { unet_name: 'model' }, CLIPLoader: { clip_name: 'model' },
    DualCLIPLoader: { clip_name1: 'model', clip_name2: 'model' }, TripleCLIPLoader: { clip_name1: 'model', clip_name2: 'model', clip_name3: 'model' },
    QuadrupleCLIPLoader: { clip_name1: 'model', clip_name2: 'model', clip_name3: 'model', clip_name4: 'model' },
    LoraLoader: { lora_name: 'model' }, LoraLoaderModelOnly: { lora_name: 'model' }, ControlNetLoader: { control_net_name: 'model' }, DiffControlNetLoader: { control_net_name: 'model' },
    StyleModelLoader: { style_model_name: 'model' }, GLIGENLoader: { gligen_name: 'model' }, HypernetworkLoader: { hypernetwork_name: 'model' }, PhotoMakerLoader: { photomaker_model_name: 'model' },
    AudioEncoderLoader: { audio_encoder_name: 'model' }, UpscaleModelLoader: { model_name: 'model' }, LatentUpscaleModelLoader: { model_name: 'model' }, CLIPVisionLoader: { clip_name: 'model' },
    LoadImage: { image: 'image' }, LoadImageMask: { image: 'image' }, LoadAudio: { audio: 'audio' }, LoadVideo: { file: 'video', video: 'video' }
};
const labels: Record<ParamKind, string> = { positive: '正向提示词', negative: '反向提示词', prompt: '提示词', seed: 'Seed', width: '宽度', height: '高度', steps: '采样步数', batch: '批量', model: '模型', image: '输入图片', video: '输入视频', audio: '输入音频', option: '选项', number: '数值' };
const specs = {
    seed: [0, Number.MAX_SAFE_INTEGER, 1], noise_seed: [0, Number.MAX_SAFE_INTEGER, 1], width: [1, 8192, 1], height: [1, 8192, 1],
    steps: [1, 1000, 1], batch_size: [1, 64, 1], cfg: [0, 1000, 0], denoise: [0, 1, 0], guidance: [0, 1000, 0], fps: [0.001, 240, 0], frame_rate: [0.001, 240, 0],
    length: [1, 4096, 1], start_at_step: [0, 10000, 1], end_at_step: [0, 10000, 1], strength_model: [-100, 100, 0], strength_clip: [-100, 100, 0],
    strength: [-100, 100, 0], max_shift: [0, 100, 0], base_shift: [0, 100, 0], shift: [0, 100, 0], scale_by: [0.01, 16, 0],
    tile_size: [64, 4096, 1], overlap: [0, 1024, 1], crf: [0, 63, 0], duration: [0.01, 600, 0], seconds: [0.01, 600, 0], sample_rate: [1000, 192000, 1], channels: [1, 2, 1]
} as const;
function guardJSON(x: unknown, depth = 0, count = { n: 0 }): void {
    if (++count.n > 50000 || depth > 40)
        throw Error('工作流层级或字段数超过限制。');
    if (x === null || typeof x === 'boolean')
        return;
    if (typeof x === 'number') {
        if (!Number.isFinite(x) || (Number.isInteger(x) && !Number.isSafeInteger(x)))
            throw Error('数字超出 JavaScript 可精确表示的范围；请调整 seed 等数值后重新导出。');
        return;
    }
    if (typeof x === 'string') {
        if (x.length > 65536 || x.includes('\0'))
            throw Error('字符串过长或含空字节。');
        return;
    }
    if (Array.isArray(x)) {
        if (x.length > 2048)
            throw Error('列表过长。');
        for (const y of x)
            guardJSON(y, depth + 1, count);
        return;
    }
    if (!record(x))
        throw Error('工作流只允许普通 JSON 数据。');
    for (const [k, v] of Object.entries(x)) {
        if (danger.has(k) || k.length > 160 || /[\x00-\x1f]/.test(k))
            throw Error('工作流含不安全的字段名。');
        guardJSON(v, depth + 1, count);
    }
}
function sourceValue(raw: unknown): unknown {
    if (typeof raw === 'string') {
        if (Buffer.byteLength(raw) > MAX_GRAPH_BYTES)
            throw Error('工作流 JSON 超过 1 MiB。');
        try {
            return parseWorkflowJson(raw);
        }
        catch {
            throw Error('不能读取工作流：JSON 格式无效。');
        }
    }
    return raw;
}
export function workflowFormat(raw: unknown): 'api' | 'ui' | 'unknown' {
    return identifySource(sourceValue(raw))?.format ?? 'unknown';
}
function identifySource(src: unknown) {
    if (!record(src)) return undefined;
    try { return identifyWorkflowSource(src); }
    catch { return undefined; }
}
export function normalizeWorkflow(raw: unknown): WorkflowGraph {
    const src = sourceValue(raw);
    guardJSON(src);
    if (Buffer.byteLength(JSON.stringify(src)) > MAX_GRAPH_BYTES)
        throw Error('工作流 JSON 超过 1 MiB。');
    const source = identifySource(src);
    if (source?.format === 'ui')
        throw Error('这是 ComfyUI 画布/UI 格式，不能直接运行。请在 ComfyUI 使用「Export (API) / Save (API Format)」后重新导入；如未显示该选项，请开启开发者模式。');
    if (!source)
        throw Error('期望 API 工作流 JSON：{ "节点 ID": { "class_type": "…", "inputs": {} } }。');
    const x = source.graph;
    if (Object.keys(x).length > 1024)
        throw Error('单工作流最多 1,024 个节点。');
    const out: WorkflowGraph = Object.create(null);
    for (const [id, val] of Object.entries(x)) {
        if (!idRe.test(id) || danger.has(id) || !record(val) || typeof val.class_type !== 'string' || !record(val.inputs))
            throw Error('无效节点 ID 或节点结构。');
        if (val.class_type.length > 160 || /[\x00-\x1f]/.test(val.class_type) || Object.keys(val.inputs).length > 256)
            throw Error('节点类型或输入数量无效。');
        const n: WorkflowGraph[string] = { class_type: val.class_type, inputs: structuredClone(val.inputs) };
        if (record(val._meta) && typeof val._meta.title === 'string')
            n._meta = { title: val._meta.title.slice(0, 160) };
        out[id] = n;
    }
    return out;
}
/** File references are names relative to Comfy's own declared input/model/output roots, not OS paths.
 * Check Windows paths on every OS. Never interpret [output]/[temp] suffixes on input media. */
export function safeComfyName(x: unknown): boolean {
    if (typeof x !== 'string' || x.length === 0 || x.length > 512 || /[\x00-\x1f\u007f:*?"<>|]/.test(x) || /^[/\\~]/.test(x) || /\[(?:input|output|temp)\]\s*$/i.test(x))
        return false;
    return x.split(/[\\/]/).every(part => !!part && part !== '.' && part !== '..' && !/[. ]$/.test(part) && !/^\s/.test(part) && !(/^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)));
}
/** Classify the same /object_info implementation metadata in native and scoped routes. */
export function nodeTrustMetadata(def: Record<string, unknown>) {
    const enabled = (value: unknown) => value === true || value === 1 ||
        (typeof value === 'string' && ['true', '1'].includes(value.trim().toLowerCase()));
    const pythonModule = typeof def.python_module === 'string' ? def.python_module : undefined;
    const modulePath = (pythonModule ?? '').trim().toLowerCase().replace(/[\\/]/g, '.');
    return {
        pythonModule,
        cloud: enabled(def.api_node) || enabled(def.is_api_node) || /(?:^|\.)comfy_api_nodes(?:\.|$)/.test(modulePath),
        custom: /(?:^|\.)custom_nodes(?:\.|$)/.test(modulePath),
    };
}
function nodeSchema(info: ObjectInfo | undefined, cls: string) { const x = info && own(info, cls) ? info[cls] : undefined; return record(x) ? x : undefined; }
/** The V3 API flattens the SELECTED dynamic combo branch into literal dotted input keys;
 * it does not send arbitrary nested JSON objects. Expand only server-advertised fields. */
function schemaInputs(def: Record<string, unknown> | undefined, inputs: Record<string, unknown>) {
    const fields: Record<string, unknown> = Object.create(null), required = new Set<string>(), selectors = new Set<string>();
    const unresolvedSelectors = new Set<string>();
    let count = 0;
    const walk = (i: unknown, prefix: string, depth: number) => {
        if (!record(i) || depth > 6 || count > 2048)
            return;
        for (const kind of ['optional', 'required']) {
            const section = i[kind];
            if (!record(section))
                continue;
            for (const [name, spec] of Object.entries(section)) {
                if (++count > 2048)
                    return;
                if (!name || danger.has(name) || name.length > 160)
                    continue;
                const k = prefix ? prefix + '.' + name : name;
                fields[k] = spec;
                if (kind === 'required')
                    required.add(k);
                if (!Array.isArray(spec) || spec[0] !== DYNAMIC_COMBO_V3)
                    continue;
                selectors.add(k);
                // The picker must not advertise a duplicate or malformed branch
                // that the same schema cannot resolve at submit time.
                const choices = (dynamicComboChoiceSlots(spec) ?? []).filter((key): key is string => key !== undefined);
                fields[k] = ['COMBO', { options: choices }];
                if (!own(inputs, k) || Array.isArray(inputs[k])) continue;
                const branch = selectedDynamicComboInputs(spec, inputs[k]);
                if (branch) walk(branch, k, depth + 1);
                else if (dynamicComboOptions(spec)?.some(option => record(option) && option.key === inputs[k]))
                    unresolvedSelectors.add(k);
            }
        }
    };
    walk(def?.input, '', 0);
    return { fields, required, selectors, unresolvedSelectors };
}
function getSpec(spec: unknown): {
    type: unknown;
    meta: Record<string, unknown>;
    options?: unknown[];
} {
    if (!Array.isArray(spec))
        return { type: undefined, meta: {} };
    const type = spec[0], meta = record(spec[1]) ? spec[1] : {};
    return { type, meta, options: Array.isArray(type) ? type : type === 'COMBO' && Array.isArray(meta.options) ? meta.options : undefined };
}
const numericNodeKeys: Readonly<Record<string, readonly string[]>> = {
    KSampler: ['seed', 'steps', 'cfg', 'denoise'], KSamplerAdvanced: ['noise_seed', 'steps', 'cfg', 'start_at_step', 'end_at_step'],
    RandomNoise: ['noise_seed'], BasicScheduler: ['steps', 'denoise'], SamplerCustom: ['noise_seed', 'cfg'], CFGGuider: ['cfg'], FluxGuidance: ['guidance'],
    Flux2Scheduler: ['steps', 'width', 'height'], LTXVScheduler: ['steps', 'max_shift', 'base_shift'],
    BetaSamplingScheduler: ['steps'], AlignYourStepsScheduler: ['steps'], GITScheduler: ['steps'], KarrasScheduler: ['steps'],
    ModelSamplingFlux: ['max_shift', 'base_shift', 'width', 'height'], ModelSamplingSD3: ['shift'], ModelSamplingAuraFlow: ['shift'],
    ControlNetApply: ['strength'], ControlNetApplyAdvanced: ['strength', 'start_percent', 'end_percent'], StyleModelApply: ['strength'],
    VAEDecodeTiled: ['tile_size', 'overlap', 'temporal_size', 'temporal_overlap'], VAEEncodeTiled: ['tile_size', 'overlap', 'temporal_size', 'temporal_overlap'],
    CLIPTextEncodeFlux: ['guidance'], CLIPTextEncodeSDXL: ['width', 'height'], LoraLoader: ['strength_model', 'strength_clip'], LoraLoaderModelOnly: ['strength_model'],
    ImageScale: ['width', 'height'], ImageScaleBy: ['scale_by'], LatentUpscale: ['width', 'height'], LatentUpscaleBy: ['scale_by'],
    EmptyImage: ['width', 'height', 'batch_size'], CreateVideo: ['fps'], LTXVConditioning: ['frame_rate'],
    SaveWEBM: ['fps', 'crf'], SaveAnimatedWEBP: ['fps'], SaveAnimatedPNG: ['fps'],
    EmptyAudio: ['duration', 'sample_rate', 'channels'], EmptyLatentAudio: ['seconds', 'batch_size'],
    ConditioningStableAudioSeconds: ['seconds_start', 'seconds_total'], PrimitiveInt: ['value'], PrimitiveFloat: ['value']
};
function classify(cls: string, k: string, val: Primitive, role: Set<string> | undefined): ParamKind | undefined {
    if (typeof val === 'string' && (textNodes.has(cls) && ['text', 'text_l', 'text_g', 'clip_l', 't5xxl'].includes(k) ||
        primitiveTextNodes.has(cls) && k === 'value'))
        return role?.size === 1 && role.has('positive') ? 'positive' : role?.size === 1 && role.has('negative') ? 'negative' : 'prompt';
    const pc = own(pathClasses, cls) ? pathClasses[cls] : undefined;
    if (pc && own(pc, k) && typeof val === 'string')
        return pc[k];
    if (isSeedInput(k) && (typeof val === 'number' || typeof val === 'string') &&
        (own(numericNodeKeys, cls) ? numericNodeKeys[cls]!.includes(k) : false)) return 'seed';
    if (typeof val === 'number' && ((own(numericNodeKeys, cls) ? numericNodeKeys[cls]! : []).includes(k) || ((cls.startsWith('Empty') || cls.startsWith('Wan')) && ['width', 'height', 'length', 'batch_size'].includes(k)))) {
        if (k === 'seed' || k === 'noise_seed')
            return 'seed';
        if (k === 'width' || k === 'height' || k === 'steps')
            return k;
        if (k === 'batch_size')
            return 'batch';
        return 'number';
    }
    if (typeof val === 'string' && LOCAL_NODE_CLASSES.has(cls) && ['sampler_name', 'scheduler', 'weight_dtype', 'type', 'device', 'upscale_method', 'crop', 'format', 'codec', 'add_noise', 'return_with_leftover_noise', 'sampling', 'strength_type'].includes(k))
        return 'option';
    if (cls === 'SamplerCustom' && k === 'add_noise' && typeof val === 'boolean')
        return 'option';
    if ((cls === 'SaveVideo' || cls === 'SaveAudioAdvanced') && typeof val === 'string' && /^(?:format\.)?(?:codec(?:\.encoding)?|quality)$/.test(k))
        return 'option';
    if (cls === 'SaveVideo' && typeof val === 'number' && /^(?:format\.)?codec\.encoding\.crf$/.test(k))
        return 'number';
    return undefined;
}
/** Internal inspection of a graph already passed through normalizeWorkflow. */
export function normalizedParameters(g: WorkflowGraph, info?: ObjectInfo): WorkflowParameter[] {
    const roles = promptRoles(g, info), res: WorkflowParameter[] = [];
    for (const [id, n] of Object.entries(g)) {
        const { fields } = schemaInputs(nodeSchema(info, n.class_type), n.inputs);
        for (const [k, v] of Object.entries(n.inputs)) {
            if (typeof v !== 'number' && typeof v !== 'string' && typeof v !== 'boolean')
                continue;
            const kind = isTextSamplingSeed(n.class_type, k, n.inputs) && (typeof v === 'string' || typeof v === 'number')
                ? 'seed' : classify(n.class_type, k, v, roles.get(id));
            if (!kind)
                continue;
            const sp = getSpec(fields[k]);
            const p: WorkflowParameter = { key: id + '.' + k, nodeId: id, input: k, label: labels[kind] + ' · ' + (n._meta?.title || n.class_type) + ' #' + id + ' / ' + k, kind, type: typeof v as WorkflowParameter['type'], value: v };
            const bound = k.split('.').at(-1)!;
            if (kind !== 'seed' && typeof v === 'number' && own(specs, bound)) {
                const [min, max, int] = specs[bound as keyof typeof specs];
                p.min = Math.max(min, typeof sp.meta.min === 'number' ? sp.meta.min : min);
                p.max = Math.min(max, typeof sp.meta.max === 'number' ? sp.meta.max : max);
                p.integer = !!int || sp.type === 'INT';
            }
            if (sp.options?.every((s: unknown) => typeof s === 'string'))
                p.options = (sp.options as string[]).slice(0, 512);
            res.push(p);
        }
    }
    return res;
}
export function inspectWorkflow(raw: unknown, info?: ObjectInfo): {
    format: 'api' | 'ui' | 'unknown';
    parameters: WorkflowParameter[];
} {
    const format = workflowFormat(raw);
    return { format, parameters: format === 'api' ? normalizedParameters(normalizeWorkflow(raw), info) : [] };
}
function compatible(output: unknown, input: unknown): boolean {
    // The object_info wire format may expose a legacy choice list instead of "COMBO".
    // An arbitrary IMAGE/MODEL socket is never a valid choice-list or COMBO socket.
    if (Array.isArray(output) || Array.isArray(input)) {
        if (Array.isArray(output) && Array.isArray(input))
            return output.length === input.length && output.every((v, i) => v === input[i]);
        const other = Array.isArray(output) ? input : output;
        return other === 'COMBO' || other === '*' || other === 'COMFY_MATCHTYPE_V3';
    }
    if (typeof output !== 'string' || typeof input !== 'string')
        return false;
    const out = output.split(',').map(s => s.trim()), inn = new Set(input.split(',').map(s => s.trim()));
    return out.some(s => s === '*' || s === 'COMFY_MATCHTYPE_V3' || inn.has(s)) || inn.has('*') || inn.has('COMFY_MATCHTYPE_V3');
}
function checkParam(p: WorkflowParameter, v: unknown): string | undefined {
    if (p.kind === 'seed') return seedInteger(v) === undefined ? 'Seed 须为精确的无符号 64 位整数。' : undefined;
    if (typeof v !== p.type)
        return '类型必须为 ' + p.type + '（不自动转换）。';
    if (typeof v === 'number' && (!Number.isFinite(v) || (p.integer && !Number.isSafeInteger(v)) || (p.min !== undefined && v < p.min) || (p.max !== undefined && v > p.max)))
        return '数值越界或精度不正确。';
    if (typeof v === 'string') {
        if (v.length > 65536 || v.includes('\0'))
            return '文本过长或含空字节。';
        if (['model', 'image', 'video', 'audio'].includes(p.kind) && !safeComfyName(v))
            return '只能引用 ComfyUI 内的相对名称，禁止 URL、绝对路径和跨目录引用。';
    }
    return undefined;
}
/** Comfy's LoadImage, LoadAudio and LoadVideo often advertise only immediate children of
 * input/, yet accept names below it via their own file validators. Trust exactly our
 * successful server receipt, not guessed relative paths or another studio's receipt. */
function managedMedia(cls: string, field: string, value: unknown, options: ValidationOptions): boolean | undefined {
    const kind = own(pathClasses, cls) && own(pathClasses[cls]!, field) ? pathClasses[cls]![field] : undefined;
    if (!kind || !['image', 'video', 'audio'].includes(kind) || typeof value !== 'string') return undefined;
    const managed=/^agy-comfyui[/\\]/i.test(value);
    // Already verified local selection (preflight only) or a server-confirmed input (submit).
    // Never let the native receipt namespace borrow another legacy studio's managed upload.
    if (!managed) return options.deviceInputMedia?.some(r => safeComfyName(value) && r.relativePath===value &&
        (r.mime.startsWith(kind+'/') || (kind==='audio' && r.mime.startsWith('video/')))) ? true : undefined;
    if (!safeComfyName(value) || value.includes('\\'))
        return false;
    return !!options.uploadedMedia?.some(r => r?.relativePath === value && typeof r.mime === 'string' && (r.mime.startsWith(kind + '/') || (kind === 'audio' && r.mime.startsWith('video/'))));
}
/** folder_paths.get_filename_list uses the host OS's os.path.relpath separator. Use only an
 * exact installed model option, never case-fold, pick by basename, or guess a folder. */
export function resolveInstalledModelName(value: string, choices: readonly unknown[]):
    { state: 'exact' | 'separator_alias'; name: string } | { state: 'unsafe' | 'ambiguous' | 'unavailable' } {
    if (!safeComfyName(value))
        return { state: 'unsafe' };
    if (choices.includes(value))
        return { state: 'exact', name: value };
    const key = value.replaceAll('\\', '/');
    let result: string | undefined;
    for (const c of choices) {
        if (typeof c !== 'string' || c.replaceAll('\\', '/') !== key || !safeComfyName(c))
            continue;
        if (result !== undefined && c !== result)
            return { state: 'ambiguous' };
        result = c;
    }
    return result === undefined ? { state: 'unavailable' } : { state: 'separator_alias', name: result };
}
/** Use the exact advertised spelling for a known model input without changing
 * the stored graph, and never choose if more than one installed option matches. */
export function alignInstalledModelOptions<T extends Record<string, { class_type: string; inputs: Record<string, any> }>>(graph: T, info?: ObjectInfo): T {
    if (!info) return graph;
    let result: T | undefined;
    for (const [id, n] of Object.entries(graph)) {
        const known = own(pathClasses, n.class_type) ? pathClasses[n.class_type] : undefined;
        if (!known) continue;
        const { fields } = schemaInputs(nodeSchema(info, n.class_type), n.inputs);
        let inputs: Record<string, any> | undefined;
        for (const [k, kind] of Object.entries(known)) {
            const v = n.inputs[k], choices = getSpec(fields[k]).options;
            if (kind !== 'model' || typeof v !== 'string' || !choices) continue;
            const picked = resolveInstalledModelName(v, choices);
            if (picked.state === 'separator_alias') {
                inputs ??= { ...n.inputs };
                inputs[k] = picked.name;
            }
        }
        if (inputs) {
            result ??= { ...graph };
            (result as typeof graph)[id as keyof T] = { ...n, inputs } as T[keyof T];
        }
    }
    return result ?? graph;
}
export function applyOverrides(raw: unknown, overrides: unknown = {}, info?: ObjectInfo, options: ValidationOptions = {}): WorkflowGraph {
    let g = normalizeWorkflow(raw);
    if (!record(overrides) || Object.keys(overrides).length > 256)
        throw Error('参数覆盖必须是最多 256 项的对象。');
    // First check inherent local limits, then live limits after every selector is applied.
    const byKey = new Map(normalizedParameters(g).map(p => [p.key, p]));
    const previous = new Map<string, {inputs: Record<string, unknown>;schema: ReturnType<typeof schemaInputs>}>();
    for (const [k, v] of Object.entries(overrides)) {
        const p = byKey.get(k);
        if (!p)
            throw Error('不允许覆盖未公开或已连线的输入：' + k.slice(0, 96));
        const err = checkParam(p, v);
        if (err)
            throw Error(p.key + '：' + err);
        const n = g[p.nodeId]!;
        if (!previous.has(p.nodeId) && info)
            previous.set(p.nodeId, {inputs: {...n.inputs}, schema: schemaInputs(nodeSchema(info,n.class_type), n.inputs)});
        n.inputs[p.input] = v;
    }
    // Only when a real selector changed may obsolete fields from its formerly declared
    // branch disappear. Explicit inactive overrides and fields never advertised remain errors.
    for (const [id, before] of previous) {
        const n = g[id]!, next = schemaInputs(nodeSchema(info,n.class_type), n.inputs);
        const changed = [...before.schema.selectors].filter(k => before.inputs[k] !== n.inputs[k]);
        for (const k of Object.keys(before.inputs)) {
            if (!own(overrides, id + '.' + k) && own(before.schema.fields, k) && !own(next.fields, k) && changed.some(sel => k.startsWith(sel + '.')))
                delete n.inputs[k];
        }
    }
    g = alignInstalledModelOptions(g, info);
    const finalByKey = new Map(normalizedParameters(g, info).map(p => [p.key, p]));
    for (const k of Object.keys(overrides)) {
        const p = finalByKey.get(k) ?? byKey.get(k)!, n = g[p.nodeId]!, v=n.inputs[p.input], def = nodeSchema(info, n.class_type), { fields, unresolvedSelectors } = schemaInputs(def, n.inputs), receipt = managedMedia(n.class_type, p.input, v, options);
        const err = checkParam(p, v);
        if (err)
            throw Error(p.key + '：' + err);
        if (receipt === false)
            throw Error(p.key + '：当前工作室没有该媒体的有效上传回执。');
        if (def && !own(fields, p.input))
            throw Error(p.key + '：当前本机节点或所选分支未声明此输入。');
        const choices = getSpec(fields[p.input]).options;
        if (unresolvedSelectors.has(p.input))
            throw Error(p.key + '：当前本机未唯一声明所选的动态分支。');
        if (!receipt && choices && !choices.includes(v))
            throw Error(p.key + '：当前 ComfyUI 没有该选项或模型。');
    }
    return g;
}
export function validateWorkflow(raw: unknown, info?: ObjectInfo, options: ValidationOptions = {}): ValidationResult {
    const errors: string[] = [], warnings: string[] = [], add = (s: string) => { if (errors.length < 40)
        errors.push(s); };
    let g: WorkflowGraph;
    try {
        g = normalizeWorkflow(raw);
    }
    catch (e) {
        return { valid: false, errors: [String(e instanceof Error ? e.message : e)], warnings, liveValidated: false };
    }
    const liveValidated = record(info) && Object.keys(info).length > 0;
    if (info !== undefined && !liveValidated)
        add('当前 ComfyUI 的 /object_info 没有返回所用节点，不能标记为已验证。');
    if (!liveValidated)
        warnings.push('未核对运行中 ComfyUI 的 /object_info；此结果仅为静态检查。');
    const extra = new Set(options.trustedClasses ?? []);
    const hasEdges = new Map<string, string[]>();
    let outputSeen = false, outputMeta = false;
    for (const [id, n] of Object.entries(g)) {
        const cls = n.class_type, prefix = '#' + id + ' (' + cls + ')';
        if (!LOCAL_NODE_CLASSES.has(cls) && !extra.has(cls))
            add(prefix + '：不在已审核的本地节点列表。请在自己的 ComfyUI 导出使用受支持节点的 API 图，不会自动安装、授权或下载。');
        else if (extra.has(cls) && !LOCAL_NODE_CLASSES.has(cls) && warnings.length < 16)
            warnings.push(prefix + '：按本机用户明确指定的自定义类放行，插件不能验证其 Python 行为。');
        const def = nodeSchema(info, cls);
        if (liveValidated && !def)
            add(prefix + '：当前 ComfyUI 缺少此节点。');
        if (def && (!record(def.input) || !Array.isArray(def.output)))
            add(prefix + '：当前节点声明不完整，请刷新 /object_info。');
        if (def) {
            const { cloud, custom } = nodeTrustMetadata(def);
            if (cloud)
                add(prefix + '：云端/API 节点不可用于本地工作流。');
            if (custom && !extra.has(cls))
                add(prefix + '：本机声明该实现来自自定义扩展；即使同名，也不按内置节点信任。');
        }
        if (def && typeof def.output_node === 'boolean') {
            outputMeta = true;
            if (def.output_node)
                outputSeen = true;
        }
        const { fields, required, selectors, unresolvedSelectors } = schemaInputs(def, n.inputs);
        const i = def?.input;
        for (const k of required)
            if (!own(n.inputs, k))
                add(prefix + ' 缺少必填 ' + k + '。');
        const edges: string[] = [];
        hasEdges.set(id, edges);
        for (const [k, v] of Object.entries(n.inputs)) {
            const loc = prefix + '.' + k;
            const { type, options: choice, meta } = getSpec(fields[k]);
            if (unresolvedSelectors.has(k)) {
                add(loc + '：当前本机未唯一声明所选的动态分支。');
                continue;
            }
            if (def && !own(fields, k) && record(i))
                add(loc + '：当前本机节点未声明此输入。');
            else if (def && typeof type !== 'string' && !Array.isArray(type))
                add(loc + '：当前本机没有可识别的输入类型声明。');
            const fileSlot = (own(pathClasses, cls) && own(pathClasses[cls]!, k)) || k === 'filename_prefix';
            if (Array.isArray(v)) {
                if (selectors.has(k)) {
                    add(loc + '：动态分支选择只能为固定值。');
                    continue;
                }
                if (fileSlot) {
                    add(loc + '：模型、媒体和输出前缀只接受已验证的静态相对名称，不接受动态路径连线。');
                    continue;
                }
                if (!isApiLink(v) || !own(g, v[0])) {
                    add(loc + '：连线的源节点或槽位格式无效。');
                    continue;
                }
                edges.push(v[0]);
                const parent = g[v[0]]!, outputs = nodeSchema(info, parent.class_type)?.output;
                if (Array.isArray(outputs)) {
                    if (v[1] >= outputs.length)
                        add(loc + '：源节点输出槽位不存在。');
                    else if (!compatible(outputs[v[1]], type))
                        add(loc + '：连线类型与当前节点不匹配。');
                }
                continue;
            }
            if (fileSlot && !safeComfyName(v)) {
                add(loc + '：文件必须为授权 ComfyUI 目录内的相对名称。');
                continue;
            }
            if (v === null || typeof v === 'object') {
                add(loc + '：此版本不执行对象、包装列表或 null 常量；请使用基础输入。');
                continue;
            }
            if (type === 'INT' && (isSeedInput(k) ? !validateSeedForInputSpec(v, fields[k]) : !Number.isSafeInteger(v)))
                add(loc + '：需要精确且符合节点范围的整数。');
            if (type === 'FLOAT' && (typeof v !== 'number' || !Number.isFinite(v)))
                add(loc + '：需要有限数字。');
            if (type === 'STRING' && typeof v !== 'string')
                add(loc + '：需要字符串。');
            if (type === 'BOOLEAN' && typeof v !== 'boolean')
                add(loc + '：需要布尔值。');
            if (typeof type === 'string' && type.includes(',')) {
                const union = type.split(',').map(t => t.trim());
                const primitiveOK = union.some(t => t === '*' || t === 'ANY' || (t === 'STRING' && typeof v === 'string') ||
                    (t === 'BOOLEAN' && typeof v === 'boolean') || (t === 'INT' && Number.isSafeInteger(v)) ||
                    (t === 'FLOAT' && typeof v === 'number' && Number.isFinite(v)));
                if (!primitiveOK)
                    add(loc + '：常量与本机声明的联合输入类型不匹配；复杂对象须使用节点连线。');
            } else if (typeof type === 'string' && !['INT', 'FLOAT', 'STRING', 'BOOLEAN', 'COMBO', '*', 'ANY'].includes(type))
                add(loc + '：' + type + ' 输入需要节点连线。');
            const receipt = managedMedia(cls, k, v, options);
            if (receipt === false)
                add(loc + '：当前工作室没有该媒体的有效上传回执。');
            else if (liveValidated && fileSlot && k !== 'filename_prefix' && !receipt && !choice)
                add(loc + '：本机未提供模型或输入媒体清单，无法验证此文件。请选择可枚举模型或使用当前工作室的媒体上传回执。');
            else if (!receipt && type === 'COMBO' && !choice)
                add(loc + '：缺少本机下拉选项，不能核对此固定值。');
            else if (!receipt && choice && !choice.includes(v))
                add(loc + (fileSlot ? '：当前实例未列出此模型/媒体；请从已安装清单中选择。' : '：不在本机节点的可选值中。'));
            if (typeof v === 'number' && ((typeof meta.min === 'number' && v < meta.min) || (typeof meta.max === 'number' && v > meta.max)))
                add(loc + '：数值超出本机节点范围。');
        }
    }
    if (liveValidated && outputMeta && !outputSeen)
        add('没有 ComfyUI 声明的输出节点。');
    for (const p of normalizedParameters(g, info)) {
        const err = checkParam(p, p.value);
        if (err)
            add(p.key + '：' + err);
    }
    const visited = new Set<string>(), active = new Set<string>();
    function dfs(id: string): boolean { if (active.has(id))
        return false; if (visited.has(id))
        return true; active.add(id); for (const src of hasEdges.get(id) ?? [])
        if (!dfs(src))
            return false; active.delete(id); visited.add(id); return true; }
    for (const id of Object.keys(g))
        if (!dfs(id)) {
            add('工作流含循环引用。');
            break;
        }
    return { valid: errors.length === 0, errors, warnings, liveValidated };
}
