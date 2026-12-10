import { createHash, createHmac } from "node:crypto";
import type { WorkflowParamSpec, WorkflowRecord } from "../shared/types.js";
import type { planLoadArea } from "./workflow-load-area.js";

export const planRevisionPattern = /^[a-f0-9]{64}$/;

export type DispatchOptions = { front?: boolean; managedBatch?: boolean; startPaused?: boolean };

export function dispatchOptions(args: DispatchOptions) {
  return { front: !!args.front, managedBatch: !!(args.managedBatch || args.startPaused), startPaused: !!args.startPaused };
}

export type PlanOptions = DispatchOptions & {
  params?: Record<string, unknown>;
  paramOverrides?: Record<string, unknown>[];
  batchCount?: number;
  outputNodes?: string[];
  seedStrategy?: "fixed" | "increment" | "random";
  seedKey?: string;
};

export function planNodeClasses(graphs: ReadonlyArray<Record<string, any> | undefined>): string[] {
  const classes = new Set<string>();
  for (const graph of graphs) {
    for (const node of Object.values(graph ?? {})) classes.add(node.class_type);
  }
  return [...classes].sort();
}

export function planCatalogStamp(classes: readonly string[], catalog: Record<string, unknown>) {
  const hash = createHash("sha256");
  for (const name of classes)
    hash.update(JSON.stringify([name, Object.hasOwn(catalog, name) ? catalog[name] : null])).update("\n");
  return hash.digest("hex");
}

const entries = (record: Record<string, unknown> = {}) =>
  Object.keys(record).sort().map(key => [key, record[key]]);

/** Binds the request and the graph it is interpreted against. Device-generated
 * input filenames and random seeds are resolved at execution time. */
export function workflowPlanRevision(
  key: Buffer, selection: { endpoint: string; serial: number; contextId: string },
  base: Record<string, unknown>, saved: Pick<WorkflowRecord, "id" | "updatedAt"> | undefined,
  specs: readonly WorkflowParamSpec[], args: PlanOptions, media: ReturnType<typeof planLoadArea>,
  catalogStamp: string,
) {
  const request = [
    entries(args.params), args.paramOverrides?.map(entries) ?? null,
    args.paramOverrides?.length ?? args.batchCount ?? 1, args.outputNodes ?? null,
    args.seedStrategy ?? null, args.seedKey ?? null, dispatchOptions(args),
  ];
  const aliases = specs.map(spec => [
    spec.key, spec.kind, spec.nodeId, spec.nodeType, spec.inputName, spec.valueType, spec.loadAreaSlot,
  ]);
  const sources = media.items.map(({ key, value, file }) => [key, value, file?.path, file?.stamp] as const);
  sources.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return createHmac("sha256", key).update(JSON.stringify([
    "workflow-plan/v1", [selection.endpoint, selection.serial, selection.contextId],
    saved ? [saved.id, saved.updatedAt] : null, base, aliases, request, sources, catalogStamp,
  ])).digest("hex");
}
