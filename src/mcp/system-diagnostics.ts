import type { ComfyDiagnosticRead, ComfyDiagnosticUnavailable } from "../comfyui/client.js";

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
