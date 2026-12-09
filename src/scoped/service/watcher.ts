import { spawn } from "node:child_process";
import { watcherProjectAllowed } from "./classic-route.js";
import { Broker } from "./broker.js";
import { finalNotice, sleep, KEY, terminal } from "./common.js";
import { validHostId } from "./operator.js";
type Outcome =
  | "accepted"
  | "project-mismatch"
  | "agentapi-missing"
  | "host-refused"
  | "timeout-or-interrupted"
  | "route-unavailable";
export function invokeScopedAgentApi(args: string[], signal: AbortSignal, timeoutMs = 8000): Promise<Outcome> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve("timeout-or-interrupted");
    const p = spawn(process.platform === "win32" ? "agentapi.exe" : "agentapi", args, {
      shell: false,
      stdio: "ignore",
      windowsHide: true,
      signal,
    });
    const terminate = () => {
      try { p.kill("SIGKILL"); } catch { /* child already exited */ }
    };
    const t = setTimeout(() => {
      terminate();
      resolve("timeout-or-interrupted");
    }, timeoutMs);
    t.unref();
    p.once("error", (e) => {
      clearTimeout(t);
      if (signal.aborted) terminate();
      resolve(
        (e as NodeJS.ErrnoException).code === "ENOENT"
          ? "agentapi-missing"
          : signal.aborted
            ? "timeout-or-interrupted"
            : "host-refused",
      );
    });
    p.once("close", (code) => {
      clearTimeout(t);
      resolve(
        signal.aborted ? "timeout-or-interrupted" : code === 0 ? "accepted" : "host-refused",
      );
    });
  });
}
export async function runScopedWatcher(signal: AbortSignal) {
  const broker = new Broker();
  try {
    while (!signal.aborted) {
      try {
        const r = await broker.call("internal_take_notice", {}, signal),
          n = r.notice;
        if (!n) continue;
        let outcome: Outcome = "route-unavailable";
        try {
          if (
            !KEY.test(n.sessionKey) ||
            !KEY.test(n.claimId) ||
            !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(n.jobId) ||
            !terminal(n.status) ||
            !/^[a-f0-9]{48}$/.test(n.receipt)
          )
            continue;
          const msg = finalNotice(n.jobId, n.status, n.receipt);
          let args: string[] | undefined;
          if (n.mode === "existing-session" && validHostId(n.conversation))
            args = ["send-message", n.conversation, msg];
          else if (n.mode === "new-session" && validHostId(n.projectId)) {
            if (await watcherProjectAllowed(n.projectId)) args = ["new-conversation", msg];
            else outcome = "project-mismatch";
          }
          if (args) {
            // Recheck local consent after the claim and any async project lookup; never reuse an obsolete binding.
            const check = await broker.call(
              "internal_check_notice",
              { sessionKey: n.sessionKey, jobId: n.jobId, claimId: n.claimId },
              signal,
            );
            if (!check.allowed) continue;
            outcome = await invokeScopedAgentApi(args, signal);
          }
        } catch {
          /* ambiguous hand-off: do not automatically send another message */
        }
        await broker.call(
          "internal_notice_receipt",
          {
            sessionKey: n.sessionKey,
            jobId: n.jobId,
            claimId: n.claimId,
            delivered: outcome === "accepted",
            reason: outcome,
          },
          signal,
        );
      } catch {
        if (!signal.aborted) await sleep(1000);
      }
    }
  } finally {
    await broker.close();
  }
}
