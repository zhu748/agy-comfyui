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
  widgets_values_named?: unknown;
  inputs?: Array<{
    name: string;
    type?: string | string[] | number;
    link: number | null;
    widget?: { name?: string };
  }>;
  outputs?: Array<{
    name: string;
    type?: string | string[] | number;
    links?: number[] | null;
  }>;
  properties?: Record<string, unknown>;
}

export type UiLinkTuple = [number, number | string, number, number | string, number, string];
export type UiLinkRow = UiLinkTuple | {
  id: number;
  origin_id: number | string;
  origin_slot: number | string;
  target_id: number | string;
  target_slot: number | string;
  type?: string | number | string[];
};

export interface UiSubgraphDefinition {
  id: string;
  name?: string;
  inputs?: Array<{ id?: string; name?: string; type?: string; linkIds?: number[] }>;
  outputs?: Array<{ id?: string; name?: string; type?: string; linkIds?: number[] }>;
  nodes?: UiNode[];
  links?: UiLinkRow[];
  definitions?: { subgraphs?: UiSubgraphDefinition[] };
}

export interface UiWorkflowGraph {
  nodes: UiNode[];
  links: UiLinkRow[];
  groups?: unknown[];
  definitions?: { subgraphs?: UiSubgraphDefinition[] };
  extra?: Record<string, unknown>;
}

const VIRTUAL_NON_EXEC_TYPES = new Set([
  "Note",
  "MarkdownNote",
  "PrimitiveNode",
  "Reroute",
  "Reroute (rgthree)",
  "SetNode",
  "GetNode",
  "easy setNode",
  "easy getNode",
  "Fast Groups Muter (rgthree)",
  "Fast Groups Bypasser (rgthree)",
  "Bookmark (rgthree)",
]);

function workflowObject(v: unknown): v is Record<string, any> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function identifyWorkflowSource(raw: unknown): {
  format: WorkflowFormat;
  graph: Record<string, any>;
} {
  if (!workflowObject(raw)) {
    throw new Error("Invalid workflow JSON: expected an object.");
  }
  const seen = new Set<unknown>();
  const recognize = (obj: unknown, depth: number): { format: WorkflowFormat; graph: Record<string, any> } | undefined => {
    if (!workflowObject(obj) || depth > 32 || seen.has(obj)) return undefined;
    seen.add(obj);
    const values = Object.values(obj);
    if (values.length && values.every(v => workflowObject(v) && typeof v.class_type === "string" && workflowObject(v.inputs))) {
      return { format: "api", graph: obj };
    }
    // graphToPrompt() provides both output (the exact execution graph) and workflow
    // (the canvas). Prefer the execution graph rather than reconstructing widgets.
    let canvas: { format: "ui"; graph: Record<string, any> } | undefined =
      Array.isArray(obj.nodes) ? { format: "ui", graph: obj } : undefined;
    for (const key of ["output", "prompt", "workflow"]) {
      if (!Object.hasOwn(obj, key)) continue;
      const result = recognize(obj[key], depth + 1);
      if (result?.format === "api") return result;
      if (result?.format === "ui" && !canvas) canvas = { format: "ui", graph: result.graph };
    }
    return canvas;
  };
  const result = recognize(raw, 0);
  if (result) return result;
  throw new Error("Unrecognized ComfyUI workflow JSON format (neither API prompt nor UI graph).");
}

export function detectWorkflowFormat(raw: unknown): WorkflowFormat {
  return identifyWorkflowSource(raw).format;
}

export function unwrapWorkflowObject(raw: Record<string, any>): Record<string, any> {
  return identifyWorkflowSource(raw).graph;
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

/** Both legacy v0.4 tuple links and v1.0 object links occur at the root and inside subgraphs. */
export function normalizeUiLink(row: UiLinkRow): UiLinkTuple | null {
  const parts = Array.isArray(row)
    ? row.length >= 5 ? row : null
    : row && typeof row === "object"
      ? [row.id, row.origin_id, row.origin_slot, row.target_id, row.target_slot, row.type]
      : null;
  if (!parts) return null;
  const [rawId, origin, rawOriginSlot, target, rawTargetSlot, type] = parts;
  const slot = (v: unknown) => typeof v === "number" || typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN;
  const nodeId = (v: unknown): v is number | string =>
    typeof v === "number" && Number.isSafeInteger(v) || typeof v === "string" && v.length > 0;
  const id = slot(rawId), originSlot = slot(rawOriginSlot), targetSlot = slot(rawTargetSlot);
  if (![id, originSlot, targetSlot].every(v => Number.isSafeInteger(v) && v >= 0) || !nodeId(origin) || !nodeId(target)) return null;
  return [id, origin, originSlot, target, targetSlot, String(type || "*")];
}

export function indexUiLinks(graph: UiWorkflowGraph): Map<number, UiGraphLink> {
  const map = new Map<number, UiGraphLink>();
  for (const [index, row] of (graph.links || []).entries()) {
    const link = normalizeUiLink(row);
    if (!link) throw Error(`Malformed canvas link at index ${index}. Correct the connections in ComfyUI or export Workflow (API).`);
    const [id, originId, originSlot, targetId, targetSlot, linkType] = link;
    if (map.has(id)) throw Error(`Duplicate canvas link ${id}. Export Workflow (API) from ComfyUI to resolve the graph.`);
    map.set(id, {
      id,
      originNodeId: String(originId),
      originSlot,
      targetNodeId: String(targetId),
      targetSlot,
      type: linkType,
    });
  }
  return map;
}

export function indexUiNodes(nodes: UiNode[]): Map<string, UiNode> {
  const map = new Map<string, UiNode>();
  for (const node of nodes) {
    if (!node || !(typeof node.id === "string" && node.id.length > 0 ||
        typeof node.id === "number" && Number.isSafeInteger(node.id)) ||
        typeof node.type !== "string" || !node.type)
      throw Error("Malformed canvas node identity. Export Workflow (API) from ComfyUI to resolve the graph.");
    const id = String(node.id);
    if (map.has(id)) throw Error(`Duplicate canvas node ${id}. Export Workflow (API) from ComfyUI to resolve the graph.`);
    map.set(id, node);
  }
  return map;
}

type SocketType = string | number | string[] | undefined;
function socketTypesMatch(a: SocketType, b: SocketType): boolean {
  if (a == null || b == null || a === "" || b === "" || a === "*" || b === "*") return true;
  const accepted = new Set(String(b).split(",").map(t => t.trim()));
  return String(a).split(",").some(t => accepted.has(t.trim()));
}

function canvasLinkId(value: unknown): number | undefined {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value)))
    return;
  const id = Number(value);
  if (Number.isSafeInteger(id) && id >= 0) return id;
}

export function canvasLinkForInput(
  node: UiNode,
  slot: number,
  linkMap: Map<number, UiGraphLink>,
): UiGraphLink | undefined {
  const linkId = node.inputs?.[slot]?.link;
  if (linkId == null) return;
  const exactId = canvasLinkId(linkId);
  const link = exactId === undefined ? undefined : linkMap.get(exactId);
  if (!link) throw Error(`Canvas link ${linkId} is missing or invalid. Export Workflow (API) from ComfyUI to resolve the graph.`);
  if (link.targetNodeId !== String(node.id) || link.targetSlot !== slot)
    throw Error(`Canvas link ${linkId} does not target node ${node.id} input slot ${slot}. Correct the connections in ComfyUI or export Workflow (API).`);
  return link;
}

/** Both ends of the canvas link table refer to real, identified sockets.
 * Do not guess which origin/target to use if either stored pointer contradicts
 * it. Older exports can omit the source output list, or a socket's links. */
export function checkCanvasLinks(
  nodes: Map<string, UiNode>, links: Map<number, UiGraphLink>, inSubgraph: boolean,
) {
  const sourcePointers = new Map<UiNode, Map<number, Set<number>>>();
  const repair = "Correct the connections in ComfyUI or export Workflow (API).";
  for (const node of nodes.values()) {
    for (let slot = 0; slot < (node.inputs?.length ?? 0); slot++)
      canvasLinkForInput(node, slot, links);
    if (!Array.isArray(node.outputs)) continue;
    for (const [slot, output] of node.outputs.entries()) {
      if (!output || !Object.hasOwn(output, "links")) continue;
      const raw = output.links;
      if (raw !== null && !Array.isArray(raw))
        throw Error(`Invalid canvas output link list on node ${node.id} slot ${slot}. ${repair}`);
      const ids = new Set<number>();
      for (const pointer of raw ?? []) {
        const exactId = canvasLinkId(pointer);
        const link = exactId === undefined ? undefined : links.get(exactId);
        if (!link || link.originNodeId !== String(node.id) || link.originSlot !== slot || ids.has(link.id))
          throw Error(`Canvas output link on node ${node.id} slot ${slot} does not identify a unique matching origin. ${repair}`);
        ids.add(link.id);
      }
      const pointers = sourcePointers.get(node) ?? new Map<number, Set<number>>();
      pointers.set(slot, ids);
      sourcePointers.set(node, pointers);
    }
  }
  const subgraphOutputSlots = new Set<number>();
  for (const link of links.values()) {
    const source = nodes.get(link.originNodeId);
    if (!source && !(inSubgraph && link.originNodeId === "-10"))
      throw Error(`Canvas link ${link.id} refers to missing node ${link.originNodeId}. ${repair}`);
    if (Array.isArray(source?.outputs) && !source.outputs[link.originSlot])
      throw Error(`Canvas link ${link.id} refers to missing output slot ${link.originSlot} on node ${link.originNodeId}. ${repair}`);
    const pointers = source && sourcePointers.get(source)?.get(link.originSlot);
    if (pointers && !pointers.has(link.id))
      throw Error(`Canvas link ${link.id} is absent from node ${link.originNodeId} output slot ${link.originSlot}. ${repair}`);
    const target = nodes.get(link.targetNodeId);
    if (!target) {
      if (!(inSubgraph && link.targetNodeId === "-20"))
        throw Error(`Canvas link ${link.id} refers to missing target node ${link.targetNodeId}. ${repair}`);
      if (subgraphOutputSlots.has(link.targetSlot))
        throw Error(`Subgraph output slot ${link.targetSlot} has multiple source links. ${repair}`);
      subgraphOutputSlots.add(link.targetSlot);
    } else if (canvasLinkForInput(target, link.targetSlot, links)?.id !== link.id) {
      throw Error(`Canvas link ${link.id} has no matching socket at node ${target.id} input slot ${link.targetSlot}. ${repair}`);
    }
  }
}

/** Modern subgraph boundary ports carry a second set of link pointers. When
 * present they must agree with the local link table, not with an outer graph's
 * IDs. Older files without these pointers can still use the link table alone. */
export function checkSubgraphPortLinks(def: UiSubgraphDefinition, links: Map<number, UiGraphLink>) {
  for (const direction of ["inputs", "outputs"] as const) {
    const ports = def[direction];
    if (ports === undefined) continue;
    const invalid = () => Error(`Subgraph ${direction} port links conflict with the local link table. Correct the connections in ComfyUI or export Workflow (API).`);
    if (!Array.isArray(ports) || ports.length > 5000) throw invalid();
    const entering = direction === "inputs";
    const slotLinks = new Map<number, Set<number>>();
    for (const link of links.values()) {
      const slot = entering
        ? link.originNodeId === "-10" ? link.originSlot : undefined
        : link.targetNodeId === "-20" ? link.targetSlot : undefined;
      if (slot === undefined) continue;
      if (slot >= ports.length) throw invalid();
      const ids = slotLinks.get(slot) ?? new Set<number>();
      ids.add(link.id);
      slotLinks.set(slot, ids);
    }
    for (const [slot, port] of ports.entries()) {
      if (!workflowObject(port)) throw invalid();
      if (!Object.hasOwn(port, "linkIds")) continue;
      const recorded = port.linkIds;
      const actual = slotLinks.get(slot) ?? new Set<number>();
      if (!Array.isArray(recorded) || recorded.length !== actual.size) throw invalid();
      const seen = new Set<number>();
      for (const pointer of recorded) {
        const id = canvasLinkId(pointer);
        if (id === undefined || seen.has(id) || !actual.has(id)) throw invalid();
        seen.add(id);
      }
    }
  }
}

export interface UiCanvasScope {
  parent?: UiCanvasScope;
}

const specificSetter = (type: string) => type === "GetNode" ? "SetNode"
  : type === "easy getNode" ? "easy setNode"
  : undefined;

function virtualVariableName(node: UiNode): string {
  return Array.isArray(node.widgets_values) ? String(node.widgets_values[0] || "") : String(node.title || "");
}

/** Resolve one canvas version's virtual paths iteratively. Cache by exact cable
 * and effective demand: multiple typed consumers can share a virtual cable. */
export function createUiInputResolver(
  nodeMap: Map<string, UiNode>,
  linkMap: Map<number, UiGraphLink>,
  rootScope: UiCanvasScope,
  scopes: WeakMap<UiNode, UiCanvasScope>,
) {
  type Setters = { active: number; firstActive?: UiNode };
  const settersByScope = new Map<UiCanvasScope, Map<string, Setters>>();
  const keyFor = (type: string, name: string) => type + ":" + name;
  for (const node of nodeMap.values()) {
    if (node.type !== "SetNode" && node.type !== "easy setNode") continue;
    const name = virtualVariableName(node);
    if (!name) continue;
    const scope = scopes.get(node) ?? rootScope;
    const setters = settersByScope.get(scope) ?? new Map<string, Setters>();
    const key = keyFor(node.type, name);
    const sameName = setters.get(key) ?? { active: 0 };
    if (node.mode !== 2 && node.mode !== 4) {
      sameName.active++;
      sameName.firstActive ??= node;
    }
    setters.set(key, sameName);
    settersByScope.set(scope, setters);
  }
  // Match the extension's graph/ancestor visibility, but keep the converter's
  // requirement for an unambiguous active value within the matching graph.
  const findSetters = (node: UiNode, type: string, name: string) => {
    const key = keyFor(type, name);
    let scope: UiCanvasScope | undefined = scopes.get(node) ?? rootScope;
    for (; scope; scope = scope.parent) {
      const match = settersByScope.get(scope)?.get(key);
      if (match) return match;
    }
  };
  type Route = { result?: ResolvedOrigin | null };
  const routes = new Map<number, Map<SocketType, Route>>();
  // A normal canvas uses about one route per physical cable. Reject pathological
  // products of long virtual paths and many different demands rather than
  // dropping a route or allowing unbounded work on a single import.
  const maxRoutes = 250_000;
  let routeCount = 0;
  return (node: UiNode, inputSlot: number): ResolvedOrigin | null => {
    let link = canvasLinkForInput(node, inputSlot, linkMap);
    const visited = new Set<Route>();
    let demand: SocketType;
    let result: ResolvedOrigin | null = null;
    while (link) {
      const { id: linkId, originNodeId, originSlot, targetNodeId, targetSlot, type } = link;
      const targetType = demand ?? nodeMap.get(targetNodeId)?.inputs?.[targetSlot]?.type ?? type;
      const byDemand = routes.get(linkId) ?? new Map<SocketType, Route>();
      let route = byDemand.get(targetType);
      if (!route) {
        if (++routeCount > maxRoutes)
          throw Error("Canvas virtual routing exceeds its resolution limit. Export Workflow (API) from ComfyUI instead.");
        route = {};
        byDemand.set(targetType, route);
        routes.set(linkId, byDemand);
      }
      if (route.result !== undefined) {
        result = route.result;
        break;
      }
      if (visited.has(route))
        throw Error(`Canvas link ${linkId} contains a virtual cycle. Correct the connections and export the workflow again.`);
      visited.add(route);

      const originNode = nodeMap.get(originNodeId);
      if (!originNode)
        throw Error(`Canvas link ${linkId} refers to missing node ${originNodeId}. Export Workflow (API) from ComfyUI to resolve the graph.`);
      if (originNode.mode === 2) break;

      // Match the frontend's bypass preference: same index, then exact target
      // type, then a compatible socket. An unplugged match supplies no value.
      if (originNode.mode === 4) {
        const outputType = originNode.outputs?.[originSlot]?.type;
        const inputs = originNode.inputs || [];
        const opposite = inputs[originSlot];
        const compatible = (input: (typeof inputs)[number]) =>
          socketTypesMatch(input.type, outputType) && socketTypesMatch(input.type, targetType);
        const passIn = targetType === "*" || targetType === ""
          ? opposite ?? inputs[0]
          : opposite && compatible(opposite)
            ? opposite
            : inputs.find(i => i.type === targetType) ?? inputs.find(compatible);
        link = passIn ? canvasLinkForInput(originNode, inputs.indexOf(passIn), linkMap) : undefined;
        // Bypass selects a real input; the next hop starts with that input's
        // type. Transparent virtual hops, by contrast, forward our demand.
        demand = undefined;
        continue;
      }

      if (originNode.type === "PrimitiveNode") {
        const widgets = originNode.widgets_values;
        if (Array.isArray(widgets) && widgets.length) {
          result = { kind: "literal", literalValue: widgets[0] };
        } else if (workflowObject(widgets) && Object.hasOwn(widgets, "value")) {
          result = { kind: "literal", literalValue: widgets.value };
        } else if (workflowObject(widgets) && Object.keys(widgets).length === 1) {
          result = { kind: "literal", literalValue: Object.values(widgets)[0] };
        } else {
          throw Error(`Cannot resolve PrimitiveNode ${originNode.id}. Export Workflow (API) from ComfyUI to resolve the widget.`);
        }
        break;
      }

      if (originNode.type === "Reroute" || originNode.type === "Reroute (rgthree)") {
        link = canvasLinkForInput(originNode, 0, linkMap);
        demand = targetType;
        continue;
      }

      const setterType = specificSetter(originNode.type);
      if (setterType) {
        const varName = virtualVariableName(originNode);
        const setters = findSetters(originNode, setterType, varName);
        if (setters?.active === 0)
          throw Error(`Workflow node ${originNode.id} (${originNode.type}): nearest setter "${varName}" is inactive. Check the source in ComfyUI and export Workflow (API).`);
        if (setters?.active !== 1 || !setters.firstActive)
          throw Error(`Workflow node ${originNode.id} (${originNode.type}): "${varName}" has ${setters?.active ?? 0} active setters in the nearest visible scope. Export Workflow (API) from ComfyUI to resolve virtual links.`);
        const setter = setters.firstActive;
        demand = targetType;
        link = canvasLinkForInput(setter, 0, linkMap);
        if (!link)
          throw Error(`Workflow node ${originNode.id} (${originNode.type}): setter "${varName}" has no linked value. Check the source in ComfyUI and export Workflow (API).`);
        continue;
      }

      result = { kind: "link", nodeId: originNodeId, slotIndex: originSlot };
      break;
    }

    for (const route of visited) route.result = result;
    return result;
  };
}

export function isNonExecutableUiNodeType(nodeType: string): boolean {
  return VIRTUAL_NON_EXEC_TYPES.has(nodeType);
}

/** An execution-graph edge, not an arbitrary array or a coercible slot. */
export function isApiLink(value: unknown): value is [sourceNodeId: string, sourceSlot: number] {
  return Array.isArray(value) && value.length === 2 &&
    typeof value[0] === "string" && value[0].length > 0 &&
    Number.isSafeInteger(value[1]) && value[1] >= 0;
}

/** Return one actual back edge, not a downstream node blocked by a cycle.
 * Separate link syntax/scope checks report dangling inputs. Use an explicit
 * stack so valid long dependency chains do not use the JS recursion limit. */
export function findApiWorkflowCycle(graph: Record<string, { inputs: Record<string, unknown> }>) {
  const done = new Set<string>(), active = new Set<string>();
  const frames: Array<{ id: string; inputs: Iterator<[string, unknown]> }> = [];
  const visit = (id: string) => {
    active.add(id);
    frames.push({ id, inputs: Object.entries(graph[id].inputs).values() });
  };
  for (const root of Object.keys(graph)) {
    if (done.has(root)) continue;
    visit(root);
    while (frames.length) {
      const { id, inputs } = frames.at(-1)!;
      const next = inputs.next();
      if (next.done) {
        done.add(id);
        active.delete(id);
        frames.pop();
        continue;
      }
      const [inputName, value] = next.value;
      if (!isApiLink(value) || !Object.hasOwn(graph, value[0])) continue;
      if (active.has(value[0])) return { nodeId: id, inputName };
      if (!done.has(value[0])) visit(value[0]);
    }
  }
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
      if (isApiLink(val)) {
        const refId = val[0];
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
