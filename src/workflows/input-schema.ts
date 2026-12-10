import type { WorkflowParamSpec } from "../shared/types.js";

const own = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key] : undefined;
const field = (inputs: unknown, name: string) =>
  own(own(inputs, "required"), name) ?? own(own(inputs, "optional"), name);
const DYNAMIC = "COMFY_DYNAMICCOMBO_V3";
const MAX_BRANCHES = 2048;
const MAX_DEPTH = 6;

/** Read the schema of one executable input. A dotted field under a dynamic
 * selector is only advertised by the uniquely selected branch of this graph.
 * Do not substitute another branch's schema or a cached enum for a known
 * dynamic path when the live selector/definition cannot be resolved. */
export function resolveWorkflowInputSpec(definition: unknown, inputName: string, readInput: (name: string) => unknown) {
  let schema = own(definition, "input");
  let remaining = inputName;
  let prefix = "";
  let dynamicPath = false;
  if (inputName.length > 256) return { dynamicPath };
  for (let depth = 0; depth <= MAX_DEPTH; depth++) {
    const spec = field(schema, remaining);
    if (spec !== undefined) return { spec, dynamicPath };
    const dot = remaining.indexOf(".");
    if (dot <= 0 || dot === remaining.length - 1) break;
    const name = remaining.slice(0, dot);
    const selector = field(schema, name);
    if (!Array.isArray(selector) || selector[0] !== DYNAMIC) break;
    dynamicPath = true;
    const selected = readInput(prefix + name);
    const options = own(selector[1], "options");
    if (typeof selected !== "string" || !Array.isArray(options) || options.length > MAX_BRANCHES) break;
    let branch: unknown;
    for (const option of options) {
      if (own(option, "key") !== selected) continue;
      if (branch !== undefined) return { dynamicPath };
      branch = option;
    }
    schema = own(branch, "inputs");
    prefix += name + ".";
    remaining = remaining.slice(dot + 1);
  }
  return { dynamicPath };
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
