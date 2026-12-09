import { createHash } from "node:crypto";

export const TEXT_OUTPUT_LIMITS = Object.freeze({ maxUnits: 8192, maxNodes: 20, chunkUnits: 2048 });
export type TextOutputCompleteness = "complete" | "truncated" | "unknown_legacy";

export interface CapturedTextOutput {
  text: string;
  completeness: "complete" | "truncated";
  /** Exact original UTF-16 size when known; omitted after an early stop. */
  sourceUnits?: number;
}

/** Historical records can lack completeness. Optional titles/dates remain private to the caller. */
export interface StoredTextOutput {
  nodeId: string;
  text: string;
  completeness?: TextOutputCompleteness;
  sourceUnits?: number;
  /** WS and terminal history disagreed about the value; the retained one is not a consensus. */
  conflictingSnapshot?: true;
}

export interface TextOutputNode {
  nodeId: string;
  storedUnits: number;
  completeness: TextOutputCompleteness;
  sourceUnits?: number;
  conflictingSnapshot?: true;
  revision: string;
}

export type TextOutputChunkResult =
  | ({ ok: true; offset: number; text: string; nextOffset?: number } & TextOutputNode)
  | { ok: false; code: "NOT_FOUND" }
  | { ok: false; code: "STALE_REVISION" | "INVALID_OFFSET"; revision: string; storedUnits: number; validOffset?: number };

const isHigh = (unit: number) => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff;
const insidePair = (text: string, offset: number) =>
  offset > 0 && offset < text.length && isHigh(text.charCodeAt(offset - 1)) && isLow(text.charCodeAt(offset));
const cutAt = (text: string, offset: number) => insidePair(text, offset) ? offset - 1 : offset;
/** Legacy scoped jobs can have longer or dotted IDs; never rewrite a lookup ID. */
export const isTextOutputNodeId = (id: unknown): id is string =>
  typeof id === "string" && /^[A-Za-z0-9._:-]{1,240}$/.test(id) &&
  ![".", "..", "__proto__", "prototype", "constructor"].includes(id);

/**
 * Capture a plain text value or a line array. Never stringify other types.
 * When over budget, stop at the retained prefix instead of visiting the rest of
 * the array to compute a length. Non-string members encountered before the cut
 * make the result unusable, rather than inserting coercion artifacts.
 */
export function captureTextOutput(raw: unknown, options: { sourceTruncated?: boolean } = {}): CapturedTextOutput | undefined {
  const cap = TEXT_OUTPUT_LIMITS.maxUnits;
  const sourceTruncated = options.sourceTruncated === true;
  if (typeof raw === "string") {
    let end = cutAt(raw, Math.min(raw.length, cap));
    if (sourceTruncated && isHigh(raw.charCodeAt(end - 1))) end--;
    const truncated = sourceTruncated || end < raw.length;
    return {
      text: end === raw.length ? raw : raw.slice(0, end),
      completeness: truncated ? "truncated" : "complete",
      ...(sourceTruncated ? {} : { sourceUnits: raw.length }),
    };
  }
  if (!Array.isArray(raw)) return undefined;
  const result: string[] = [];
  let used = 0;
  const truncated = (): CapturedTextOutput => {
    const text = result.join("");
    return { text: sourceTruncated && isHigh(text.charCodeAt(text.length - 1)) ? text.slice(0, -1) : text, completeness: "truncated" };
  };
  const count = raw.length;
  for (let i = 0; i < count; i++) {
    if (i) {
      if (used === cap) return truncated();
      result.push("\n");
      used++;
    }
    const piece: unknown = raw[i];
    if (typeof piece !== "string") return undefined;
    const rest = cap - used;
    if (piece.length > rest) {
      const end = cutAt(piece, rest);
      if (end) result.push(piece.slice(0, end));
      return truncated();
    }
    if (piece) result.push(piece);
    used += piece.length;
  }
  if (sourceTruncated) return truncated();
  return { text: result.join(""), completeness: "complete", sourceUnits: used };
}

function boundedRecord(jobId: string, entry: StoredTextOutput | undefined) {
  if (!entry || !isTextOutputNodeId(entry.nodeId) || typeof entry.text !== "string") return undefined;
  const retained = entry.text;
  let end = cutAt(retained, Math.min(retained.length, TEXT_OUTPUT_LIMITS.maxUnits));
  // The old fixed .slice() was allowed to leave half a surrogate pair at the cap.
  // Conservatively hide that dangling half from legacy readers.
  if (entry.completeness !== "complete" && entry.completeness !== "truncated" &&
      end === TEXT_OUTPUT_LIMITS.maxUnits && isHigh(retained.charCodeAt(end - 1))) end--;
  const text = end === retained.length ? retained : retained.slice(0, end);
  const suppliedUnits = entry.sourceUnits;
  const sourceUnits = typeof suppliedUnits === "number" && Number.isSafeInteger(suppliedUnits) && suppliedUnits >= retained.length
    ? suppliedUnits : undefined;
  const conflictingSnapshot = entry.conflictingSnapshot === true;
  const completeness: TextOutputCompleteness =
    entry.completeness === "truncated" || retained.length > TEXT_OUTPUT_LIMITS.maxUnits ||
      (sourceUnits !== undefined && sourceUnits > retained.length)
      ? "truncated" : entry.completeness === "complete" ? "complete" : "unknown_legacy";
  const revision = createHash("sha256")
    .update(JSON.stringify(["agy-text-node/v1", jobId, entry.nodeId, text, retained.length, completeness, sourceUnits ?? null, conflictingSnapshot]))
    .digest("hex");
  const node: TextOutputNode = {
    nodeId: entry.nodeId, storedUnits: text.length, completeness, revision,
    ...(sourceUnits !== undefined ? { sourceUnits } : {}),
    ...(conflictingSnapshot ? { conflictingSnapshot: true } : {}),
  };
  return { node, text };
}

/** Enumerate at most the persisted cap; neither task status nor user labels are read. */
export function listTextOutputNodes(jobId: string, entries?: readonly StoredTextOutput[] | null): TextOutputNode[] {
  if (!Array.isArray(entries)) return [];
  const nodes: TextOutputNode[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < Math.min(entries.length, TEXT_OUTPUT_LIMITS.maxNodes); i++) {
    const bounded = boundedRecord(jobId, entries[i]);
    if (!bounded || seen.has(bounded.node.nodeId)) continue;
    seen.add(bounded.node.nodeId);
    nodes.push(bounded.node);
  }
  return nodes;
}

/** A catalogue can include the caller's separate node-loss evidence in its continuity token. */
export function textOutputCatalogRevision(jobId: string, nodes: readonly TextOutputNode[], nodeLossEvidence?: boolean | number | string): string {
  return createHash("sha256").update(JSON.stringify([
    "agy-text-catalog/v1", jobId, nodes.slice(0, TEXT_OUTPUT_LIMITS.maxNodes).map(node => node.revision), nodeLossEvidence ?? null,
  ])).digest("hex");
}

/** Run only after the caller has resolved the exact job and authorized access. */
export function readTextOutputChunk(
  jobId: string,
  entries: readonly StoredTextOutput[] | null | undefined,
  nodeId: string,
  options: { offset?: number; limit?: number; expectedRevision?: string } = {},
): TextOutputChunkResult {
  if (!isTextOutputNodeId(nodeId) || !Array.isArray(entries)) return { ok: false, code: "NOT_FOUND" };
  let record: ReturnType<typeof boundedRecord>;
  for (let i = 0; i < Math.min(entries.length, TEXT_OUTPUT_LIMITS.maxNodes); i++) {
    if (entries[i]?.nodeId !== nodeId) continue;
    record = boundedRecord(jobId, entries[i]);
    if (record) break;
  }
  if (!record) return { ok: false, code: "NOT_FOUND" };
  const { node, text } = record;
  const { revision, storedUnits } = node;
  if (options.expectedRevision !== undefined && options.expectedRevision !== revision)
    return { ok: false, code: "STALE_REVISION", revision, storedUnits };
  const offset = options.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > storedUnits || insidePair(text, offset)) {
    const validOffset = Number.isSafeInteger(offset) ? cutAt(text, Math.max(0, Math.min(offset, storedUnits))) : 0;
    return { ok: false, code: "INVALID_OFFSET", revision, storedUnits, validOffset };
  }
  // Two units is the smallest viable chunk when the next character is astral.
  const limit = Number.isSafeInteger(options.limit)
    ? Math.max(2, Math.min(options.limit!, TEXT_OUTPUT_LIMITS.chunkUnits)) : TEXT_OUTPUT_LIMITS.chunkUnits;
  const end = cutAt(text, Math.min(offset + limit, storedUnits));
  return { ok: true, ...node, offset, text: text.slice(offset, end), ...(end < storedUnits ? { nextOffset: end } : {}) };
}
