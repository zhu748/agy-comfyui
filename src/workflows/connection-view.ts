import { createHash } from "node:crypto";
import { LOCAL_NODE_CLASSES, nodeTrustMetadata, normalizeWorkflow } from "../scoped/library/graph.js";
import { isApiLink } from "./graph.js";

export const WORKFLOW_CONNECTION_LIMITS = Object.freeze({
  nodes: 1024, inputs: 50_000, portsPerNode: 256, outputSlots: 128, candidates: 4096, page: 24, identifierBytes: 160,
});

const types = new Set([
  "MODEL", "CLIP", "VAE", "CLIP_VISION", "CLIP_VISION_OUTPUT", "CONDITIONING",
  "LATENT", "IMAGE", "MASK", "SAMPLER", "SIGMAS", "NOISE", "GUIDER", "CONTROL_NET",
  "STYLE_MODEL", "UPSCALE_MODEL", "VIDEO", "AUDIO", "GLIGEN", "STRING", "INT", "FLOAT", "BOOLEAN",
]);
const scalars = new Set(["STRING", "INT", "FLOAT", "BOOLEAN"]);
const pathSockets = new Set(["filename_prefix", "ckpt_name", "unet_name", "diffusion_model", "vae_name", "lora_name", "clip_name", "clip_name1", "clip_name2", "clip_name3", "control_net_name", "model_name", "style_model_name", "gligen_name"]);

export interface WorkflowConnectionRequest {
  nodeId: string;
  inputName?: string;
  offset?: number;
  limit?: number;
}

type InputDeclaration = "concrete" | "literal_only" | "not_declared" | "unknown_catalog" | "unknown_node_policy" | "unknown_socket";
type CurrentInput = { state: "missing" | "literal" | "invalid_link" | "unknown" } |
  { state: "linked"; sourceNodeId: string; sourceSlot: number };
export interface WorkflowInputPort {
  inputName: string;
  current: CurrentInput;
  declaration: InputDeclaration;
  required?: boolean;
  declaredType?: string;
}
export interface WorkflowSourceSlot { nodeId: string; slot: number; type: string }
export interface WorkflowConnectionProjection {
  kind: "inputs" | "sources";
  nodeId?: string;
  targetPresent: boolean;
  target?: WorkflowInputPort;
  catalogState: "available" | "unavailable";
  graphState: "analyzed" | "malformed" | "scan_limited";
  existingCycle?: true;
  incomplete?: true;
  unclassifiedSources?: number;
  unclassifiedSlots?: number;
  total: number;
  offset: number;
  limit: number;
  nextOffset?: number;
  evidenceRevision: string;
  items: (WorkflowInputPort | WorkflowSourceSlot)[];
}

type Row = Record<string, unknown>;
interface GraphNode { id: string; classType: string; inputs: Row }
interface GraphScan {
  nodes: Map<string, GraphNode>;
  children: Map<string, Set<string>>;
  cycleDependent: Set<string>;
  state: WorkflowConnectionProjection["graphState"];
}
const reserved = new Set(["__proto__", "prototype", "constructor"]);
const record = (x: unknown): x is Row => x !== null && typeof x === "object" &&
  (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);
const own = (row: unknown, key: string): unknown => record(row) && Object.hasOwn(row, key) ? row[key] : undefined;
export const isConnectionNodeId = (x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9_:-]{1,96}$/.test(x) && !reserved.has(x);
export const isConnectionInputName = (x: unknown): x is string => typeof x === "string" && x.length <= WORKFLOW_CONNECTION_LIMITS.identifierBytes &&
  !reserved.has(x) && /^[\p{L}\p{N}_][\p{L}\p{N}_ .:-]*$/u.test(x) && Buffer.byteLength(x) <= WORKFLOW_CONNECTION_LIMITS.identifierBytes;
const edge = (x: unknown): x is [string, number] =>
  isApiLink(x) && isConnectionNodeId(x[0]);

function readNode(id: string, value: unknown): GraphNode | undefined {
  const classType = own(value, "class_type"), inputs = own(value, "inputs");
  if (isConnectionNodeId(id) && typeof classType === "string" && classType.length > 0 && classType.length <= 160 && record(inputs))
    return { id, classType, inputs };
}

function scanGraph(raw: unknown): GraphScan {
  const nodes = new Map<string, GraphNode>(), children = new Map<string, Set<string>>();
  const cycleDependent = new Set<string>();
  const result: GraphScan = { nodes, children, cycleDependent, state: "analyzed" };
  if (!record(raw)) return { ...result, state: "malformed" };
  let count = 0;
  for (const id in raw) {
    if (!Object.hasOwn(raw, id)) continue;
    if (++count > WORKFLOW_CONNECTION_LIMITS.nodes) return { ...result, state: "scan_limited" };
    const node = readNode(id, raw[id]);
    if (!node) return { ...result, state: "malformed" };
    nodes.set(id, node);
    children.set(id, new Set());
  }
  const degrees = new Map<string, number>();
  let inputCount = 0;
  for (const [id, node] of nodes) {
    let perNode = 0, degree = 0;
    for (const key in node.inputs) {
      if (!Object.hasOwn(node.inputs, key)) continue;
      if (++inputCount > WORKFLOW_CONNECTION_LIMITS.inputs || ++perNode > WORKFLOW_CONNECTION_LIMITS.portsPerNode)
        return { ...result, state: "scan_limited" };
      const value = node.inputs[key];
      if (!Array.isArray(value)) continue;
      if (!edge(value)) return { ...result, state: "malformed" };
      const downstream = children.get(value[0]);
      if (!downstream) return { ...result, state: "malformed" };
      if (!downstream.has(id)) {
        downstream.add(id);
        degree++;
      }
    }
    degrees.set(id, degree);
  }
  const ready = [...nodes.keys()].filter(id => degrees.get(id) === 0);
  for (let i = 0; i < ready.length; i++) {
    for (const consumer of children.get(ready[i]) ?? []) {
      const degree = (degrees.get(consumer) ?? 0) - 1;
      degrees.set(consumer, degree);
      if (degree === 0) ready.push(consumer);
    }
  }
  for (const [id, degree] of degrees) if (degree > 0) cycleDependent.add(id);
  return result;
}

function descendants(graph: GraphScan, root: string) {
  const seen = new Set([root]), pending = [root];
  while (pending.length) {
    for (const id of graph.children.get(pending.pop()!) ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(id);
    }
  }
  return seen;
}

function liveDef(catalog: unknown, node: GraphNode) {
  const definition = own(catalog, node.classType);
  return record(definition) ? definition : undefined;
}

function reviewed(node: GraphNode, def: Row) {
  if (!LOCAL_NODE_CLASSES.has(node.classType)) return false;
  const moduleName = own(def, "python_module");
  if (typeof moduleName === "string" && moduleName.length > 256) return false;
  const trust = nodeTrustMetadata(def);
  return !trust.cloud && !trust.custom;
}

function inputDeclaration(def: Row | undefined, inputName: string) {
  const input = own(def, "input");
  for (const section of ["required", "optional"] as const) {
    const group = own(input, section);
    if (record(group) && Object.hasOwn(group, inputName)) return { spec: group[inputName], required: section === "required" };
  }
}

function currentInput(raw: unknown, node: GraphNode, inputName: string, catalog: unknown): CurrentInput {
  if (!Object.hasOwn(node.inputs, inputName)) return { state: "missing" };
  const value = node.inputs[inputName];
  if (!Array.isArray(value)) {
    if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") return { state: "literal" };
    return { state: "unknown" };
  }
  if (!edge(value)) return { state: "invalid_link" };
  const source = readNode(value[0], own(raw, value[0]));
  if (!source) return { state: "invalid_link" };
  const outputs = own(liveDef(catalog, source), "output");
  if (Array.isArray(outputs) && value[1] >= outputs.length) return { state: "invalid_link" };
  return { state: "linked", sourceNodeId: value[0], sourceSlot: value[1] };
}

function describePort(raw: unknown, node: GraphNode, inputName: string, catalog: unknown): WorkflowInputPort {
  const current = currentInput(raw, node, inputName, catalog);
  const result = { inputName, current };
  const def = liveDef(catalog, node);
  if (!def) return { ...result, declaration: "unknown_catalog" };
  const field = inputDeclaration(def, inputName);
  if (!field) return { ...result, declaration: "not_declared" };
  const { required, spec } = field;
  if (!reviewed(node, def)) return { ...result, required, declaration: "unknown_node_policy" };
  if (pathSockets.has(inputName) ||
      (node.classType === "LoadVideo" && (inputName === "file" || inputName === "video")) ||
      (node.classType === "LoadAudio" && inputName === "audio") ||
      ((node.classType === "LoadImage" || node.classType === "LoadImageMask") && inputName === "image"))
    return { ...result, required, declaration: "literal_only" };
  const type: unknown = Array.isArray(spec) ? spec[0] : undefined;
  const meta: unknown = Array.isArray(spec) ? spec[1] : undefined;
  if (typeof type !== "string" || !types.has(type) || own(def, "is_input_list") === true || own(def, "input_is_list") === true ||
      ["is_list", "isList", "input_is_list", "rawLink", "lazy"].some(flag => own(meta, flag) === true))
    return { ...result, required, declaration: "unknown_socket" };
  if (scalars.has(type) && current.state !== "linked" && own(meta, "forceInput") !== true && own(meta, "defaultInput") !== true)
    return { ...result, required, declaredType: type, declaration: "literal_only" };
  return { ...result, required, declaredType: type, declaration: "concrete" };
}

/** A declared, fixed socket suggestion, not proof that custom validation,
 * policy, media files, or the resulting workflow allows execution. */
function connectionEvidence(
  apiPrompt: unknown, request: WorkflowConnectionRequest, catalog?: unknown,
): { page: WorkflowConnectionProjection; allItems: (WorkflowInputPort | WorkflowSourceSlot)[] } {
  const limits = WORKFLOW_CONNECTION_LIMITS;
  const kind = request.inputName === undefined ? "inputs" : "sources";
  const id = isConnectionNodeId(request.nodeId) ? request.nodeId : undefined;
  const node = id ? readNode(id, own(apiPrompt, id)) : undefined;
  const graph = scanGraph(apiPrompt);
  let catalogState: WorkflowConnectionProjection["catalogState"] = "unavailable";
  if (record(catalog)) for (const key in catalog) {
    if (Object.hasOwn(catalog, key)) { catalogState = "available"; break; }
  }
  const items: (WorkflowInputPort | WorkflowSourceSlot)[] = [];
  let target: WorkflowInputPort | undefined, incomplete = graph.state !== "analyzed";
  let unclassifiedSources = 0, unclassifiedSlots = 0;

  if (node && kind === "inputs") {
    const names = new Set<string>();
    const include = (input: unknown) => {
      if (!record(input)) return;
      let scanned = 0;
      for (const name in input) {
        if (!Object.hasOwn(input, name)) continue;
        if (++scanned > limits.portsPerNode) { incomplete = true; break; }
        if (!isConnectionInputName(name)) { incomplete = true; continue; }
        if (names.has(name)) continue;
        if (names.size >= limits.portsPerNode) { incomplete = true; break; }
        names.add(name);
      }
    };
    include(node.inputs);
    const input = own(liveDef(catalog, node), "input");
    include(own(input, "required"));
    include(own(input, "optional"));
    for (const name of names) items.push(describePort(apiPrompt, node, name, catalog));
  } else if (node && isConnectionInputName(request.inputName)) {
    target = describePort(apiPrompt, node, request.inputName, catalog);
    if (target.declaration === "concrete" && graph.state === "analyzed") {
      const forbidden = descendants(graph, node.id);
      sources: for (const [sourceId, source] of graph.nodes) {
        if (forbidden.has(sourceId) || graph.cycleDependent.has(sourceId)) continue;
        const def = liveDef(catalog, source);
        if (!def || !reviewed(source, def)) { unclassifiedSources++; continue; }
        const outputs = own(def, "output"), isList = own(def, "output_is_list");
        if (!Array.isArray(outputs) || !Array.isArray(isList)) { unclassifiedSources++; continue; }
        if (outputs.length > limits.outputSlots) incomplete = true;
        for (let slot = 0; slot < Math.min(outputs.length, limits.outputSlots); slot++) {
          const type: unknown = outputs[slot];
          if (isList[slot] !== false || typeof type !== "string" || !types.has(type)) { unclassifiedSlots++; continue; }
          if (type !== target.declaredType) continue;
          if (items.length >= limits.candidates) { incomplete = true; break sources; }
          items.push({ nodeId: sourceId, slot, type: target.declaredType! });
        }
      }
    }
  }

  const stable = {
    kind, ...(id ? { nodeId: id } : {}), targetPresent: !!node, ...(target ? { target } : {}),
    catalogState, graphState: graph.state, ...(graph.cycleDependent.size ? { existingCycle: true as const } : {}),
    ...(incomplete ? { incomplete: true as const } : {}),
    ...(unclassifiedSources ? { unclassifiedSources } : {}),
    ...(unclassifiedSlots ? { unclassifiedSlots } : {}),
  } as const;
  const evidenceRevision = createHash("sha256").update(JSON.stringify([stable, items])).digest("hex");
  const offset = Number.isSafeInteger(request.offset) ? Math.max(0, request.offset!) : 0;
  const limit = Number.isSafeInteger(request.limit) ? Math.max(1, Math.min(request.limit!, limits.page)) : limits.page;
  const page = items.slice(offset, offset + limit);
  const end = offset + page.length;
  return {
    page: { ...stable, total: items.length, offset, limit, evidenceRevision, items: page, ...(end < items.length ? { nextOffset: end } : {}) },
    allItems: items,
  };
}

export function projectWorkflowConnections(
  apiPrompt: unknown, request: WorkflowConnectionRequest, catalog?: unknown,
): WorkflowConnectionProjection {
  return connectionEvidence(apiPrompt, request, catalog).page;
}

export interface WorkflowConnectionViewRequest extends Omit<WorkflowConnectionRequest, "nodeId"> {
  targetNodeId: string;
  expectedRevision?: string;
  /** Caller-owned scope tied to the selected saved template and live endpoint. */
  revisionScope?: string;
}

function viewRevision(revisionScope: string | undefined, evidenceRevision: string) {
  return createHash("sha256").update(JSON.stringify(["workflow-connection-view/v1", revisionScope ?? null, evidenceRevision])).digest("hex");
}

export function workflowConnectionView(apiPrompt: unknown, catalog: unknown, request: WorkflowConnectionViewRequest) {
  const { targetNodeId, inputName, expectedRevision, revisionScope } = request;
  if (!isConnectionNodeId(targetNodeId) || (inputName !== undefined && !isConnectionInputName(inputName)))
    return { ok: false as const, code: "INVALID_TARGET" as const };
  if (!readNode(targetNodeId, own(apiPrompt, targetNodeId)))
    return { ok: false as const, code: "TARGET_NOT_FOUND" as const };
  const { evidenceRevision, nodeId: _id, ...projection } = projectWorkflowConnections(apiPrompt, { ...request, nodeId: targetNodeId }, catalog);
  const revision = viewRevision(revisionScope, evidenceRevision);
  if (expectedRevision !== undefined && expectedRevision !== revision)
    return { ok: false as const, code: "STALE_REVISION" as const, revision };
  return { ok: true as const, ...projection, targetNodeId, revision };
}

export interface WorkflowEdgeVariantRequest {
  targetNodeId: string;
  inputName: string;
  sourceNodeId: string;
  sourceSlot: number;
  expectedRevision: string;
  revisionScope?: string;
}

type EdgeVariantFailure =
  | "INVALID_REQUEST" | "TARGET_NOT_FOUND" | "CATALOG_UNAVAILABLE" | "STALE_REVISION"
  | "GRAPH_UNSUPPORTED" | "CANDIDATE_UNVERIFIED" | "EDGE_UNCHANGED" | "VARIANT_UNSUPPORTED";
const failEdge = (code: EdgeVariantFailure) => ({ ok: false as const, code });

/**
 * Internal preparation only. Keep proposedGraph private: it still contains the
 * template's input values. The caller may validate it with the same native
 * read-only policy used for saved workflows, but never submit or write it here.
 */
export function prepareWorkflowEdgeVariant(apiPrompt: unknown, catalog: unknown, request: WorkflowEdgeVariantRequest) {
  const { targetNodeId, inputName, sourceNodeId, sourceSlot, expectedRevision, revisionScope } = request;
  if (!isConnectionNodeId(targetNodeId) || !isConnectionInputName(inputName) || !isConnectionNodeId(sourceNodeId) ||
      !Number.isSafeInteger(sourceSlot) || sourceSlot < 0 ||
      typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision))
    return failEdge("INVALID_REQUEST");
  const rawTarget = own(apiPrompt, targetNodeId);
  const targetNode = readNode(targetNodeId, rawTarget);
  if (!targetNode || !record(apiPrompt) || !record(rawTarget)) return failEdge("TARGET_NOT_FOUND");
  const { page, allItems } = connectionEvidence(apiPrompt, { nodeId: targetNodeId, inputName }, catalog);
  if (page.catalogState !== "available") return failEdge("CATALOG_UNAVAILABLE");
  const revision = viewRevision(revisionScope, page.evidenceRevision);
  if (revision !== expectedRevision) return failEdge("STALE_REVISION");
  if (page.graphState !== "analyzed") return failEdge("GRAPH_UNSUPPORTED");
  const candidate = allItems.find((item): item is WorkflowSourceSlot =>
    "nodeId" in item && item.nodeId === sourceNodeId && item.slot === sourceSlot);
  if (!candidate || !page.target || page.target.declaration !== "concrete") return failEdge("CANDIDATE_UNVERIFIED");
  const before = page.target.current;
  if (before.state === "linked" && before.sourceNodeId === sourceNodeId && before.sourceSlot === sourceSlot)
    return failEdge("EDGE_UNCHANGED");

  // Only build the one replacement for a source in the same bounded evidence
  // set as the R11 cursor, including eligible candidates on later pages.
  const replaced = { ...apiPrompt, [targetNodeId]: {
    ...rawTarget, inputs: { ...targetNode.inputs, [inputName]: [sourceNodeId, sourceSlot] },
  } };
  try {
    const projected = scanGraph(normalizeWorkflow(replaced));
    if (projected.state !== "analyzed" || projected.cycleDependent.size) return failEdge("VARIANT_UNSUPPORTED");
    // Retain the exact original graph metadata/inputs in the private copy; the
    // normalization above is evidence, not a second transformation.
    const proposedGraph = structuredClone(replaced);
    return { ok: true as const, proposedGraph, baselineHasCycle: page.existingCycle === true, edge: {
      targetNodeId, inputName, before, after: { state: "linked" as const, sourceNodeId, sourceSlot },
      declaredType: candidate.type, revision,
    } };
  } catch {
    return failEdge("VARIANT_UNSUPPORTED");
  }
}
