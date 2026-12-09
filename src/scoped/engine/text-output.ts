/** Legacy text is intentionally absent from ordinary scoped Job responses. */
import { captureTextOutput, isTextOutputNodeId, TEXT_OUTPUT_LIMITS, type StoredTextOutput } from '../../shared/text-output.js';
import { isObj } from './transport.js';

export interface ScopedTextArchive {
  version: 1;
  evidence: 'retained_partial' | 'authoritative_terminal_history';
  overflow: boolean;
  entries: StoredTextOutput[];
}

// JSON control-character escaping is the worst case: six bytes per UTF-16
// unit, plus per-node metadata. Do not use the generic per-job file cap.
export const SCOPED_TEXT_RECORD_LIMIT =
  TEXT_OUTPUT_LIMITS.maxNodes * (TEXT_OUTPUT_LIMITS.maxUnits * 6 + 1024) + 1024;

export function parseScopedTextArchive(v: unknown): ScopedTextArchive | undefined {
  if (!isObj(v) || v.version !== 1 || (v.evidence !== 'retained_partial' && v.evidence !== 'authoritative_terminal_history') ||
    typeof v.overflow !== 'boolean' || !Array.isArray(v.entries) || v.entries.length > TEXT_OUTPUT_LIMITS.maxNodes)
    return;
  const seen = new Set<string>();
  for (const e of v.entries) {
    if (!isObj(e) || !isTextOutputNodeId(e.nodeId) || seen.has(e.nodeId) || typeof e.text !== 'string' || e.text.length > TEXT_OUTPUT_LIMITS.maxUnits ||
      (e.completeness !== 'complete' && e.completeness !== 'truncated') ||
      (e.sourceUnits !== undefined && (!Number.isSafeInteger(e.sourceUnits) || e.sourceUnits < e.text.length ||
        (e.completeness === 'complete' && e.sourceUnits !== e.text.length))))
      return;
    seen.add(e.nodeId);
  }
  return v as ScopedTextArchive;
}

function capture(nodeId: string, ui: unknown): StoredTextOutput | undefined {
  if (!isTextOutputNodeId(nodeId) || !isObj(ui) || !Object.hasOwn(ui, 'text')) return;
  const text = captureTextOutput(ui.text);
  if (text) return { nodeId, ...text };
}

export function addScopedTextOutput(
  old: ScopedTextArchive | undefined,
  nodeId: string,
  ui: unknown,
): ScopedTextArchive | undefined {
  if (old?.evidence === 'authoritative_terminal_history') return old;
  const entry = capture(nodeId, ui);
  if (!entry) return old;
  const entries = [...(old?.entries ?? [])], slot = entries.findIndex(e => e.nodeId === nodeId);
  if (slot !== -1) {
    const existing = entries[slot];
    if (existing.text === entry.text && existing.completeness === entry.completeness && existing.sourceUnits === entry.sourceUnits)
      return old;
    entries[slot] = entry;
  } else if (entries.length < TEXT_OUTPUT_LIMITS.maxNodes) {
    entries.push(entry);
  } else {
    return old?.overflow ? old : { version: 1, evidence: 'retained_partial', overflow: true, entries };
  }
  return { version: 1, evidence: 'retained_partial', overflow: old?.overflow ?? false, entries };
}

/** Only call with terminal prompt-owned history, not a generic UI payload. */
export function completeScopedTextOutputs(old: ScopedTextArchive | undefined, uiByNode: Record<string, unknown>): ScopedTextArchive {
  const entries: StoredTextOutput[] = [];
  const seen = new Set<string>();
  let overflow = false, incomplete = false;
  for (const [nodeId, ui] of Object.entries(uiByNode)) {
    if (!isObj(ui) || !Object.hasOwn(ui, 'text')) continue;
    const entry = capture(nodeId, ui);
    if (!entry) {
      incomplete = true;
      continue;
    }
    if (entries.length === TEXT_OUTPUT_LIMITS.maxNodes) {
      overflow = true;
      break;
    }
    entries.push(entry);
    seen.add(nodeId);
  }
  if (!overflow) for (const entry of old?.entries ?? []) {
    if (seen.has(entry.nodeId)) continue;
    // Preserve attributed WS text when a fork omits that node from its
    // final UI map. Conflicting sources cannot prove the catalog exhaustive.
    incomplete = true;
    if (entries.length < TEXT_OUTPUT_LIMITS.maxNodes) entries.push(entry);
    else overflow = true;
  }
  return { version: 1, evidence: incomplete ? 'retained_partial' : 'authoritative_terminal_history', overflow: overflow || !!old?.overflow, entries };
}
