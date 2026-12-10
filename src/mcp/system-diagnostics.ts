import type { ComfyDeviceLogs, ComfyDiagnosticRead, ComfyDiagnosticUnavailable } from "../comfyui/client.js";

const OUTPUT_BUDGET = 32 * 1024;
const NAME_COUNT_LIMIT = 200;
const EXACT_NAME_BUDGET = 4096;

export function projectDiagnosticFeatures(result: ComfyDiagnosticRead<Record<string, unknown>>) {
  if (result.status === "unavailable") return { readback: result };
  try {
    if (Buffer.byteLength(JSON.stringify(result.data, null, 2), "utf8") <= OUTPUT_BUDGET)
      return { readback: { status: "available" as const }, data: result.data };
  } catch (error) {
    // Dense nested JSON can exceed the serializer's recursion budget.
    if (!(error instanceof RangeError)) throw error;
  }
  const readback: ComfyDiagnosticUnavailable = { status: "unavailable", reason: "output_budget" };
  return { readback };
}

export function projectDiagnosticNames(result: ComfyDiagnosticRead<string[]>) {
  if (result.status === "unavailable") return { readback: result };
  const data: string[] = [];
  let size = 0;
  for (const name of result.data) {
    const bytes = Buffer.byteLength(JSON.stringify(name), "utf8");
    // Preserve exact usable names; do not provide a shortened replacement.
    if (bytes > EXACT_NAME_BUDGET) continue;
    if (data.length === NAME_COUNT_LIMIT || size + bytes + 8 > OUTPUT_BUDGET) break;
    size += bytes + 8;
    data.push(name);
  }
  const total = result.data.length;
  return { readback: { status: "available" as const, total, returned: data.length,
    ...(data.length < total ? { truncated: true } : {}) }, data };
}


export function projectDiagnosticLogs(result: ComfyDiagnosticRead<ComfyDeviceLogs>) {
  if (result.status === "unavailable") return { readback: result };
  if ("raw" in result.data) {
    const raw = result.data.raw.slice(-4096).replace(/^[\udc00-\udfff]/, "");
    const truncated = raw.length < result.data.raw.length;
    return {
      readback: { status: "available" as const, format: "text", ...(truncated ? { truncated } : {}) },
      data: { raw, ...(truncated ? { truncated } : {}) },
    };
  }
  const entries: Array<{ t: string; m: string }> = [];
  const total = result.data.entries.length;
  let bytes = 0;
  for (let i = total - 1; i >= 0 && entries.length < 120; i--) {
    const entry = result.data.entries[i];
    const cost = Buffer.byteLength(JSON.stringify(entry, null, 2), "utf8") + 32;
    if (cost > OUTPUT_BUDGET) continue; // Do not replace a log entry with misleading partial JSON.
    if (bytes + cost > OUTPUT_BUDGET) break;
    bytes += cost;
    entries.push(entry);
  }
  entries.reverse();
  const truncated = entries.length < total;
  return {
    readback: { status: "available" as const, format: "entries", total, returned: entries.length,
      ...(truncated ? { truncated } : {}) },
    data: { entries, ...(truncated ? { truncated } : {}) },
  };
}
