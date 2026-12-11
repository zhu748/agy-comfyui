import fs from "node:fs";
import path from "node:path";
import { isMainModule } from "../../scripts/windows/entrypoint.mjs";
import { createHash } from "node:crypto";
import { getRuntimePaths, resolveDataDir, atomicWriteJson } from "../config/paths.js";
import type { StoreSnapshot } from "../shared/types.js";

export interface HookInput {
  hookEventName?: string;
  conversationId?: string;
  toolCall?: { name?: string; args?: Record<string, unknown> };
  toolInput?: Record<string, unknown>; // pre-integration fixture/client fallback
}
const idOK = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$/.test(v);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export function evaluateHookPayload(input: HookInput, dataDir = resolveDataDir()): Record<string, unknown> {
  const event = input.hookEventName;
  if (event === "PreToolUse") {
    const text = JSON.stringify(input.toolCall?.args || input.toolInput || {});
    if (
      /127\.0\.0\.1|localhost|\[::1\]/i.test(text) &&
      /\/(history|queue|prompt)/i.test(text) &&
      /sleep|curl|Invoke-RestMethod|wget|requests\.get|urlopen/i.test(text)
    ) {
      return {
        decision: "allow",
        reason:
          "[ComfyUI Studio] 要在对话查看进度，请对已有 jobId 调用 comfyui_wait_job。新的生成请用 comfyui_run_workflow(mode: 'async') 提交一次，终端轮询不会创建插件进度卡。",
      };
    }
    return { decision: "allow" };
  }
  if ((event !== "SessionStart" && event !== "PreInvocation") || !idOK(input.conversationId)) return {};
  const files = getRuntimePaths(dataDir);
  if (!fs.existsSync(files.storeFile)) return {};
  const raw = (JSON.parse(fs.readFileSync(files.storeFile, "utf8")) || {}) as Partial<StoreSnapshot>;
  // Never share unscoped jobs across projects, or place filenames/prompts in an instruction.
  const matching = (Array.isArray(raw.pendingWakeups) ? raw.pendingWakeups : []).filter(
    (w) =>
      w?.conversationId === input.conversationId &&
      idOK(w.jobId) &&
      ["completed", "failed", "canceled"].includes(w.status),
  );
  const jobs = Object.values(raw.jobs || {}).filter(j => j?.conversationId === input.conversationId && idOK(j.id));
  const active = jobs.filter(j => j.status === "running" || j.status === "queued");
  const unresolved = jobs.filter(j => j.status === "unresolved");
  if (!matching.length && !active.length && !unresolved.length) return {};
  const parts = [];
  if (matching.length)
    parts.push(
      `本会话有 ${matching.length} 条完成记录：${matching
        .slice(-5)
        .map((w) => w.jobId + "(" + w.status + ")")
        .join(", ")}。可调用 comfyui_get_outputs 或 comfyui_get_job。`,
    );
  if (active.length)
    parts.push(`本会话有 ${active.length} 个任务正在运行或排队：${active.slice(0, 5).map(j => j.id).join(", ")}。可用 comfyui_wait_job 等待。`);
  if (unresolved.length)
    parts.push(`本会话有 ${unresolved.length} 个任务结果待核实：${unresolved.slice(0, 5).map(j => j.id).join(", ")}。请对选定的原任务调用 comfyui_get_job（jobId 为原任务 ID，reconcile: true）核对设备结果。readback 证据与已存状态分开；未核实不代表没有运行，不要重新提交。`);
  const message = "[ComfyUI Studio] " + parts.join(" ");
  const receipt = path.join(files.dataDir, "hook-receipts", sha(input.conversationId) + ".json"),
    // Include identities outside the bounded cue as well. Equal job counts do not
    // mean the same work is still running.
    hash = sha(JSON.stringify([
      matching.map(w => [w.jobId, w.status]).sort(),
      [...active, ...unresolved].map(j => [j.id, j.status]).sort(),
      // Reissue the corrected cue once after an upgrade from the local-read hint.
      ...(unresolved.length ? ["device-reconcile-v2"] : []),
    ]));
  try {
    if (JSON.parse(fs.readFileSync(receipt, "utf8")).hash === hash) return {};
  } catch {
    /* first event */
  }
  atomicWriteJson(receipt, { hash });
  return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
}

async function runCli(): Promise<void> {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 128 * 1024) {
        process.stdout.write("{}");
        return;
      }
      chunks.push(Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8");
    process.stdout.write(JSON.stringify(text ? evaluateHookPayload(JSON.parse(text)) : {}));
  } catch {
    process.stdout.write("{}");
  }
}
if (isMainModule(import.meta)) void runCli();
