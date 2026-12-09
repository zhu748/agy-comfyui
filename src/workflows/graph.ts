import type { WorkflowFormat } from "../shared/types.js";

export interface UiGraphLink {
  id: number;
  originNodeId: string;
  originSlot: number;
  targetNodeId: string;
  targetSlot: number;
  type: string;
}

export interface UiNode {
  id: number | string;
  type: string;
  title?: string;
  mode?: number; // 0 = active, 2 = muted/disabled, 4 = bypassed
  widgets_values?: unknown;
  inputs?: Array<{
    name: string;
    type?: string | string[];
    link: number | null;
    widget?: { name?: string };
  }>;
  outputs?: Array<{
    name: string;
    type?: string;
    links?: number[] | null;
  }>;
  properties?: Record<string, unknown>;
}

export interface UiSubgraphDefinition {
  id: string;
  name?: string;
  inputs?: Array<{ id?: string; name?: string; type?: string; linkIds?: number[] }>;
  outputs?: Array<{ id?: string; name?: string; type?: string; linkIds?: number[] }>;
  nodes?: UiNode[];
  links?: Array<
    | [number, number | string, number, number | string, number, string]
    | { id: number; origin_id: number | string; origin_slot: number; target_id: number | string; target_slot: number; type?: string }
  >;
}

export interface UiWorkflowGraph {
  nodes: UiNode[];
  links: Array<[number, number | string, number, number | string, number, string]>;
  groups?: unknown[];
  definitions?: { subgraphs?: UiSubgraphDefinition[] };
  extra?: Record<string, unknown>;
}

const VIRTUAL_NON_EXEC_TYPES = new Set([
  "Note",
  "MarkdownNote",
  "PrimitiveNode",
  "Reroute",
  "SetNode",
  "GetNode",
  "easy setNode",
  "easy getNode",
  "Fast Groups Muter (rgthree)",
  "Fast Groups Bypasser (rgthree)",
  "Bookmark (rgthree)",
]);

export function detectWorkflowFormat(raw: unknown): WorkflowFormat {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid workflow JSON: expected an object.");
  }
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.nodes)) {
    return "ui";
  }
  // ComfyUI API prompt format: object mapping nodeId -> { class_type, inputs }
  const values = Object.values(obj);
  const looksLikeApi =
    values.length > 0 &&
    values.every(
      (v) =>
        v &&
        typeof v === "object" &&
        typeof (v as Record<string, unknown>).class_type === "string" &&
        typeof (v as Record<string, unknown>).inputs === "object",
    );
  if (looksLikeApi) {
    return "api";
  }
  // Some wrapped exports place UI workflow inside { workflow: { nodes: [...] } } or { output: {...} }
  if (obj.workflow && typeof obj.workflow === "object" && Array.isArray((obj.workflow as any).nodes)) {
    return "ui";
  }
  if (obj.output && typeof obj.output === "object") {
    return detectWorkflowFormat(obj.output);
  }
  throw new Error("Unrecognized ComfyUI workflow JSON format (neither API prompt nor UI graph).");
}

export function unwrapWorkflowObject(raw: Record<string, any>): Record<string, any> {
  if (raw.nodes && Array.isArray(raw.nodes)) return raw;
  if (raw.workflow && typeof raw.workflow === "object" && Array.isArray(raw.workflow.nodes)) {
    return raw.workflow;
  }
  if (raw.output && typeof raw.output === "object" && !Array.isArray(raw.output)) {
    return raw.output;
  }
  return raw;
}

/**
 * Traces virtual UI links (Reroute, PrimitiveNode, SetNode/GetNode) back to the real executable
 * producer node + slot, or primitive literal value.
 */
export interface ResolvedOrigin {
  kind: "link" | "literal";
  nodeId?: string;
  slotIndex?: number;
  literalValue?: unknown;
}

export function indexUiLinks(graph: UiWorkflowGraph): Map<number, UiGraphLink> {
  const map = new Map<number, UiGraphLink>();
  for (const row of graph.links || []) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const [id, originId, originSlot, targetId, targetSlot, linkType] = row;
    map.set(Number(id), {
      id: Number(id),
      originNodeId: String(originId),
      originSlot: Number(originSlot),
      targetNodeId: String(targetId),
      targetSlot: Number(targetSlot),
      type: String(linkType || "*"),
    });
  }
  return map;
}

export function resolveUiOrigin(
  linkId: number | null | undefined,
  nodeMap: Map<string, UiNode>,
  linkMap: Map<number, UiGraphLink>,
  setNodeMap: Map<string, UiNode>,
  visited = new Set<string>(),
): ResolvedOrigin | null {
  if (linkId === null || linkId === undefined) return null;
  const link = linkMap.get(Number(linkId));
  if (!link) return null;

  const visitKey = `${link.originNodeId}:${link.originSlot}`;
  if (visited.has(visitKey)) return null;
  visited.add(visitKey);

  const originNode = nodeMap.get(link.originNodeId);
  if (!originNode) return null;

  // Skip disabled/muted nodes
  if (originNode.mode === 2) return null;

  // Bypassed node passes matching output type (and ordinal slot index) straight through
  if (originNode.mode === 4) {
    const outSlot = Number(link.originSlot ?? 0);
    const outSocket = originNode.outputs?.[outSlot];
    const expectedType =
      outSocket?.type || (link.type && link.type !== "*" ? link.type : undefined);
    const inputs = originNode.inputs || [];
    let passIn: (typeof inputs)[number] | undefined;

    if (expectedType) {
      const sameTypeOutIdx = (originNode.outputs || [])
        .slice(0, outSlot)
        .filter((o) => String(o?.type) === String(expectedType)).length;
      const sameTypeLinkedIns = inputs.filter(
        (i) => i.link !== null && i.link !== undefined && String(i.type) === String(expectedType),
      );
      passIn = sameTypeLinkedIns[sameTypeOutIdx] || sameTypeLinkedIns[0];
    }
    if (!passIn && inputs[outSlot]?.link !== null && inputs[outSlot]?.link !== undefined) {
      passIn = inputs[outSlot];
    }
    if (!passIn) {
      passIn = inputs.find((i) => i.link !== null && i.link !== undefined);
    }
    if (passIn && passIn.link !== null && passIn.link !== undefined) {
      return resolveUiOrigin(passIn.link, nodeMap, linkMap, setNodeMap, visited);
    }
    return null;
  }

  if (originNode.type === "PrimitiveNode") {
    const val = Array.isArray(originNode.widgets_values)
      ? originNode.widgets_values[0]
      : undefined;
    return { kind: "literal", literalValue: val };
  }

  if (originNode.type === "Reroute" || originNode.type === "Reroute (rgthree)") {
    const passLink = originNode.inputs?.[0]?.link;
    return resolveUiOrigin(passLink, nodeMap, linkMap, setNodeMap, visited);
  }

  if (originNode.type === "GetNode" || originNode.type === "easy getNode") {
    const varName = Array.isArray(originNode.widgets_values)
      ? String(originNode.widgets_values[0] || "")
      : String(originNode.title || "");
    const setter = setNodeMap.get(varName);
    if (!setter) return null;
    const setterLink = setter.inputs?.[0]?.link;
    return resolveUiOrigin(setterLink, nodeMap, linkMap, setNodeMap, visited);
  }

  return {
    kind: "link",
    nodeId: String(originNode.id),
    slotIndex: link.originSlot,
  };
}

export function isNonExecutableUiNodeType(nodeType: string): boolean {
  return VIRTUAL_NON_EXEC_TYPES.has(nodeType);
}

/**
 * Finds connected subgraph components in an API prompt graph (useful for splitting or inspecting multi-branch canvases).
 */
export function findApiConnectedComponents(apiPrompt: Record<string, any>): string[][] {
  const nodeIds = Object.keys(apiPrompt);
  const adj = new Map<string, Set<string>>();
  for (const id of nodeIds) {
    adj.set(id, new Set());
  }

  for (const [id, node] of Object.entries(apiPrompt)) {
    const inputs = node?.inputs || {};
    for (const val of Object.values(inputs)) {
      if (Array.isArray(val) && val.length >= 2 && (typeof val[0] === "string" || typeof val[0] === "number")) {
        const refId = String(val[0]);
        if (adj.has(refId)) {
          adj.get(id)!.add(refId);
          adj.get(refId)!.add(id);
        }
      }
    }
  }

  const visited = new Set<string>();
  const components: string[][] = [];
  for (const id of nodeIds) {
    if (visited.has(id)) continue;
    const comp: string[] = [];
    const stack = [id];
    visited.add(id);
    while (stack.length > 0) {
      const cur = stack.pop()!;
      comp.push(cur);
      for (const nxt of adj.get(cur) || []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          stack.push(nxt);
        }
      }
    }
    components.push(comp);
  }
  return components;
}
