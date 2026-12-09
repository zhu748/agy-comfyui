// Google PostToolUse is the sole source of conversation identity; never log raw stdin.
import { withOperator, digest, validHostId } from "./service/operator.js";
import { acceptNativeTicket } from "./service/classic-route.js";
import { fresh, KEY } from "./service/common.js";
async function main() {
  let n = 0;
  const chunks: Buffer[] = [];
  for await (const raw of process.stdin) {
    n += raw.length;
    if (n > 128 * 1024) return;
    chunks.push(raw);
  }
  const q = JSON.parse(Buffer.concat(chunks).toString("utf8")),
    t = q?.toolCall,
    a = t?.args;
  if (
    q?.hookEventName !== "PostToolUse" ||
    (q.error != null && q.error !== "") ||
    t?.name !== "mcp_agy-comfyui_comfyui_comfyui_bind_chat" ||
    !validHostId(q.conversationId) ||
    !Array.isArray(q.workspacePaths) ||
    q.workspacePaths.length > 20 ||
    !q.workspacePaths.every((p: unknown) => typeof p === "string" && p.length < 4096) ||
    !a ||
    typeof a.ticket !== "string" ||
    !/^[a-f0-9]{48}$/.test(a.ticket)
  )
    return;
  if (a.sessionKey === undefined) {
    await acceptNativeTicket(a.ticket, q.conversationId);
    return;
  }
  if (typeof a.sessionKey !== "string" || !KEY.test(a.sessionKey)) return;
  await withOperator(a.sessionKey, (o) => {
    if (
      !o.ticketHash ||
      o.ticketHash !== digest(a.ticket) ||
      !o.ticketExpiry ||
      o.ticketExpiry < Date.now()
    )
      throw Error("ignore");
    delete o.ticketHash;
    delete o.ticketExpiry;
    delete o.projectId;
    o.binding = "existing-session";
    o.conversation = q.conversationId;
    o.bindingId = fresh();
    o.workspaceDigest = digest(JSON.stringify(q.workspacePaths));
  });
}
try {
  await main();
} catch {
  /* A hook error must not interrupt the host or reveal private fields. */
} finally {
  process.stdout.write("{}\n");
}
