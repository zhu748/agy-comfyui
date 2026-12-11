// Root conversation IDs are labels supplied by the host, not reusable credentials. Never persist
// a private legacy capability or derive one from a chat ID. Every MCP stdio instance owns its map.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { dataHome, KEY } from "../scoped/service/common.js";
import { validHostId } from "../scoped/service/operator.js";

export type StudioContext = { contextId: string; sessionKey?: string; ownerAvailable?: boolean };
export type ContextExtra = { _meta?: Record<string, unknown> };
const rootMeta = "antigravity.google/root_conversation_id";
const viewMeta = "agy-comfyui/view-capability";
export const inlineWatchMeta = "agy-comfyui/inline-watch";
const inlineWatchTtlMs = 4 * 60 * 60 * 1000 + 60 * 1000;
const resultProgressTtlMs = 61 * 60 * 1000;
const inlineWatchPattern = /^([1-9][0-9]{12})\.([a-f0-9]{64})$/;
const privateKey = () => randomBytes(32);
const mac = (key: Buffer, label: string) => createHmac("sha256", key).update(label).digest("hex");

export class StudioContexts {
  readonly base: string;
  private readonly nativeHost: boolean;
  private readonly connection = privateKey();
  private seed?: Promise<Buffer>;
  private readonly attached = new Map<string, string>();

  constructor(base = dataHome(), options: { nativeHost?: boolean } = {}) {
    this.base = path.resolve(base);
    this.nativeHost = options.nativeHost ?? process.env.AGY_COMFYUI_NATIVE_HOST === "1";
  }
  /** This metadata is authoritative only inside an operator-controlled host launch, never as a tool argument. */
  trustedConversationId(extra?: ContextExtra) {
    const cid = extra?._meta?.[rootMeta];
    return this.nativeHost && validHostId(cid) ? cid : undefined;
  }
  // The originating result can delegate progress for one exact job or ordered
  // job set. Keep the private single-job token distinct from a result fallback.
  async issueInlineWatch(target: string | readonly string[], owner: string, now = Date.now()) {
    const expiry = now + (typeof target==="string"?inlineWatchTtlMs:resultProgressTtlMs);
    const signature = mac(await this.signingSeed(), JSON.stringify([inlineWatchMeta, target, owner, expiry]));
    return `${expiry}.${signature}`;
  }

  async verifyInlineWatch(token: unknown, target: string | readonly string[], owner: string, now = Date.now()) {
    const match = typeof token === "string" && inlineWatchPattern.exec(token);
    if (!match) return false;
    const expiry = Number(match[1]);
    if (expiry <= now || expiry > now + (typeof target==="string"?inlineWatchTtlMs:resultProgressTtlMs)) return false;
    const expected = mac(await this.signingSeed(), JSON.stringify([inlineWatchMeta, target, owner, expiry]));
    return timingSafeEqual(Buffer.from(match[2], "hex"), Buffer.from(expected, "hex"));
  }
  // Equality evidence for an already authorized archival read. Never use
  // this token as a capability to read or submit a job in another context.
  async retrySourceRevision(sourceFingerprint: string, owner: string) {
    return mac(await this.signingSeed(), JSON.stringify(['native-retry-source/v1', owner, sourceFingerprint]));
  }

  private async signingSeed() {
    if (!this.seed)
      this.seed = this.loadSeed().catch((e) => {
        this.seed = undefined;
        throw e;
      });
    return this.seed;
  }
  private async loadSeed() {
    // Only used for stable native job ownership, never to derive an old workspace capability.
    const p = path.join(this.base, "operator"),
      file = path.join(p, "context-owner-v1.key");
    await fs.mkdir(p, { recursive: true, mode: 0o700 });
    const bytes = privateKey();
    try {
      await fs.writeFile(file, bytes, { flag: "wx", mode: 0o600 });
      return bytes;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    for (let i = 0; i < 5; i++) {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > 32) throw Error("本机任务身份记录异常；未授予访问权限。");
      const stored = await fs.readFile(file);
      if (stored.length === 32) return stored;
      if (stored.length !== 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw Error("本机任务身份记录未就绪；请重试，勿覆盖数据。");
  }
  private async coordinate(extra?: ContextExtra) {
    const native = this.trustedConversationId(extra);
    if (native) return { id: "h:" + mac(await this.signingSeed(), "host:" + native), implicit: true };
    const view = extra?._meta?.[viewMeta];
    if (typeof view === "string" && KEY.test(view)) {
      const id = "v:" + mac(await this.signingSeed(), "view-capability:" + view);
      const frame = extra?._meta?.["agy-comfyui/frame-instance"];
      // A caller intentionally restoring its native owner capability must not also inherit
      // a prior frame's separately approved legacy workspace. This label is never exported.
      const linkId =
        typeof frame === "string" && KEY.test(frame) && frame !== view
          ? mac(this.connection, "frame:" + id + ":" + frame)
          : null;
      return { id, implicit: true, linkId };
    }
    const untrusted = extra?._meta?.[rootMeta];
    if (this.nativeHost) {
      // An App that fails to forward either label is not a safe implicit audience.
      // Callers may always use a known old key explicitly for a read; don't share an anonymous link.
      return { id: "u:" + privateKey().toString("hex"), implicit: false };
    }
    const hint = validHostId(untrusted) ? untrusted : "";
    return { id: "c:" + mac(this.connection, "stdio:" + hint), implicit: true };
  }
  private async checkKnown(key: unknown) {
    if (typeof key !== "string" || !KEY.test(key)) throw Error("需要原 32 位工作室会话键。");
    // Single addressed directory. Never enumerate studios or infer another user's capability.
    const root = path.join(this.base, "studios"),
      d = path.join(root, key),
      f = path.join(d, "state.json");
    try {
      const [rd, st, file] = await Promise.all([fs.lstat(root), fs.lstat(d), fs.lstat(f)]);
      if (!rd.isDirectory() || !st.isDirectory() || !file.isFile()) throw Error();
    } catch {
      throw Error("未找到可恢复的原工作室；请核对原会话键和本地数据根。");
    }
    return key;
  }
  async resolve(extra?: ContextExtra, presentedSessionKey?: string): Promise<StudioContext> {
    const c = await this.coordinate(extra);
    const linkId = c.linkId === undefined ? c.id : c.linkId;
    const sessionKey =
      presentedSessionKey === undefined
        ? c.implicit && linkId
          ? this.attached.get(linkId)
          : undefined
        : await this.checkKnown(presentedSessionKey);
    return {
      contextId: c.id,
      ...(c.implicit ? {} : { ownerAvailable: false }),
      ...(sessionKey ? { sessionKey } : {}),
    };
  }
  async link(extra: ContextExtra | undefined, presentedSessionKey: string): Promise<StudioContext> {
    const c = await this.coordinate(extra);
    const linkId = c.linkId === undefined ? c.id : c.linkId;
    if (!c.implicit || !linkId)
      throw Error(
        "宿主未传递可信会话或当前面板的临时标记。未关联旧数据；请在原会话执行或显式出示原会话键。",
      );
    const sessionKey = await this.checkKnown(presentedSessionKey);
    if (!this.attached.has(linkId) && this.attached.size >= 1024)
      throw Error("当前 MCP 连接的关联数达到上限。请先解除不再使用的关联或重新连接。");
    this.attached.set(linkId, sessionKey);
    return { contextId: c.id, sessionKey };
  }
  async unlink(extra?: ContextExtra): Promise<StudioContext> {
    const c = await this.coordinate(extra);
    const linkId = c.linkId === undefined ? c.id : c.linkId;
    if (linkId) this.attached.delete(linkId);
    return { contextId: c.id, ...(c.implicit ? {} : { ownerAvailable: false }) };
  }
}
