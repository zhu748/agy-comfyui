import type { WorkflowRecord } from "../shared/types.js";
import { normalizeWorkflow, record } from "../scoped/library/graph.js";
import { inferWorkflowCategory } from "./analyze.js";
import { extractWorkflowParams } from "./params.js";
import { isWindowsDeviceName } from "./reference-name.js";

export const WORKFLOW_EDGE_DRAFT_LIMITS = Object.freeze({ idLength: 64, idBytes: 192, nameLength: 160, nodes: 1024 });
const disallowedIds = new Set(["__proto__", "constructor", "prototype"]);
export function isWorkflowEdgeDraftId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= WORKFLOW_EDGE_DRAFT_LIMITS.idLength &&
    /^[\p{L}\p{N}_-]+$/u.test(value) && Buffer.byteLength(value, "utf8") <= WORKFLOW_EDGE_DRAFT_LIMITS.idBytes &&
    !disallowedIds.has(value.toLowerCase()) && !isWindowsDeviceName(value);
}

export function isWorkflowEdgeDraftName(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= WORKFLOW_EDGE_DRAFT_LIMITS.nameLength &&
    value === value.trim() && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u.test(value);
}

function ownData(row: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(row, key)?.value;
}

/** Build only the independent unverified API template. The caller is responsible
 * for checking live preflight, source revision, user's save intent and destination
 * nonexistence before publishing it. This function never reads/writes any file. */
export function buildWorkflowEdgeDraft(checkedApiGraph: unknown, destination: { id: string; name: string }): WorkflowRecord {
  if (!isWorkflowEdgeDraftId(destination.id) || !isWorkflowEdgeDraftName(destination.name))
    throw Error("Invalid exact draft workflow ID or name.");
  if (!record(checkedApiGraph)) throw Error("Expected a checked native API graph.");
  const projected: Record<string, { class_type: string; inputs: Record<string, unknown> }> = Object.create(null);
  let count = 0;
  for (const id in checkedApiGraph) {
    if (!Object.hasOwn(checkedApiGraph, id)) continue;
    if (++count > WORKFLOW_EDGE_DRAFT_LIMITS.nodes) throw Error("Draft API graph exceeds node limits.");
    const node = ownData(checkedApiGraph, id);
    if (!record(node)) throw Error("Invalid node in the checked draft API graph.");
    const classType = ownData(node, "class_type"), inputs = ownData(node, "inputs");
    if (typeof classType !== "string" || !record(inputs))
      throw Error("Invalid node in the checked draft API graph.");
    // Do not even read _meta, source annotations, references or UI fields.
    projected[id] = { class_type: classType, inputs };
  }
  // This guard clones plain bounded JSON inputs without the legacy converter's
  // unwrapping/widget remapping, preserving exact executable literals and seeds.
  const apiPrompt = Object.fromEntries(Object.entries(normalizeWorkflow(projected)));
  const rawWorkflow = structuredClone(apiPrompt);
  const { params, loadArea } = extractWorkflowParams(apiPrompt);
  const category = inferWorkflowCategory(apiPrompt, loadArea);
  const now = new Date().toISOString();
  return {
    id: destination.id, name: destination.name, category, tags: [category, "api"],
    description: `ComfyUI workflow (API, ${Object.keys(apiPrompt).length} nodes, ${params.length} parameters).`,
    sourceFormat: "api", createdAt: now, updatedAt: now, rawWorkflow, apiPrompt,
    params, loadArea, verified: false,
  };
}
