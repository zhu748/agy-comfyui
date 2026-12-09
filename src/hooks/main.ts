import fs from "node:fs";
import { getRuntimePaths, resolveDataDir } from "../config/paths.js";
import type { StoreSnapshot } from "../shared/types.js";

export interface HookInput {
  hookEventName?: string;
  conversationId?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
}

export function evaluateHookPayload(input: HookInput, dataDir = resolveDataDir()): Record<string, unknown> {
  const event = input.hookEventName || "SessionStart";

  // 1. PreToolUse: warn if agent runs shell commands polling ComfyUI HTTP queue/history directly
  if (event === "PreToolUse") {
    const cmdText = JSON.stringify(input.toolInput || {});
    if (
      /127\.0\.0\.1:8188|localhost:8188/i.test(cmdText) &&
      /\/(history|queue|prompt)/i.test(cmdText) &&
      /sleep|curl|Invoke-RestMethod|wget|requests\.get/i.test(cmdText)
    ) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext:
            "[agy-comfyui] 检测到终端正在轮询本地 ComfyUI HTTP API。请改用 comfyui_run_workflow + comfyui_wait_job 工具：插件通过 WebSocket 实时接收进度并即时返回结果，无需 90 秒轮询或编写轮询脚本。",
        },
      };
    }
    return {};
  }

  // 2. SessionStart / PreInvocation: surface completed un-acknowledged background tasks cleanly
  if (event === "SessionStart" || event === "PreInvocation") {
    const paths = getRuntimePaths(dataDir);
    if (!fs.existsSync(paths.storeFile)) {
      return {};
    }
    const raw = JSON.parse(fs.readFileSync(paths.storeFile, "utf8")) as Partial<StoreSnapshot>;
    const wakeups = Array.isArray(raw.pendingWakeups) ? raw.pendingWakeups : [];
    const relevant = input.conversationId
      ? wakeups.filter((w) => !w.conversationId || w.conversationId === input.conversationId)
      : wakeups;

    const jobs = Object.values(raw.jobs || {});
    const activeCount = jobs.filter((j) => j.status === "running" || j.status === "queued").length;

    if (relevant.length === 0 && activeCount === 0) {
      return {};
    }

    const lines: string[] = [];
    if (relevant.length > 0) {
      lines.push(
        `[agy-comfyui] 有 ${relevant.length} 个后台生成任务已更新完成状态: ${relevant
          .slice(-5)
          .map((w) => `${w.jobId}(${w.workflowName}:${w.status})`)
          .join(", ")}。可调用 comfyui_get_outputs 或 comfyui_get_job 查看结果。`,
      );
    }
    if (activeCount > 0) {
      lines.push(`[agy-comfyui] 当前有 ${activeCount} 个 ComfyUI 任务正在运行/排队中，可打开 ComfyUI Studio 或调用 comfyui_wait_job 监听。`);
    }

    return {
      hookSpecificOutput: {
        hookEventName: event,
        additionalContext: lines.join(" "),
      },
    };
  }

  return {};
}

async function runCli(): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    const input = text ? (JSON.parse(text) as HookInput) : {};
    const out = evaluateHookPayload(input);
    process.stdout.write(JSON.stringify(out));
  } catch {
    // Hooks MUST fail open with exit 0
    process.stdout.write("{}");
  }
}

const isEntrypoint =
  process.argv[1] &&
  import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href;

if (isEntrypoint) {
  void runCli();
}
