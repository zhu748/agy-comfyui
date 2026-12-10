import { isApiLink } from "./graph.js";

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown>; _meta?: { title?: string } }>;

// Offline hints for known core exporters only. This is never proof for
// explicit output selection, which still requires the device's live flag.
const coreMediaOutputs = new Set([
  "SaveImage", "PreviewImage", "SaveAnimatedWEBP", "SaveAnimatedPNG", "SaveVideo",
  "SaveWEBM", "SaveAudio", "SaveAudioMP3", "SaveAudioOpus", "SaveAudioAdvanced", "PreviewAudio",
]);
export const isKnownCoreMediaOutput = (classType: string) => coreMediaOutputs.has(classType);
export const stockPreviewAnyModule = "comfy_extras.nodes_preview_any";
export const isKnownCoreOutput = (classType: string) =>
  classType === "SaveLatent" || classType === "PreviewAny" || isKnownCoreMediaOutput(classType);

export function listOutputNodes(prompt: Graph, catalog: Record<string, unknown>) {
  return Object.entries(prompt).flatMap(([id, node]) => {
    const def = Object.hasOwn(catalog, node.class_type) ? catalog[node.class_type] as { output_node?: boolean } : undefined;
    return def?.output_node === true ? [{ id, title: node._meta?.title || node.class_type }] : [];
  });
}

export function selectOutputGraph(prompt: Graph, catalog: Record<string, unknown>, targets?: string[]) {
  if (!targets?.length) return prompt;
  const outputs = new Set(listOutputNodes(prompt, catalog).map(n => n.id));
  if (targets.some(id => !outputs.has(id))) throw Error("所选节点必须是当前设备声明的工作流输出节点。");
  const selected = new Set(targets);
  const retained = new Set<string>();
  const stack = [...targets];
  while (stack.length) {
    const id = stack.pop()!;
    if (retained.has(id)) continue;
    if (!Object.hasOwn(prompt, id)) throw Error("输出分支含找不到的依赖节点：" + id);
    if (outputs.has(id) && !selected.has(id)) throw Error("请一并选择此分支依赖的输出节点：" + id);
    retained.add(id);
    for (const input of Object.values(prompt[id].inputs)) {
      if (isApiLink(input)) stack.push(input[0]);
    }
  }
  return Object.fromEntries(Object.entries(prompt).filter(([id]) => retained.has(id)));
}
