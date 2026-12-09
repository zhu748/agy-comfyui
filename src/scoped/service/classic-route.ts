// This is local operator state, not an MCP tool or a field in the editable shared store.
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { NativeNoticePlan } from "../../shared/types.js";
import { atomic, dataHome, fresh } from "./common.js";
import locks from "proper-lockfile";
import { newTicket, digest, validHostId } from "./operator.js";

const file = () => path.join(dataHome(), "operator", "shared-notification-route.json");
type Route = {
  mode: "conversation" | "project" | "off";
  id?: string;
  sinceMs: number;
  revision?: string;
  ticketHash?: string;
  expires?: number;
};
async function readRoute(): Promise<Route | null> {
  try {
    const s = await fs.lstat(file());
    if (!s.isFile() || s.size > 4096) return null;
    return JSON.parse(await fs.readFile(file(), "utf8")) as Route;
  } catch {
    return null;
  }
}
async function locked<T>(op: () => Promise<T>) {
  const dir = path.dirname(file());
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const release = await locks.lock(dir, {
    lockfilePath: path.join(dir, "native-route.lock"),
    retries: { retries: 4, minTimeout: 20, maxTimeout: 80 },
    stale: 5000,
  });
  try {
    return await op();
  } finally {
    await release();
  }
}
export async function configureShared(mode: Route["mode"], id?: string) {
  if (mode !== "off" && !validHostId(id)) throw Error("无效的宿主会话或项目 ID。");
  await locked(() =>
    atomic(file(), { mode, ...(mode === "off" ? {} : { id }), revision: fresh(), sinceMs: Date.now() }),
  );
}
export async function createNativeBindTicket() {
  const ticket = newTicket();
  await locked(() =>
    atomic(file(), {
      mode: "off",
      revision: fresh(),
      sinceMs: Date.now(),
      ticketHash: digest(ticket),
      expires: Date.now() + 300_000,
    }),
  );
  return {
    ticket,
    expiresInSeconds: 300,
    hint: "仅在目标原会话调用 comfyui_bind_chat({ticket})，然后在 Studio 设置中明确开启通知。",
  };
}
export async function checkNativeTicket(ticket: unknown) {
  const r = await readRoute();
  if (
    typeof ticket !== "string" ||
    !/^[a-f0-9]{48}$/.test(ticket) ||
    !r?.ticketHash ||
    r.ticketHash !== digest(ticket) ||
    !r.expires ||
    Date.now() >= r.expires
  )
    throw Error("无效或过期的本机授权票据；未建立任何通知绑定。");
  return { ok: true, pendingHostHook: true };
}
export async function acceptNativeTicket(ticket: unknown, conversationId: unknown) {
  if (!validHostId(conversationId)) return false;
  return locked(async () => {
    await checkNativeTicket(ticket);
    await atomic(file(), {
      mode: "conversation",
      id: conversationId,
      revision: fresh(),
      sinceMs: Date.now(),
    });
    return true;
  });
}
export async function watcherProjectAllowed(id: string) {
  const f = process.env.AGY_COMFY_HOST_CONFIG || path.join(homedir(), ".gemini", "config", "config.json");
  try {
    const st = await fs.stat(f);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return false;
    const cfg = JSON.parse((await fs.readFile(f, "utf8")).replace(/^\uFEFF/, ""));
    const entry = cfg?.sidecars?.["agy-comfyui/comfyui-watcher"];
    return entry?.enabled === true && entry.projectId === id;
  } catch {
    return false;
  }
}
// A persisted older operator binding is still valid for NEW submissions; lack of a per-job
// plan never grants permission to send retroactively for existing or imported records.
export async function captureNativeNoticePlan(
  mode: string,
  epoch: string,
  conversation: unknown,
  createdAt: string,
  scope?: string,
): Promise<NativeNoticePlan | undefined> {
  if (mode !== "sidecar_send_message" && mode !== "sidecar_new_conversation") return;
  try {
    const r = await readRoute(),
      t = Date.parse(createdAt);
    if (!r || !Number.isFinite(t) || !Number.isFinite(r.sinceMs) || t < r.sinceMs || !validHostId(r.id))
      return;
    if (mode === "sidecar_send_message" && (r.mode !== "conversation" || r.id !== conversation)) return;
    if (
      mode === "sidecar_new_conversation" &&
      (r.mode !== "project" || !scope || !(await watcherProjectAllowed(r.id)))
    )
      return;
    const bindingTag = digest(JSON.stringify([r.mode, r.id, r.sinceMs, r.revision || "v020"]));
    return { mode, epoch, bindingTag };
  } catch {
    return;
  }
}
export async function permittedShared(mode: string, conversation: unknown, createdAt: string) {
  // Existing helper for inspecting the operator's current route; NOT per-job authorization.
  return !!(await captureNativeNoticePlan(mode, "inspection", conversation, createdAt, "inspection"));
}
