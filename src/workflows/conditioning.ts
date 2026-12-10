import { isApiLink } from "./graph.js";

type WorkflowInputs = Record<string, { class_type: string; inputs: Record<string, unknown> }>;
type PromptRole = "positive" | "negative";

const conditioningPass = new Set(['ConditioningCombine', 'ConditioningConcat', 'ConditioningAverage', 'ConditioningSetArea', 'ConditioningSetAreaPercentage', 'ConditioningSetMask', 'ConditioningSetTimestepRange', 'FluxGuidance']);
// These core transforms carry the text forward through output 0. Other inputs
// (style, control or latent data) are not sources of positive/negative text.
const conditioningSinglePass = new Set(['ControlNetApply', 'StyleModelApply', 'ReferenceLatent']);
// These ComfyUI transforms preserve the positive/negative conditioning at
// output slots 0/1. They are not samplers: an unused or re-routed output must
// not claim a canonical prompt alias from the actual sampler inputs.
const pairedConditioningPass = new Set([
    'ControlNetApplyAdvanced', 'InpaintModelConditioning', 'InstructPixToPixConditioning', 'SD_4XUpscale_Conditioning',
    'LTXVConditioning', 'WanImageToVideo', 'WanFirstLastFrameToVideo', 'WanVaceToVideo', 'WanCameraImageToVideo',
]);
export const textNodes = new Set(['CLIPTextEncode', 'CLIPTextEncodeSDXL', 'CLIPTextEncodeSDXLRefiner', 'CLIPTextEncodeFlux']);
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
            if (isApiLink(v) && !pairedConditioningPass.has(n.class_type))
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
        if (textNodes.has(n.class_type) && slot === 0) {
            const s = found.get(id) ?? new Set<PromptRole>();
            s.add(role);
            found.set(id, s);
            continue;
        }
        if (conditioningPass.has(n.class_type) && slot === 0) {
            for (const [k, v] of Object.entries(n.inputs))
                if (k.startsWith('conditioning') && isApiLink(v))
                    stack.push([v[0], v[1], role]);
        }
        else if (conditioningSinglePass.has(n.class_type) && slot === 0) {
            const v = n.inputs.conditioning;
            if (isApiLink(v)) stack.push([v[0], v[1], role]);
        }
        else if (pairedConditioningPass.has(n.class_type) && slot < 2) {
            const v = n.inputs[slot === 0 ? 'positive' : 'negative'];
            if (isApiLink(v))
                stack.push([v[0], v[1], role]);
        }
    }
    return found;
}
