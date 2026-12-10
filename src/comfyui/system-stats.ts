import type { ComfySystemStats } from "../shared/types.js";

const fields = {
  systemText: ["os", "comfyui_version", "python_version", "pytorch_version",
    "required_frontend_version", "installed_templates_version", "required_templates_version"],
  systemNumbers: ["ram_total", "ram_free"],
  deviceNumbers: ["index", "vram_total", "vram_free", "torch_vram_total", "torch_vram_free"],
};

function statsObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function hasComfySystemStats(value: unknown): value is Record<string, unknown> & {
  system: Record<string, unknown>;
  devices: unknown[];
} {
  return statsObject(value) && statsObject(value.system) && Array.isArray(value.devices);
}

function selectFields(source: Record<string, unknown>, textKeys: string[], numberKeys: string[]) {
  const entries: Array<[string, string | number]> = [];
  for (const key of textKeys) {
    const value = source[key];
    if (typeof value === "string") entries.push([key, value.slice(0, 300)]);
  }
  for (const key of numberKeys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

/** Keep the telemetry contract separate from backend-local paths and launch arguments. */
export function projectComfySystemStats(raw: unknown): ComfySystemStats {
  if (!hasComfySystemStats(raw))
    throw Error("Endpoint did not return ComfyUI system stats.");
  return {
    system: {
      ...selectFields(raw.system, fields.systemText, fields.systemNumbers),
      ...(typeof raw.system.embedded_python === "boolean" ? { embedded_python: raw.system.embedded_python } : {}),
    },
    devices: raw.devices.slice(0, 32).filter(statsObject)
      .map(device => ({
        ...selectFields(device, [], fields.deviceNumbers),
        name: typeof device.name === "string" ? device.name.slice(0, 300) : "",
        type: typeof device.type === "string" ? device.type.slice(0, 300) : "",
      })),
  };
}
