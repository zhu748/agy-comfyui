import { createRequire as __agyCreateRequire } from 'node:module'; const require = __agyCreateRequire(import.meta.url);

// src/hooks/main.ts
import fs2 from "node:fs";
import path3 from "node:path";

// scripts/windows/entrypoint.mjs
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
function isMainModule(meta) {
  if (typeof meta.main === "boolean") return meta.main;
  if (!process.argv[1] || !meta.url.startsWith("file:")) return false;
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(meta.url));
  } catch {
    return false;
  }
}

// src/hooks/main.ts
import { createHash } from "node:crypto";

// src/config/paths.ts
import fs from "node:fs";

// src/scoped/service/common.ts
import path from "node:path";
import { homedir } from "node:os";
function dataHome() {
  return path.resolve(
    process.env.AGY_COMFY_HOME || path.join(
      process.platform === "win32" ? process.env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local") : process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"),
      "agy-comfyui"
    )
  );
}

// src/config/paths.ts
import os from "node:os";
import path2 from "node:path";
var POINTER_DIR = path2.join(os.homedir(), ".gemini", "agy-comfyui");
var POINTER_FILE = path2.join(POINTER_DIR, "runtime-dir.json");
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
      return path2.resolve(cleaned);
    }
  }
  try {
    if (fs.existsSync(POINTER_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(POINTER_FILE, "utf8"));
      if (parsed.dataDir && typeof parsed.dataDir === "string") {
        return path2.resolve(parsed.dataDir);
      }
    }
  } catch {
  }
  return path2.join(os.homedir(), ".gemini", "agy-comfyui", "data");
}
function getRuntimePaths(dataDir = resolveDataDir()) {
  const root = canonicalCandidate(dataDir);
  const privateRoot = canonicalCandidate(dataHome());
  if (isWithinDir(root, privateRoot) || isWithinDir(privateRoot, root))
    throw new Error(
      "SecurityError: The shared data directory and private Studio directory overlap. Configure separate AGY_COMFYUI_DATA_DIR and AGY_COMFY_HOME paths; neither directory was modified."
    );
  return {
    dataDir: root,
    storeFile: path2.join(root, "store.json"),
    workflowsDir: path2.join(root, "workflows"),
    skillsDir: path2.join(root, "skills"),
    outputsDir: path2.join(root, "outputs"),
    previewsDir: path2.join(root, "previews"),
    tmpDir: path2.join(root, "tmp"),
    sidecarStateFile: path2.join(root, "sidecar-state.json")
  };
}
function atomicWriteFile(targetPath, data) {
  const dir = path2.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, data, { flag: "wx", mode: 384 });
    const delays = process.platform === "win32" ? [10, 20, 30, 40, 50, 50, 50, 50] : [];
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmpPath, targetPath);
        break;
      } catch (error) {
        if (attempt >= delays.length || !["EPERM", "EBUSY", "EACCES"].includes(error.code ?? ""))
          throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
      }
    }
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
    }
  }
}
function atomicWriteJson(targetPath, value) {
  atomicWriteFile(targetPath, JSON.stringify(value, null, 2));
}
function isWithinDir(baseDir, candidatePath) {
  const resolvedBase = path2.resolve(baseDir);
  const resolvedCandidate = path2.resolve(candidatePath);
  const rel = path2.relative(resolvedBase, resolvedCandidate);
  return rel === "" || rel !== ".." && !rel.startsWith(".." + path2.sep) && !path2.isAbsolute(rel);
}
function canonicalCandidate(candidate) {
  const full = path2.resolve(candidate);
  const pending = [];
  let probe = full;
  while (true) {
    try {
      fs.lstatSync(probe);
      return path2.resolve(fs.realpathSync(probe), ...pending.reverse());
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      try {
        if (fs.lstatSync(probe).isSymbolicLink())
          throw new Error("SecurityError: Dangling symlink.");
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
      }
      const next = path2.dirname(probe);
      if (next === probe)
        throw new Error("SecurityError: Cannot canonicalize path.");
      pending.push(path2.basename(probe));
      probe = next;
    }
  }
}

// src/hooks/main.ts
var idOK = (v) => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$/.test(v);
var sha = (s) => createHash("sha256").update(s).digest("hex");
function evaluateHookPayload(input, dataDir = resolveDataDir()) {
  const event = input.hookEventName;
  if (event === "PreToolUse") {
    const text = JSON.stringify(input.toolCall?.args || input.toolInput || {});
    if (/127\.0\.0\.1|localhost|\[::1\]/i.test(text) && /\/(history|queue|prompt)/i.test(text) && /sleep|curl|Invoke-RestMethod|wget|requests\.get|urlopen/i.test(text)) {
      return {
        decision: "allow",
        reason: "[ComfyUI Studio] \u8981\u5728\u5BF9\u8BDD\u67E5\u770B\u8FDB\u5EA6\uFF0C\u8BF7\u5BF9\u5DF2\u6709 jobId \u8C03\u7528 comfyui_wait_job\u3002\u65B0\u7684\u751F\u6210\u8BF7\u7528 comfyui_run_workflow(mode: 'async') \u63D0\u4EA4\u4E00\u6B21\uFF0C\u7EC8\u7AEF\u8F6E\u8BE2\u4E0D\u4F1A\u521B\u5EFA\u63D2\u4EF6\u8FDB\u5EA6\u5361\u3002"
      };
    }
    return { decision: "allow" };
  }
  if (event !== "SessionStart" && event !== "PreInvocation" || !idOK(input.conversationId)) return {};
  const files = getRuntimePaths(dataDir);
  if (!fs2.existsSync(files.storeFile)) return {};
  const raw = JSON.parse(fs2.readFileSync(files.storeFile, "utf8")) || {};
  const matching = (Array.isArray(raw.pendingWakeups) ? raw.pendingWakeups : []).filter((w) => {
    if (w?.conversationId !== input.conversationId || !idOK(w.jobId) || !["completed", "failed", "canceled"].includes(w.status)) return false;
    const job = raw.jobs?.[w.jobId];
    return !job || job.conversationId === w.conversationId && job.promptId === w.promptId && job.status === w.status && !(job.notifiedAgent && (!job.notificationDelivery || job.notificationDelivery.status === "accepted"));
  });
  const jobs = Object.values(raw.jobs || {}).filter((j) => j?.conversationId === input.conversationId && idOK(j.id));
  const active = jobs.filter((j) => j.status === "running" || j.status === "queued");
  const unresolved = jobs.filter((j) => j.status === "unresolved");
  const live = [...active, ...unresolved].map((j) => [j.id, j.status]).sort();
  const liveHash = sha(JSON.stringify(live));
  const receipt = path3.join(files.dataDir, "hook-receipts", sha(input.conversationId) + ".json");
  let previous = {};
  try {
    previous = JSON.parse(fs2.readFileSync(receipt, "utf8")) || {};
  } catch {
  }
  if (!matching.length && !live.length && !previous.liveHash) return {};
  const matchesLegacyReceipt = !!previous.hash && previous.hash === sha(JSON.stringify([
    matching.map((w) => [w.jobId, w.status]).sort(),
    live,
    ...unresolved.length ? ["device-reconcile-v2"] : []
  ]));
  const seen = new Set(Array.isArray(previous.completions) ? previous.completions : []);
  const completions = matching.map((wakeup) => ({ wakeup, key: sha(JSON.stringify([
    wakeup.jobId,
    wakeup.promptId,
    wakeup.status,
    wakeup.createdAt
  ])) }));
  const fresh = matchesLegacyReceipt ? [] : completions.filter(({ key }) => !seen.has(key));
  const liveChanged = !matchesLegacyReceipt && previous.liveHash !== liveHash;
  const parts = [];
  if (fresh.length)
    parts.push(
      `\u672C\u4F1A\u8BDD\u6709 ${fresh.length} \u6761\u65B0\u5B8C\u6210\u8BB0\u5F55\uFF1A${fresh.slice(-5).map(({ wakeup: w }) => w.jobId + "(" + w.status + ")").join(", ")}\u3002\u53EF\u8C03\u7528 comfyui_get_outputs \u6216 comfyui_get_job\u3002`
    );
  if (liveChanged && active.length)
    parts.push(`\u672C\u4F1A\u8BDD\u6709 ${active.length} \u4E2A\u4EFB\u52A1\u6B63\u5728\u8FD0\u884C\u6216\u6392\u961F\uFF1A${active.slice(0, 5).map((j) => j.id).join(", ")}\u3002\u53EF\u7528 comfyui_wait_job \u7B49\u5F85\u3002`);
  if (liveChanged && unresolved.length)
    parts.push(`\u672C\u4F1A\u8BDD\u6709 ${unresolved.length} \u4E2A\u4EFB\u52A1\u7ED3\u679C\u5F85\u6838\u5B9E\uFF1A${unresolved.slice(0, 5).map((j) => j.id).join(", ")}\u3002\u8BF7\u5BF9\u9009\u5B9A\u7684\u539F\u4EFB\u52A1\u8C03\u7528 comfyui_get_job\uFF08jobId \u4E3A\u539F\u4EFB\u52A1 ID\uFF0Creconcile: true\uFF09\u6838\u5BF9\u8BBE\u5907\u7ED3\u679C\u3002readback \u8BC1\u636E\u4E0E\u5DF2\u5B58\u72B6\u6001\u5206\u5F00\uFF1B\u672A\u6838\u5B9E\u4E0D\u4EE3\u8868\u6CA1\u6709\u8FD0\u884C\uFF0C\u4E0D\u8981\u91CD\u65B0\u63D0\u4EA4\u3002`);
  if (previous.liveHash !== liveHash || fresh.length || seen.size !== completions.length)
    atomicWriteJson(receipt, { liveHash, completions: completions.map(({ key }) => key) });
  return parts.length ? { injectSteps: [{ systemMessage: { systemMessage: "[ComfyUI Studio] " + parts.join(" ") } }] } : {};
}
async function runCli() {
  try {
    const chunks = [];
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
export {
  evaluateHookPayload
};
