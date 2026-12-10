import type { WorkflowParamSpec } from "../shared/types.js";

const own = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key] : undefined;
const sections = ["required", "optional"] as const;
function field(inputs: unknown, name: string): { spec?: unknown; required?: boolean } {
  for (const section of sections) {
    const spec = own(own(inputs, section), name);
    if (spec != null) return { spec, required: section === "required" };
  }
  return {};
}
export const DYNAMIC_COMBO_V3 = "COMFY_DYNAMICCOMBO_V3";
const MAX_BRANCHES = 2048;
const MAX_DEPTH = 6;

export function dynamicComboOptions(spec: unknown): readonly unknown[] | undefined {
  if (!Array.isArray(spec) || spec[0] !== DYNAMIC_COMBO_V3) return;
  const options = own(spec[1], "options");
  if (Array.isArray(options) && options.length <= MAX_BRANCHES) return options;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function branchInputs(branch: unknown): Record<string, unknown> | undefined {
  const inputs = own(branch, "inputs");
  if (inputs === undefined) return {};
  if (!record(inputs)) return;
  for (const group of ["required", "optional"])
    if (Object.hasOwn(inputs, group) && !record(inputs[group])) return;
  return inputs;
}

/** Keep wire indices (including rejected entries) so a cursor advances past bad
 * rows. An option is usable iff execution can resolve one well-formed branch. */
export function dynamicComboChoiceSlots(spec: unknown): readonly (string | undefined)[] | undefined {
  const options = dynamicComboOptions(spec);
  if (!options) return;
  const counts = new Map<string, number>();
  const rows = options.map(option => {
    const key = own(option, "key");
    if (typeof key !== "string") return;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return { key, option };
  });
  return rows.map(row => row && counts.get(row.key) === 1 && branchInputs(row.option) ? row.key : undefined);
}

/** A selector is usable only if the exact active key has one definition.
 * Empty leaves may omit their input object. Never pick a first duplicate. */
export function selectedDynamicComboInputs(spec: unknown, value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return;
  const options = dynamicComboOptions(spec);
  if (!options) return;
  let branch: unknown;
  for (const option of options) {
    if (own(option, "key") !== value) continue;
    if (branch !== undefined) return;
    branch = option;
  }
  if (branch === undefined) return;
  return branchInputs(branch);
}

/** Read the schema of one executable input. A dotted field under a dynamic
 * selector is only advertised by the uniquely selected branch of this graph.
 * Do not substitute another branch's schema or a cached enum for a known
 * dynamic path when the live selector/definition cannot be resolved. */
export function resolveWorkflowInputSpec(definition: unknown, inputName: string, readInput: (name: string) => unknown): {
  spec?: unknown; required?: boolean; dynamicPath: boolean; absentFromResolvedBranch?: boolean;
} {
  let schema = own(definition, "input");
  let remaining = inputName;
  let prefix = "";
  let dynamicPath = false;
  if (inputName.length > 256) return { dynamicPath };
  for (let depth = 0; depth <= MAX_DEPTH; depth++) {
    const declared = field(schema, remaining);
    if (declared.spec !== undefined) return { ...declared, dynamicPath };
    const dot = remaining.indexOf(".");
    if (dot <= 0 || dot === remaining.length - 1) {
      return dynamicPath ? { dynamicPath, absentFromResolvedBranch: true } : { dynamicPath };
    }
    const name = remaining.slice(0, dot);
    const { spec: selector } = field(schema, name);
    if (!Array.isArray(selector) || selector[0] !== DYNAMIC_COMBO_V3) {
      // An already resolved branch does not declare this descendant. Avoid
      // asserting absence when walking stopped on an invalid selector.
      return dynamicPath ? { dynamicPath, absentFromResolvedBranch: true } : { dynamicPath };
    }
    dynamicPath = true;
    schema = selectedDynamicComboInputs(selector, readInput(prefix + name));
    if (!schema) break;
    prefix += name + ".";
    remaining = remaining.slice(dot + 1);
  }
  return { dynamicPath };
}

/** List only live, active input names for bounded graph consumers. Selectors
 * themselves are included, but inactive or unresolved branch fields are not. */
export function visitActiveWorkflowInputs(
  definition: unknown, readInput: (name: string) => unknown, limit: number, visit: (name: string) => void,
) {
  let seen = 0, incomplete = false;
  const walk = (schema: unknown, prefix: string, depth: number) => {
    for (const section of sections) {
      const group = own(schema, section);
      if (!record(group)) continue;
      for (const key in group) {
        if (!Object.hasOwn(group, key)) continue;
        if (++seen > limit) { incomplete = true; return; }
        const name = prefix + key;
        if (!key || name.length > 256) { incomplete = true; continue; }
        visit(name);
        const spec = field(schema, key).spec;
        if (!Array.isArray(spec) || spec[0] !== DYNAMIC_COMBO_V3) continue;
        if (section === "optional" && field(schema, key).required) continue;
        const branch = selectedDynamicComboInputs(spec, readInput(name));
        if (!branch) continue;
        if (depth >= MAX_DEPTH) incomplete = true;
        else walk(branch, name + ".", depth + 1);
        if (seen > limit) return;
      }
    }
  };
  walk(own(definition, "input"), "", 0);
  return { incomplete };
}

/**
 * Find old scalar widgets displaced by explicit edits to live V3 selectors.
 * Require the old and new paths to be provable. In particular, unknown or
 * linked selectors, undocumented inputs, connected inputs and user-provided
 * writes are never discarded as a side effect of a format change.
 */
export function displacedDynamicWidgets(
  definition: unknown,
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
  writtenInputs: ReadonlySet<string>,
): string[] {
  const read = (inputs: Readonly<Record<string, unknown>>) => (key: string) => own(inputs, key);
  const previous = read(before), current = read(after);
  if (![...writtenInputs].some(key => {
    if (Object.is(previous(key), current(key))) return false;
    const { spec } = resolveWorkflowInputSpec(definition, key, previous);
    return Array.isArray(spec) && spec[0] === DYNAMIC_COMBO_V3;
  })) return [];
  return Object.keys(before).filter(key => {
    if (!key.includes('.') || writtenInputs.has(key) ||
        !['string', 'number', 'boolean'].includes(typeof before[key])) return false;
    const old = resolveWorkflowInputSpec(definition, key, previous);
    if (!old.dynamicPath || old.spec === undefined) return false;
    return resolveWorkflowInputSpec(definition, key, current).absentFromResolvedBranch === true;
  });
}

export function parameterInputLookup(params: readonly WorkflowParamSpec[], catalog?: Record<string, unknown>, apiPrompt?: Record<string, unknown>) {
  let savedByNode: Map<string, Map<string, unknown>> | undefined;
  return (param: WorkflowParamSpec) => {
    const definition = own(catalog, param.nodeType);
    if (typeof param.inputName !== "string" || definition === undefined) return { dynamicPath: false };
    return resolveWorkflowInputSpec(definition, param.inputName, name => {
      if (apiPrompt) {
        const node = own(apiPrompt, param.nodeId);
        return own(node, "class_type") === param.nodeType ? own(own(node, "inputs"), name) : undefined;
      }
      if (!savedByNode) {
        savedByNode = new Map();
        for (const candidate of params) {
          if (!candidate || typeof candidate !== "object") continue;
          const row = savedByNode.get(candidate.nodeId) ?? new Map<string, unknown>();
          if (!row.has(candidate.inputName)) row.set(candidate.inputName, candidate.currentValue);
          savedByNode.set(candidate.nodeId, row);
        }
      }
      return savedByNode.get(param.nodeId)?.get(name);
    });
  };
}
