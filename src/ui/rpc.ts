import { version } from "../../package.json";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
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
export class ConcurrentToolQueue {
  private active = 0;
  private readonly maxConcurrent = 3;
  private queue: Array<() => void> = [];

  async run<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve, reject) => {
        const start = () => { signal.removeEventListener("abort", cancel); resolve(); };
        const cancel = () => {
          const index = this.queue.indexOf(start);
          if (index >= 0) this.queue.splice(index, 1);
          reject(signal.reason);
        };
        this.queue.push(start);
        signal.addEventListener("abort", cancel, { once: true });
      });
    } else this.active += 1;
    try {
      signal.throwIfAborted();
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

type AppTransport = NonNullable<Parameters<App["connect"]>[0]>;
// The SDK's default transport logs raw incoming and outgoing messages to the
// browser console. Keep the same parent-only routing and schema validation,
// without logging view capabilities, chat receipts, or workflow contents.
export function studioTransport(view: Window, parent = view.parent): AppTransport {
  let closed = false;
  const receive = (event: MessageEvent) => {
    if (closed || event.source !== parent || event.data?.jsonrpc !== "2.0") return;
    const parsed = JSONRPCMessageSchema.safeParse(event.data);
    if (parsed.success) transport.onmessage?.(parsed.data);
    else transport.onerror?.(new Error("Invalid JSON-RPC message from the MCP Apps host."));
  };
  const transport: AppTransport = {
    async start() { view.addEventListener("message", receive); },
    async send(message) {
      if (closed) throw Error("MCP Apps transport closed.");
      parent.postMessage(message, "*");
    },
    async close() {
      if (closed) return;
      closed = true;
      view.removeEventListener("message", receive);
      transport.onclose?.();
    },
  };
  return transport;
}

export interface StudioAppOptions {
  /** 'panel' for Studio (aux_pane / global), 'inline' for compact chat cards. */
  surface?: "panel" | "inline";
  maxWidth?: number;
  maxHeight?: number;
}

const appOptions = new WeakMap<App, StudioAppOptions>();
const appSizeCleanup = new WeakMap<App, () => void>();
const retiredSizing = new WeakSet<App>();
const appLifetimes = new WeakMap<App, AbortController>();

/** Stop queued and in-flight tool requests, but acknowledge the host's
 * teardown request on the still-open transport. A view-code restore is not a
 * teardown; it resets the view signal while preserving the iframe connection. */
export function retireStudioApp(app: App): void {
  appLifetimes.get(app)?.abort();
  retireStudioSizing(app);
}


/** Quiesce sizing while leaving the transport open to acknowledge host teardown. */
export function retireStudioSizing(app:App):void {
  retiredSizing.add(app);
  appSizeCleanup.get(app)?.();
  appSizeCleanup.delete(app);
}

function containerWidthFromContext(ctx?: McpUiHostContext): number | undefined {
  const dims = ctx?.containerDimensions;
  if (!dims) return undefined;
  if ("width" in dims && typeof dims.width === "number" && Number.isFinite(dims.width)) return dims.width;
  if ("maxWidth" in dims && typeof dims.maxWidth === "number" && Number.isFinite(dims.maxWidth)) return dims.maxWidth;
  return undefined;
}

function updateSurfaceAttribute(ctx?: McpUiHostContext, opts?: StudioAppOptions) {
  const width = containerWidthFromContext(ctx) ?? (typeof window !== "undefined" ? window.innerWidth : undefined);
  const compact =
    opts?.surface === "inline" ||
    (ctx?.displayMode !== "fullscreen" && (width === undefined || width <= 760));
  document.documentElement.dataset.surface = compact ? "compact" : "wide";
}

function startBoundedSizeObserver(app: App, opts: StudioAppOptions): () => void {
  const maxW = opts.maxWidth ?? (opts.surface === "inline" ? 460 : 620);
  const maxH = opts.maxHeight ?? 680;
  let frame: number | undefined;
  let lastW = 0;
  let lastH = 0;

  const measureAndNotify = () => {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      const ctx = app.getHostContext() as McpUiHostContext | undefined;
      updateSurfaceAttribute(ctx, opts);
      // Panels in aux_pane / fullscreen are sized by the host splitter; avoid requesting
      // wider dimensions from inside the iframe so chat & input keep comfortable width.
      const isInline = opts.surface === "inline" || ctx?.displayMode === "inline";
      if (!isInline) return;
      // The generated HTML inserts its bootstrap script before the mounted
      // app. Measuring body.firstElementChild would measure that script (0px).
      const rootEl = document.querySelector("[data-mcp-content]") ?? document.body;
      const prevHeight = document.documentElement.style.height;
      document.documentElement.style.height = "max-content";
      const rawH = Math.ceil((rootEl as HTMLElement).getBoundingClientRect().height);
      document.documentElement.style.height = prevHeight;
      const rawW = Math.ceil(window.innerWidth || maxW);
      const boundedW = Math.min(Math.max(240, rawW), maxW);
      const boundedH = Math.min(Math.max(150, rawH), maxH);
      if (boundedW !== lastW || boundedH !== lastH) {
        lastW = boundedW;
        lastH = boundedH;
        void app.sendSizeChanged({ width: boundedW, height: boundedH }).catch(() => {});
      }
    });
  };

  measureAndNotify();
  const ro = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measureAndNotify);
  ro?.observe(document.documentElement);
  ro?.observe(document.body);
  const content = document.querySelector("[data-mcp-content]");
  if(content)ro?.observe(content);
  window.addEventListener("resize", measureAndNotify);
  return () => {
    if(frame!==undefined)cancelAnimationFrame(frame);
    ro?.disconnect();
    window.removeEventListener("resize", measureAndNotify);
  };
}

export function createStudioApp(
  name: string,
  onHostContext?: (ctx: McpUiHostContext) => void,
  options: StudioAppOptions = {},
): App {
  const app = new App(
    { name, version },
    {},
    { autoResize: false },
  );
  appOptions.set(app, options);
  appLifetimes.set(app, new AbortController());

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
    // Notifications are partial; ext-apps merges them into the host context
    // before invoking this callback. A theme-only update must keep the
    // previous fullscreen mode/container dimensions.
    const context=app.getHostContext() ?? ctx;
    updateSurfaceAttribute(context, options);
    onHostContext?.(context);
  };

  app.onhostcontextchanged = (ctx) => {
    applyThemeFromContext(ctx as McpUiHostContext);
  };

  const origClose = app.close.bind(app);
  app.close = async () => {
    retireStudioApp(app);
    return origClose();
  };

  return app;
}

export async function connectStudioApp(
  app: App,
  onHostContext?: (ctx: McpUiHostContext) => void,
): Promise<void> {
  const opts = appOptions.get(app) ?? {};
  let pending=appConnections.get(app);
  if(!pending){pending=app.connect(studioTransport(window));appConnections.set(app,pending);}
  await pending;
  if(retiredSizing.has(app))return;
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
  updateSurfaceAttribute(ctx, opts);
  appSizeCleanup.get(app)?.();
  appSizeCleanup.set(app, startBoundedSizeObserver(app, opts));
}

export class ServerToolError extends Error {
  constructor(message: string, readonly data: unknown) {
    super(message);
    this.name = "ServerToolError";
  }
}

export async function callServerJson<T = any>(
  app: App,
  name: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
  beforeDispatch?: () => void,
): Promise<T> {
  const scope=viewCapability, frame=frameInstance, viewSignal=viewAbort.signal;
  const lifetime = appLifetimes.get(app)?.signal;
  const signals = [viewSignal, lifetime, signal].filter((candidate): candidate is AbortSignal => !!candidate);
  const active = signals.length === 1 ? viewSignal : AbortSignal.any(signals);
  return rpcQueue.run(async () => {
    beforeDispatch?.();
    const res = await app.callServerTool({ name, arguments: args, _meta: { "agy-comfyui/view-capability":scope,"agy-comfyui/frame-instance":frame } }, {signal:active});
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
      throw new ServerToolError(typeof error === 'string' ? error : firstText || `Tool ${name} failed`, parsed);
    }
    return (parsed ?? {}) as T;
  }, active);
}
