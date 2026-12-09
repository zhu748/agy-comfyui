import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";

/**
 * Serialized tool-call queue honoring Antigravity MCP Apps limit (max 4 concurrent calls).
 * Capped strictly at 2 concurrent calls so polling + user clicks + lazy media loads never collide.
 */
class ConcurrentToolQueue {
  private active = 0;
  private readonly maxConcurrent = 2;
  private queue: Array<() => void> = [];

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

const rpcQueue = new ConcurrentToolQueue();

export function createStudioApp(
  name: string,
  onHostContext?: (ctx: McpUiHostContext) => void,
): App {
  const app = new App(
    { name, version: "0.1.0" },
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
  await app.connect();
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
): Promise<T> {
  return rpcQueue.run(async () => {
    const res = await app.callServerTool({ name, arguments: args });
    const firstText = res.content?.find((c) => c.type === "text")?.text;
    const parsed = firstText ? JSON.parse(firstText) : {};
    if (res.isError) {
      throw new Error(parsed?.error || firstText || `Tool ${name} failed`);
    }
    return parsed as T;
  });
}
