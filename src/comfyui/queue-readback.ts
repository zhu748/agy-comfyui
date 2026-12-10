export const QUEUE_READBACK_LIMITS = Object.freeze({ running: 20, pending: 100, classTypes: 10 });
const MAX_ENCODED_CLASS_BYTES = 192;

/** Exact count and stable first-distinct sample; never read node inputs. */
export function summarizeQueueGraph(value: unknown) {
  const classTypes = new Set<string>();
  let nodeCount = 0;
  let sampled = false;
  if (value && typeof value === "object") {
    const graph = value as Record<string, unknown>;
    // Count keys as before, but do not allocate complete values/map/filter
    // arrays or inspect the rest of the graph once the sample is filled.
    for (const id in graph) {
      if (!Object.hasOwn(graph, id)) continue;
      nodeCount++;
      if (classTypes.size === QUEUE_READBACK_LIMITS.classTypes) {
        sampled = true;
        continue;
      }
      const n = graph[id];
      const kind = n && typeof n === "object" ? (n as { class_type?: unknown }).class_type : undefined;
      if (typeof kind !== "string" || !kind || classTypes.has(kind)) continue;
      // Do not return a clipped/nonexistent class identifier. Count escaped
      // JSON bytes so even control-character-heavy names cannot blow the DTO.
      if (kind.length > MAX_ENCODED_CLASS_BYTES || Buffer.byteLength(JSON.stringify(kind)) > MAX_ENCODED_CLASS_BYTES) {
        sampled = true;
        continue;
      }
      classTypes.add(kind);
    }
  }
  return { nodeCount, classTypes: [...classTypes], ...(sampled ? { classTypesSampled: true as const } : {}) };
}

type QueueRow = readonly unknown[];
const coercePriority = (value: unknown) => {
  try { return Number(value ?? 0); }
  catch { return NaN; }
};

export function projectedQueueNumber(row: QueueRow): number | null {
  const raw = row[0];
  const n = coercePriority(raw);
  return raw != null && Number.isFinite(n) ? n : null;
}

/** Python compares heap tuples by numeric priority, then by string prompt ID.
 * Compare Unicode code points (not UTF-16 units or the system locale). */
function comparePromptIds(a: string, b: string) {
  let at = 0;
  while (at < a.length && at < b.length) {
    const left = a.codePointAt(at)!, right = b.codePointAt(at)!;
    if (left !== right) return left - right;
    at += left > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

function compareQueueRows(a: QueueRow, b: QueueRow): number {
  return comparePromptIds(String(a[1]), String(b[1]));
}

const hasExactPriority = (row: QueueRow) => typeof row[0] === "number" && Number.isFinite(row[0]);
const legacyComparison = (a: QueueRow, b: QueueRow) => coercePriority(a[0]) - coercePriority(b[0]);

/** Restore the pending heap's execution order. Malformed priorities preserve
 * the compatibility presentation, but cannot prove any particular rank. */
export function pendingQueueOrder<T extends QueueRow>(rows: readonly T[]) {
  const exact = rows.every(hasExactPriority);
  return {
    rows: [...rows].sort(exact ? ((a, b) => legacyComparison(a, b) || compareQueueRows(a, b)) : legacyComparison),
    exact,
  };
}

/** Exact bounded window of the pending heap for valid devices. */
export function leadingPendingQueue<T extends QueueRow>(rows: readonly T[]) {
  type Rank = { index: number; value: number; row: T };
  const heap: Rank[] = [];
  const cap = QUEUE_READBACK_LIMITS.pending;
  const cmp = (a: Rank, b: Rank) => a.value - b.value ||
    compareQueueRows(a.row, b.row) || a.index - b.index;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const raw = row[0];
    const value = coercePriority(raw);
    if (typeof raw !== "number" || !Number.isFinite(value)) {
      // Old custom proxies sometimes offer no usable ordering. Preserve the
      // former stable-sort projection and explicitly decline to verify it.
      return { rows: [...rows].sort(legacyComparison).slice(0, cap), malformedPriorities: true };
    }
    if (heap.length < cap) {
      const entry = { index, value, row };
      let at = heap.length;
      heap.push(entry);
      while (at > 0) {
        const parent = (at - 1) >> 1;
        if (cmp(heap[parent], entry) >= 0) break;
        heap[at] = heap[parent];
        at = parent;
      }
      heap[at] = entry;
      continue;
    }
    const first = heap[0];
    if (value > first.value) continue;
    const entry = { index, value, row };
    if (cmp(entry, first) >= 0) continue;
    let at = 0;
    for (;;) {
      const left = at * 2 + 1;
      if (left >= heap.length) break;
      const right = left + 1;
      const child = right < heap.length && cmp(heap[right], heap[left]) > 0 ? right : left;
      if (cmp(entry, heap[child]) >= 0) break;
      heap[at] = heap[child];
      at = child;
    }
    heap[at] = entry;
  }
  return { rows: heap.sort(cmp).map(item => item.row), malformedPriorities: false };
}
