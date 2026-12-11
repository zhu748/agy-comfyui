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
  const matching = (Array.isArray(raw.pendingWakeups) ? raw.pendingWakeups : []).filter(w => {
    if (w?.conversationId !== input.conversationId || !idOK(w.jobId) ||
        !["completed", "failed", "canceled"].includes(w.status)) return false;
    const job = raw.jobs?.[w.jobId];
    // A previously attempted Sidecar delivery can still need a hint when it
    // failed. Older foreground acknowledgments have no delivery record.
    return !job || (job.conversationId === w.conversationId && job.promptId === w.promptId && job.status === w.status &&
      !(job.notifiedAgent && (!job.notificationDelivery || job.notificationDelivery.status === "accepted")));
  });
  const jobs = Object.values(raw.jobs || {}).filter(j => j?.conversationId === input.conversationId && idOK(j.id));
  const active = jobs.filter(j => j.status === "running" || j.status === "queued");
  const unresolved = jobs.filter(j => j.status === "unresolved");
  const live = [...active, ...unresolved].map(j => [j.id, j.status]).sort();
  const liveHash = sha(JSON.stringify(live));
  const receipt = path.join(files.dataDir, "hook-receipts", sha(input.conversationId) + ".json");
  let previous: { hash?: string; liveHash?: string; completions?: string[] } = {};
  try {
    previous = JSON.parse(fs.readFileSync(receipt, "utf8")) || {};
  } catch { /* First invocation for this chat. */ }
  if (!matching.length && !live.length && !previous.liveHash) return {};
  const matchesLegacyReceipt = !!previous.hash && previous.hash === sha(JSON.stringify([
    matching.map(w => [w.jobId, w.status]).sort(), live,
    ...(unresolved.length ? ["device-reconcile-v2"] : []),
  ]));
  const seen = new Set(Array.isArray(previous.completions) ? previous.completions : []);
  const completions = matching.map(wakeup => ({ wakeup, key: sha(JSON.stringify([
    wakeup.jobId, wakeup.promptId, wakeup.status, wakeup.createdAt,
  ])) }));
  const fresh = matchesLegacyReceipt ? [] : completions.filter(({ key }) => !seen.has(key));
  const liveChanged = !matchesLegacyReceipt && previous.liveHash !== liveHash;
  const parts = [];
  if (fresh.length)
    parts.push(
      `本会话有 ${fresh.length} 条新完成记录：${fresh
        .slice(-5)
        .map(({ wakeup: w }) => w.jobId + "(" + w.status + ")")
        .join(", ")}。可调用 comfyui_get_outputs 或 comfyui_get_job。`,
    );
  if (liveChanged && active.length)
    parts.push(`本会话有 ${active.length} 个任务正在运行或排队：${active.slice(0, 5).map(j => j.id).join(", ")}。可用 comfyui_wait_job 等待。`);
  if (liveChanged && unresolved.length)
    parts.push(`本会话有 ${unresolved.length} 个任务结果待核实：${unresolved.slice(0, 5).map(j => j.id).join(", ")}。请对选定的原任务调用 comfyui_get_job（jobId 为原任务 ID，reconcile: true）核对设备结果。readback 证据与已存状态分开；未核实不代表没有运行，不要重新提交。`);
  // Retain only notices that are still pending. Live job changes cannot
  // cause a previously shown completion notice to be injected again.
  if (previous.liveHash !== liveHash || fresh.length || seen.size !== completions.length)
    atomicWriteJson(receipt, { liveHash, completions: completions.map(({ key }) => key) });
  return parts.length ? { injectSteps: [{ systemMessage: { systemMessage: "[ComfyUI Studio] " + parts.join(" ") } }] } : {};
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
