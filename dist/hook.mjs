import { createRequire as __agyCreateRequire } from 'node:module'; const require = __agyCreateRequire(import.meta.url);

// src/hooks/main.ts
import fs2 from "node:fs";

// src/config/paths.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
var POINTER_DIR = path.join(os.homedir(), ".gemini", "agy-comfyui");
var POINTER_FILE = path.join(POINTER_DIR, "runtime-dir.json");
function resolveDataDir(preferredDir) {
  const candidates = [
    preferredDir,
    process.env.AGY_COMFYUI_DATA_DIR,
    process.env.AGY_COMFYUI_PLUGIN_DATA,
    process.env.PLUGIN_DATA
  ];
  for (const candidate of candidates) {
    const cleaned = candidate?.trim();
    if (cleaned && !cleaned.includes("${PLUGIN_DATA}")) {
      return path.resolve(cleaned);
    }
  }
  try {
    if (fs.existsSync(POINTER_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(POINTER_FILE, "utf8"));
      if (parsed.dataDir && typeof parsed.dataDir === "string") {
        return path.resolve(parsed.dataDir);
      }
    }
  } catch {
  }
  return path.join(os.homedir(), ".gemini", "agy-comfyui", "data");
}
function getRuntimePaths(dataDir = resolveDataDir()) {
  const root = path.resolve(dataDir);
  return {
    dataDir: root,
    storeFile: path.join(root, "store.json"),
    workflowsDir: path.join(root, "workflows"),
    skillsDir: path.join(root, "skills"),
    outputsDir: path.join(root, "outputs"),
    previewsDir: path.join(root, "previews"),
    tmpDir: path.join(root, "tmp"),
    sidecarStateFile: path.join(root, "sidecar-state.json")
  };
}

// src/hooks/main.ts
function evaluateHookPayload(input, dataDir = resolveDataDir()) {
  const event = input.hookEventName || "SessionStart";
  if (event === "PreToolUse") {
    const cmdText = JSON.stringify(input.toolInput || {});
    if (/127\.0\.0\.1:8188|localhost:8188/i.test(cmdText) && /\/(history|queue|prompt)/i.test(cmdText) && /sleep|curl|Invoke-RestMethod|wget|requests\.get/i.test(cmdText)) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext: "[agy-comfyui] \u68C0\u6D4B\u5230\u7EC8\u7AEF\u6B63\u5728\u8F6E\u8BE2\u672C\u5730 ComfyUI HTTP API\u3002\u8BF7\u6539\u7528 comfyui_run_workflow + comfyui_wait_job \u5DE5\u5177\uFF1A\u63D2\u4EF6\u901A\u8FC7 WebSocket \u5B9E\u65F6\u63A5\u6536\u8FDB\u5EA6\u5E76\u5373\u65F6\u8FD4\u56DE\u7ED3\u679C\uFF0C\u65E0\u9700 90 \u79D2\u8F6E\u8BE2\u6216\u7F16\u5199\u8F6E\u8BE2\u811A\u672C\u3002"
        }
      };
    }
    return {};
  }
  if (event === "SessionStart" || event === "PreInvocation") {
    const paths = getRuntimePaths(dataDir);
    if (!fs2.existsSync(paths.storeFile)) {
      return {};
    }
    const raw = JSON.parse(fs2.readFileSync(paths.storeFile, "utf8"));
    const wakeups = Array.isArray(raw.pendingWakeups) ? raw.pendingWakeups : [];
    const relevant = input.conversationId ? wakeups.filter((w) => !w.conversationId || w.conversationId === input.conversationId) : wakeups;
    const jobs = Object.values(raw.jobs || {});
    const activeCount = jobs.filter((j) => j.status === "running" || j.status === "queued").length;
    if (relevant.length === 0 && activeCount === 0) {
      return {};
    }
    const lines = [];
    if (relevant.length > 0) {
      lines.push(
        `[agy-comfyui] \u6709 ${relevant.length} \u4E2A\u540E\u53F0\u751F\u6210\u4EFB\u52A1\u5DF2\u66F4\u65B0\u5B8C\u6210\u72B6\u6001: ${relevant.slice(-5).map((w) => `${w.jobId}(${w.workflowName}:${w.status})`).join(", ")}\u3002\u53EF\u8C03\u7528 comfyui_get_outputs \u6216 comfyui_get_job \u67E5\u770B\u7ED3\u679C\u3002`
      );
    }
    if (activeCount > 0) {
      lines.push(`[agy-comfyui] \u5F53\u524D\u6709 ${activeCount} \u4E2A ComfyUI \u4EFB\u52A1\u6B63\u5728\u8FD0\u884C/\u6392\u961F\u4E2D\uFF0C\u53EF\u6253\u5F00 ComfyUI Studio \u6216\u8C03\u7528 comfyui_wait_job \u76D1\u542C\u3002`);
    }
    return {
      hookSpecificOutput: {
        hookEventName: event,
        additionalContext: lines.join(" ")
      }
    };
  }
  return {};
}
async function runCli() {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    const input = text ? JSON.parse(text) : {};
    const out = evaluateHookPayload(input);
    process.stdout.write(JSON.stringify(out));
  } catch {
    process.stdout.write("{}");
  }
}
var isEntrypoint = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href;
if (isEntrypoint) {
  void runCli();
}
export {
  evaluateHookPayload
};
