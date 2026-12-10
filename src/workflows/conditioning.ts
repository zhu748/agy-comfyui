import { isApiLink } from "./graph.js";

type WorkflowInputs = Record<string, { class_type: string; inputs: Record<string, unknown> }>;
type PromptRole = "positive" | "negative";

// Indexed by actual output slot. These transforms preserve the input text;
// qualifying inputs by slot prevents even a crossed pair from looking like a
// second independent prompt consumer. Names follow the ComfyUI node contracts.
const conditioningRoutes = new Map<string, readonly (readonly string[])[]>([
    ['ConditioningCombine', [['conditioning_1', 'conditioning_2']]],
    ['ConditioningConcat', [['conditioning_to', 'conditioning_from']]],
    ['ConditioningAverage', [['conditioning_to', 'conditioning_from']]],
    ...['ConditioningMultiply', 'ConditioningSetArea', 'ConditioningSetAreaPercentage', 'ConditioningSetAreaStrength',
        'ConditioningSetMask', 'ConditioningSetTimestepRange', 'FluxGuidance', 'ControlNetApply', 'StyleModelApply',
        'ReferenceLatent'].map(name => [name, [['conditioning']]] as const),
    ['ConditioningSetProperties', [['cond_NEW']]],
    ['ConditioningSetPropertiesAndCombine', [['cond', 'cond_NEW']]],
    ['ConditioningSetDefaultCombine', [['cond', 'cond_DEFAULT']]],
    ['PairConditioningSetProperties', [['positive_NEW'], ['negative_NEW']]],
    ['PairConditioningSetPropertiesAndCombine', [['positive', 'positive_NEW'], ['negative', 'negative_NEW']]],
    ['PairConditioningCombine', [['positive_A', 'positive_B'], ['negative_A', 'negative_B']]],
    ['PairConditioningSetDefaultCombine', [['positive', 'positive_DEFAULT'], ['negative', 'negative_DEFAULT']]],
    ...['ControlNetApplyAdvanced', 'InpaintModelConditioning', 'InstructPixToPixConditioning', 'SD_4XUpscale_Conditioning',
        'LTXVConditioning', 'WanImageToVideo', 'WanFirstLastFrameToVideo', 'WanVaceToVideo', 'WanCameraImageToVideo',
        'ConditioningStableAudio', 'ConditioningStableAudioSeconds'].map(name => [name, [['positive'], ['negative']]] as const),
    ['WanPhantomSubjectToVideo', [['positive'], ['negative'], ['negative']]],
]);
export const textNodes = new Set(['CLIPTextEncode', 'CLIPTextEncodeSDXL', 'CLIPTextEncodeSDXLRefiner', 'CLIPTextEncodeFlux']);
export const primitiveTextNodes = new Set(['PrimitiveString', 'PrimitiveStringMultiline']);

export function conditioningTextFields(classType: string): readonly string[] {
    if (classType === 'CLIPTextEncodeFlux') return ['clip_l', 't5xxl'];
    if (classType === 'CLIPTextEncodeSDXL') return ['text_g', 'text_l'];
    return ['text'];
}
/** Trace text that actually contributes to each conditioning role; a zeroed branch
 * deliberately stops the trace because changes to its upstream text have no effect. */
export function promptRoles(g: WorkflowInputs): Map<string, Set<PromptRole>> {
    const found = new Map<string, Set<PromptRole>>(), used = new Set<string>();
    const stack: Array<[
        string,
        number,
        PromptRole
    ]> = [];
    for (const n of Object.values(g))
        for (const k of ['positive', 'negative'] as const) {
            const v = n?.inputs?.[k];
            if (isApiLink(v) && !conditioningRoutes.has(n.class_type))
                stack.push([v[0], v[1], k]);
        }
    for (const n of Object.values(g)) {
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
            for (const field of conditioningRoutes.get(n.class_type)?.[slot] ?? []) {
                const link = n.inputs[field];
                if (isApiLink(link)) stack.push([link[0], link[1], role]);
            }
        }
    }
    return found;
}
