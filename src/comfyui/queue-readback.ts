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

/** Return the exact leading priority window for valid devices. The queue is a
 * heap, not pre-sorted; equal priorities retain original array order. */
export function leadingPendingQueue<T extends QueueRow>(rows: readonly T[]) {
  type Rank = { index: number; value: number; row: T };
  const heap: Rank[] = [];
  const cap = QUEUE_READBACK_LIMITS.pending;
  const cmp = (a: Rank, b: Rank) => a.value - b.value || a.index - b.index;
  let malformedPriorities = false;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const raw = row[0];
    const value = coercePriority(raw);
    if (!Number.isFinite(value)) {
      // Old custom proxies sometimes offer no usable ordering. Preserve the
      // former stable-sort projection and explicitly decline to verify it.
      return { rows: [...rows].sort((a, b) => coercePriority(a[0]) - coercePriority(b[0])).slice(0, cap), malformedPriorities: true };
    }
    if (typeof raw !== "number") malformedPriorities = true;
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
    // This row always came later, so a tie can't displace an equal first row.
    if (value >= first.value) continue;
    const entry = { index, value, row };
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
  return { rows: heap.sort(cmp).map(item => item.row), malformedPriorities };
}
