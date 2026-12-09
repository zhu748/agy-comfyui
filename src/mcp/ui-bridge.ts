import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const STUDIO_RESOURCE_URI = "ui://agy-comfyui/studio.html";
export const INLINE_CARD_RESOURCE_URI = "ui://agy-comfyui/inline-card.html";

function resolveUiDirectory(): string {
  if (process.env.AGY_COMFYUI_UI_DIR) {
    return path.resolve(process.env.AGY_COMFYUI_UI_DIR);
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, "ui"), // dist/ui when bundled as dist/mcp-server.mjs
    path.join(here, "..", "ui"),
    path.join(here, "..", "..", "dist", "ui"), // dev mode via tsx/src
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return candidates[0];
}

export function loadUiHtml(filename: "studio.html" | "inline-card.html"): string {
  const uiDir = resolveUiDirectory();
  const fullPath = path.join(uiDir, filename);
  if (fs.existsSync(fullPath)) {
    return fs.readFileSync(fullPath, "utf8");
  }
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>ComfyUI Studio</title></head>
<body style="font-family:sans-serif;padding:16px;">
  <h3>ComfyUI Studio UI bundle not built yet</h3>
  <p>Run <code>npm run build</code> inside the agy-comfyui plugin directory to generate <code>dist/ui/${filename}</code>.</p>
</body>
</html>`;
}
