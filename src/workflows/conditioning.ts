import { isApiLink } from "./graph.js";
import { isKnownCoreOutput } from "./outputs.js";

type WorkflowInputs = Record<string, { class_type: string; inputs: Record<string, unknown> }>;
type PromptRole = "positive" | "negative";

// Indexed by actual output slot. These transforms preserve the input text;
// qualifying inputs by slot prevents even a crossed pair from looking like a
// second independent prompt consumer. Names follow the ComfyUI node contracts.
const ZERO_CONDITIONING = 'ConditioningZeroOut';
const conditioningRoutes = new Map<string, readonly (readonly string[])[]>([
    [ZERO_CONDITIONING, [['conditioning']]],
    ['ConditioningCombine', [['conditioning_1', 'conditioning_2']]],
    ['ConditioningConcat', [['conditioning_to', 'conditioning_from']]],
    ['ConditioningAverage', [['conditioning_to', 'conditioning_from']]],
    ...['ConditioningMultiply', 'ConditioningSetArea', 'ConditioningSetAreaPercentage', 'ConditioningSetAreaStrength',
        'ConditioningSetMask', 'ConditioningSetTimestepRange', 'FluxGuidance', 'ControlNetApply', 'StyleModelApply',
        'ReferenceLatent', 'FluxKontextMultiReferenceLatentMethod', 'ConditioningSetAreaPercentageVideo', 'FluxDisableGuidance'].map(name => [name, [['conditioning']]] as const),
    ['ConditioningSetProperties', [['cond_NEW']]],
    ['ConditioningSetPropertiesAndCombine', [['cond', 'cond_NEW']]],
    ['ConditioningSetDefaultCombine', [['cond', 'cond_DEFAULT']]],
    ['PairConditioningSetProperties', [['positive_NEW'], ['negative_NEW']]],
    ['PairConditioningSetPropertiesAndCombine', [['positive', 'positive_NEW'], ['negative', 'negative_NEW']]],
    ['PairConditioningCombine', [['positive_A', 'positive_B'], ['negative_A', 'negative_B']]],
    ['PairConditioningSetDefaultCombine', [['positive', 'positive_DEFAULT'], ['negative', 'negative_DEFAULT']]],
    // The negative output of ReferenceMultiLatent falls back to positive when its optional input is absent.
    ['ReferenceMultiLatent', [['positive'], ['negative']]],
    ...['ControlNetApplyAdvanced', 'ControlNetApplySD3', 'InpaintModelConditioning', 'InstructPixToPixConditioning', 'SD_4XUpscale_Conditioning',
        'LTXVConditioning', 'LTXVAddGuide', 'LTXVAddLatentGuide', 'LTXVCropGuides', 'WanImageToVideo', 'WanFirstLastFrameToVideo', 'WanVaceToVideo', 'WanCameraImageToVideo',
        'ConditioningStableAudio', 'ConditioningStableAudioSeconds',
        'ControlNetInpaintingAliMamaApply', 'LTXVImgToVideo', 'WanFunControlToVideo', 'Wan22FunControlToVideo',
        'WanFunInpaintToVideo', 'Kandinsky5ImageToVideo'].map(name => [name, [['positive'], ['negative']]] as const),
    // The first output is the patched MODEL. It does not carry either prompt.
    ['LTXVReferenceAudio', [[], ['positive'], ['negative']]],
    ['WanPhantomSubjectToVideo', [['positive'], ['negative'], ['negative']]],
]);
// Exact stock contracts only. Each of these encoders returns its prompt
// conditioning at slot 0. Keep multi-encoder sockets distinct: an alias for
// one text encoder must not rewrite its siblings or guess from widget titles.
const textFieldsByNode: ReadonlyMap<string, readonly string[]> = new Map([
    ['CLIPTextEncode', ['text']],
    ['CLIPTextEncodeSDXL', ['text_g', 'text_l']],
    ['CLIPTextEncodeSDXLRefiner', ['text']],
    ['CLIPTextEncodeFlux', ['clip_l', 't5xxl']],
    ['CLIPTextEncodeSD3', ['clip_l', 'clip_g', 't5xxl']],
    ['CLIPTextEncodeHiDream', ['clip_l', 'clip_g', 't5xxl', 'llama']],
    ['CLIPTextEncodeHunyuanDiT', ['bert', 'mt5xl']],
    ['CLIPTextEncodeKandinsky5', ['clip_l', 'qwen25_7b']],
    ['CLIPTextEncodeLumina2', ['user_prompt']],
    ['CLIPTextEncodePixArtAlpha', ['text']],
]);
export const textNodes = new Set(textFieldsByNode.keys());
export const conditioningPromptInputNames = [...new Set([...textFieldsByNode.values()].flat())];
export const primitiveTextNodes = new Set(['PrimitiveString', 'PrimitiveStringMultiline']);

export function conditioningTextFields(classType: string): readonly string[] {
    return textFieldsByNode.get(classType) ?? ['text'];
}
// ComfyUI executes from output nodes, not every sampler included in an export.
// Known core inputs suffice for offline imports; an explicit live flag wins.
const coreNonOutput = new Set([...textNodes, ...primitiveTextNodes, ...conditioningRoutes.keys(),
    'KSampler', 'KSamplerAdvanced', 'SamplerCustom', 'SamplerCustomAdvanced',
    'BasicGuider', 'CFGGuider', 'DualCFGGuider', 'PerpNegGuider', 'VAEDecode', 'VAEDecodeTiled']);
function outputAncestors(g: WorkflowInputs, info?: Record<string, unknown>): Set<string> | undefined {
    const pending: string[] = [], unknown: string[] = [];
    for (const [id,node] of Object.entries(g)) {
        const cls = node?.class_type;
        if (!cls) continue;
        const def = info && Object.hasOwn(info, cls) ? info[cls] : undefined;
        const output = def && typeof def === 'object' && Object.hasOwn(def, 'output_node')
            ? (def as {output_node?: unknown}).output_node : undefined;
        if (output === true || (output !== false && isKnownCoreOutput(cls))) pending.push(id);
        else if (output !== false && !coreNonOutput.has(cls)) unknown.push(id);
    }
    // With no known output preserve snippet behavior. A partial catalog cannot
    // disprove a custom output, so retain dependencies of unclassified nodes.
    if (!pending.length) return undefined;
    const live = new Set<string>();
    for (const id of unknown) pending.push(id);
    while (pending.length) {
        const id = pending.pop()!;
        if (live.has(id) || !Object.hasOwn(g, id)) continue;
        live.add(id);
        for (const value of Object.values(g[id]?.inputs ?? {}))
            if (isApiLink(value)) pending.push(value[0]);
    }
    return live;
}
/** Trace text that contributes to each conditioning role. Recognize upstream
 * text on a zeroed path separately so it cannot be promoted by title fallback. */
export function promptRoleEvidence(g: WorkflowInputs, info?: Record<string, unknown>) {
    const reachable = outputAncestors(g, info);
    const consumers = Object.entries(g).flatMap(([id, n]) => !reachable || reachable.has(id) ? [n] : []);
    const found = new Map<string, Set<PromptRole>>(), used = new Set<string>(), suppressed = new Set<string>();
    const stack: Array<[
        string,
        number,
        PromptRole | 'zeroed'
    ]> = [];
    for (const n of consumers)
        for (const k of ['positive', 'negative'] as const) {
            const v = n?.inputs?.[k];
            if (isApiLink(v) && !conditioningRoutes.has(n.class_type))
                stack.push([v[0], v[1], k]);
        }
    for (const n of consumers) {
        const positives = n?.class_type === 'BasicGuider' ? ['conditioning'] :
            n?.class_type === 'DualCFGGuider' ? ['cond1', 'cond2'] : [];
        for (const key of positives) {
            const v = n.inputs?.[key];
            if (isApiLink(v)) stack.push([v[0], v[1], 'positive']);
        }
    }
    while (stack.length) {
        const [id, slot, role] = stack.pop()!;
        const key = id + '/' + slot + '/' + role;
        if (used.has(key))
            continue;
        used.add(key);
        const n = Object.hasOwn(g, id) ? g[id] : undefined;
        if (!n?.inputs)
            continue;
        const addRole = (nodeId: string) => {
            if (role === 'zeroed') {
                suppressed.add(nodeId);
                return;
            }
            const roles = found.get(nodeId) ?? new Set<PromptRole>();
            roles.add(role);
            found.set(nodeId, roles);
        };
        if (textNodes.has(n.class_type) && slot === 0) {
            addRole(id);
            // Modern API exports preserve executable primitive nodes. Their
            // fixed value, not the encoder's linked socket, is what can be edited.
            for (const field of conditioningTextFields(n.class_type)) {
                const link = n.inputs[field];
                if (!isApiLink(link) || link[1] !== 0 || !Object.hasOwn(g, link[0])) continue;
                const source = g[link[0]];
                if (primitiveTextNodes.has(source.class_type) && typeof source.inputs?.value === 'string')
                    addRole(link[0]);
            }
        } else {
            const fields = n.class_type === 'ReferenceMultiLatent' && slot === 1 && !Object.hasOwn(n.inputs, 'negative')
                ? ['positive'] : conditioningRoutes.get(n.class_type)?.[slot] ?? [];
            for (const field of fields) {
                const link = n.inputs[field];
                if (isApiLink(link)) stack.push([link[0], link[1], n.class_type === ZERO_CONDITIONING ? 'zeroed' : role]);
            }
        }
    }
    return { roles: found, outputReachable: reachable, suppressed };
}

export function promptRoles(g: WorkflowInputs, info?: Record<string, unknown>): Map<string, Set<PromptRole>> {
    return promptRoleEvidence(g, info).roles;
}
