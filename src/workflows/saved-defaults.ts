import type { WorkflowParamSpec } from "../shared/types.js";
import { DYNAMIC_COMBO_V3, displacedDynamicWidgets, resolveWorkflowInputSpec, selectedDynamicComboInputs, visitActiveWorkflowInputs } from "./input-schema.js";
import { isSeedInput, validateSeedForInputSpec } from "./seed.js";

type Node = { class_type: string; inputs: Record<string, unknown> };
type Graph = Record<string, Node>;
type Edits = Map<string, { node: Node; before: Node; written: ReadonlySet<string>; selectors: string[] }>;

/** Stock selectors can start on a childless branch even in an offline
 * import. These names only determine when to fetch an exact live definition. */
function isKnownStockSelector(node: Node, key: string) {
  return (node.class_type === "SaveAudioAdvanced" || node.class_type === "SaveVideo") && key === "format" ||
    node.class_type === "TextGenerateV2" && key === "sampling_mode";
}

/** Ordinary saved scalar edits do not need a device. Changing a known or
 * plausible branch can invalidate existing children or require new widgets;
 * only the current node definition can establish what to retain. */
export function savedBranchEdits(
  before: Graph, after: Graph, written: ReadonlyMap<string, ReadonlySet<string>>, specs: readonly WorkflowParamSpec[] = [],
): Edits {
  const hinted = new Map<string, Set<string>>();
  for (const param of specs) {
    if (!param.dynamicSelector || before[param.nodeId]?.class_type !== param.nodeType) continue;
    const keys = hinted.get(param.nodeId) ?? new Set<string>();
    keys.add(param.inputName);
    hinted.set(param.nodeId, keys);
  }
  const edits: Edits = new Map();
  for (const [id, keys] of written) {
    const previous = before[id], node = after[id];
    const inputs = Object.keys(previous.inputs);
    const selectors = [...keys].filter(key => typeof previous.inputs[key] === "string" &&
      !Object.is(previous.inputs[key], node.inputs[key]) &&
      (hinted.get(id)?.has(key) || isKnownStockSelector(previous, key) || inputs.some(child => child.startsWith(key + "."))));
    if (selectors.length) edits.set(id, { node, before: previous, written: keys, selectors });
  }
  return edits;
}

export class SavedBranchError extends Error {
  constructor(readonly code: "WORKFLOW_BRANCH_CATALOG_UNAVAILABLE" | "WORKFLOW_BRANCH_EDIT_REQUIRES_GRAPH" | "COMFY_READBACK_CHANGED", message: string) {
    super(message);
  }
}

/** For a retained widget, equal input names do not prove equal contracts.
 * E.g. SaveVideo's AV1 CRF accepts 63, while H.264 stops at 51. Never coerce,
 * clamp or silently drop a value that still occupies an active socket. */
function scalarFitsBranch(key: string, value: unknown, spec: unknown[]): boolean {
  const [type, metadata] = spec;
  const meta = metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? metadata as Record<string, unknown> : undefined;
  if (type === DYNAMIC_COMBO_V3) return selectedDynamicComboInputs(spec, value) !== undefined;
  if (Array.isArray(type)) return type.includes(value);
  if (type === "COMBO") return Array.isArray(meta?.options) && meta.options.includes(value);
  if (typeof type !== "string" ||
      !(typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value))) return false;
  const fits = (kind: string): boolean => {
    switch (kind) {
      case "INT": return isSeedInput(key) ? validateSeedForInputSpec(value, ["INT", metadata]) : Number.isSafeInteger(value);
      case "FLOAT": return typeof value === "number";
      case "STRING": return typeof value === "string";
      case "BOOLEAN": return typeof value === "boolean";
      case "*": case "ANY": return true;
      default: return false;
    }
  };
  if (!type.split(",").some(kind => fits(kind.trim()))) return false;
  return typeof value !== "number" ||
    !((typeof meta?.min === "number" && value < meta.min) ||
      (typeof meta?.max === "number" && value > meta.max));
}

/** Mutates only the private configured copy. The caller saves nothing unless
 * every candidate branch is resolvable and its existing contents still fit. */
export function reconcileSavedBranchDefaults(edits: Edits, catalog: Record<string, unknown>) {
  const removed = new Map<string, Set<string>>();
  for (const [id, { node, before, selectors, written }] of edits) {
    if (!Object.hasOwn(catalog, node.class_type))
      throw new SavedBranchError("WORKFLOW_BRANCH_CATALOG_UNAVAILABLE", "更改包含子输入的选项前，请连接能读取该节点定义的 ComfyUI 设备。尚未保存。");
    const definition = catalog[node.class_type];
    if (!definition || typeof definition !== "object" || !Object.hasOwn(definition, "input"))
      throw new SavedBranchError("WORKFLOW_BRANCH_CATALOG_UNAVAILABLE", "设备未返回完整节点定义。尚未保存。");
    const read = (n: Node) => (name: string) => Object.hasOwn(n.inputs, name) ? n.inputs[name] : undefined;
    const previous = read(before), next = read(node);
    const fail = (key: string): never => {
      throw new SavedBranchError("WORKFLOW_BRANCH_EDIT_REQUIRES_GRAPH",
        `节点 ${id}.${key} 无法保留或补齐当前分支的输入。请同时提供符合新分支的输入值，或在 ComfyUI 编辑后重新导入 API 图。尚未保存。`);
    };
    const active: string[] = [];
    for (const key of selectors) {
      const old = resolveWorkflowInputSpec(definition, key, previous);
      const now = resolveWorkflowInputSpec(definition, key, next);
      const separator = key + ".";
      if (![old.spec, now.spec].some(spec => Array.isArray(spec) && spec[0] === DYNAMIC_COMBO_V3)) {
        // A separate, exactly declared static dotted input is not a branch.
        if (old.spec === undefined || !Object.keys(before.inputs).filter(child => child.startsWith(separator))
          .every(child => resolveWorkflowInputSpec(definition, child, previous).spec !== undefined)) fail(key);
        continue;
      }
      // A changed ancestor may retire an unedited descendant, but an explicit
      // change to that same descendant must not be discarded.
      if (!selectedDynamicComboInputs(old.spec, previous(key)) || !selectedDynamicComboInputs(now.spec, next(key))) fail(key);
      active.push(key);
    }
    if (!active.length) continue;
    const retired = new Set(displacedDynamicWidgets(definition, before.inputs, node.inputs, written));
    const inBranch = (key: string) => active.some(parent => key.startsWith(parent + "."));
    for (const key of Object.keys(node.inputs)) {
      if (!inBranch(key) || retired.has(key)) continue;
      const spec = resolveWorkflowInputSpec(definition, key, next).spec;
      if (!Array.isArray(spec)) return fail(key);
      const value = next(key);
      if (spec[0] === DYNAMIC_COMBO_V3 || !Array.isArray(value)) {
        if (!scalarFitsBranch(key, value, spec)) fail(key);
      }
    }
    const scan = visitActiveWorkflowInputs(definition, next, 256, key => {
      if (!inBranch(key)) return;
      if (resolveWorkflowInputSpec(definition, key, next).required && !Object.hasOwn(node.inputs, key)) fail(key);
    });
    if (scan.incomplete) fail(active[0]);
    for (const key of retired) delete node.inputs[key];
    if (retired.size) removed.set(id, retired);
  }
  return removed;
}
