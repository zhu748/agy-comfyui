import { spawn, type ChildProcess } from "node:child_process";

export const defaultAgentApi = process.platform === "win32" ? "agentapi.exe" : "agentapi";
export type AgentApiOutcome = "accepted" | "agentapi-missing" | "host-refused" | "timeout-or-interrupted";

/** Invoke a direct host child, never a shell. A timeout/stop is an ambiguous
 * handoff, so reap the child before reporting it, and don't retry the message. */
export function invokeAgentApi(
  bin: string,
  args: string[],
  signal: AbortSignal,
  timeoutMs: number,
): Promise<AgentApiOutcome> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve("timeout-or-interrupted");
    let child: ChildProcess;
    try {
      child = spawn(bin, args, { shell: false, stdio: "ignore", windowsHide: true });
    } catch {
      return resolve("host-refused");
    }
    let interrupted = false;
    const terminate = () => {
      interrupted = true;
      // A cooperative shutdown isn't enough for a CLI that may ignore SIGTERM.
      child.kill("SIGKILL");
    };
    const timer = setTimeout(terminate, timeoutMs);
    timer.unref();
    const finish = (outcome: AgentApiOutcome) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", terminate);
      resolve(outcome);
    };
    child.once("error", (err: NodeJS.ErrnoException) => {
      // Spawn failure means no child exists. If kill itself emits an error
      // for a live child, leave the close handler responsible for reaping it.
      if (child.pid === undefined)
        finish(interrupted ? "timeout-or-interrupted" : err.code === "ENOENT" ? "agentapi-missing" : "host-refused");
    });
    child.once("close", code =>
      finish(interrupted ? "timeout-or-interrupted" : code === 0 ? "accepted" : "host-refused"));
    signal.addEventListener("abort", terminate, { once: true });
  });
}
