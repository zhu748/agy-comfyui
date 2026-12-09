import { version } from "../../package.json";
import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";

/**
 * Serialized tool-call queue honoring Antigravity MCP Apps limit (max 4 concurrent calls).
 * Three active calls leave space under the host cap; one slot may be a long-lived change wait.
 */
class ConcurrentToolQueue {
  private active = 0;
  private readonly maxConcurrent = 3;
  private queue: Array<() => void> = [];

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    } else this.active += 1;
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next(); // transfer the slot; do not create a race for the next caller
      else this.active -= 1;
    }
  }
}

const rpcQueue = new ConcurrentToolQueue();
// One opaque routing capability per mounted iframe; never in model context,
// global browser storage, URLs, logs or visible HTML.
const randomCode = ()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),x=>x.toString(16).padStart(2,'0')).join('');

let viewCapability=randomCode(), frameInstance=randomCode();
let viewAbort = new AbortController();
export const revealViewCode = () => 'AGY-VIEW-1:' + viewCapability;
export function resumeViewCode(raw: string) {
  const match=/^(?:AGY-VIEW-1:)?([a-f0-9]{32})$/i.exec(raw.trim());
  if (!match) throw Error('视图恢复码格式不正确；未切换。');
  if (match[1].toLowerCase()===viewCapability) throw Error('已在此视图中。');
  viewAbort.abort(); viewAbort=new AbortController(); viewCapability=match[1].toLowerCase();frameInstance=randomCode();
}
const appConnections=new WeakMap<App,Promise<void>>();

export function createStudioApp(
  name: string,
  onHostContext?: (ctx: McpUiHostContext) => void,
): App {
  const app = new App(
    { name, version },
    {},
    { autoResize: true },
  );

  const applyThemeFromContext = (ctx?: McpUiHostContext) => {
    if (!ctx) return;
    if (ctx.theme) {
      applyDocumentTheme(ctx.theme);
      document.documentElement.dataset.theme = ctx.theme;
    }
    if (ctx.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
    if (ctx.styles?.css?.fonts) {
      applyHostFonts(ctx.styles.css.fonts);
    }
    onHostContext?.(ctx);
  };

  app.onhostcontextchanged = (ctx) => {
    applyThemeFromContext(ctx as McpUiHostContext);
  };

  return app;
}

export async function connectStudioApp(
  app: App,
  onHostContext?: (ctx: McpUiHostContext) => void,
): Promise<void> {
  let pending=appConnections.get(app);
  if(!pending){pending=app.connect();appConnections.set(app,pending);}
  await pending;
  const ctx = app.getHostContext();
  if (ctx) {
    if (ctx.theme) {
      applyDocumentTheme(ctx.theme);
      document.documentElement.dataset.theme = ctx.theme;
    }
    if (ctx.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
    if (ctx.styles?.css?.fonts) {
      applyHostFonts(ctx.styles.css.fonts);
    }
    onHostContext?.(ctx);
  }
}

export async function callServerJson<T = any>(
  app: App,
  name: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<T> {
  const scope=viewCapability, viewSignal=viewAbort.signal;
  const active=signal ? AbortSignal.any([viewSignal,signal]) : viewSignal;
  return rpcQueue.run(async () => {
    active.throwIfAborted();
    const res = await app.callServerTool({ name, arguments: args, _meta: { "agy-comfyui/view-capability":scope,"agy-comfyui/frame-instance":frameInstance } }, {signal:active});
    active.throwIfAborted();
    if(scope!==viewCapability)throw Error('视图已恢复；旧请求结果已忽略。');
    const firstText = res.content?.find((c) => c.type === "text")?.text;
    let parsed = res.structuredContent;
    if (!parsed && firstText) {
      try { parsed = JSON.parse(firstText); }
      catch { throw new Error(res.isError ? firstText : `Tool ${name} returned invalid JSON`); }
    }
    if (res.isError) {
      const error = parsed && typeof parsed === 'object' && 'error' in parsed ? parsed.error : undefined;
      throw new Error(typeof error === 'string' ? error : firstText || `Tool ${name} failed`);
    }
    return (parsed ?? {}) as T;
  });
}
