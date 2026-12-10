/** Short-lived stdio discovery only. Never calls a tool, opens a studio, reads an
 * existing home, contacts ComfyUI, or launches the optional Sidecar. */
import { spawn } from "node:child_process";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
export async function verifyRuntime(stage, expectedVersion) {
  const spec = JSON.parse(await readFile(path.join(stage, "mcp_config.json"), "utf8")).mcpServers;
  const cfg = spec?.comfyui;
  if (
    !cfg ||
    Object.keys(spec).length !== 1 ||
    cfg.command !== "node" ||
    !Array.isArray(cfg.args) ||
    cfg.args.length !== 1 ||
    cfg.args[0] !== "${PLUGIN_ROOT}/dist/mcp-server.mjs" ||
    cfg.env?.AGY_COMFYUI_NATIVE_HOST !== "1"
  )
    throw Error("Expected one canonical local stdio entrypoint in mcp_config.json.");
  if (cfg.env?.AGY_COMFYUI_PLUGIN_DATA !== "${PLUGIN_DATA}")
    throw Error("Expected AGY_COMFYUI_PLUGIN_DATA to bind the host's ${PLUGIN_DATA} in mcp_config.json.");
  const configuredEntry = cfg.args[0].replace("${PLUGIN_ROOT}", stage);
  const dir = await mkdtemp(path.join(tmpdir(), "agy-runtime-preflight-"));
  const env = {
    PATH: path.dirname(process.execPath),
    HOME: dir,
    USERPROFILE: dir,
    LOCALAPPDATA: dir,
    APPDATA: dir,
    XDG_CONFIG_HOME: dir,
    XDG_CACHE_HOME: dir,
    XDG_DATA_HOME: dir,
    AGY_COMFYUI_NATIVE_HOST: cfg.env.AGY_COMFYUI_NATIVE_HOST,
    AGY_COMFYUI_PLUGIN_DATA: path.join(dir, "plugin-data"),
    AGY_COMFYUI_PREFLIGHT: "1",
    AGY_COMFYUI_NO_POINTER: "1",
    AGY_COMFYUI_DATA_DIR: path.join(dir, "shared"),
    AGY_COMFY_HOME: path.join(dir, "studio"),
    TMPDIR: dir,
    TMP: dir,
    TEMP: dir,
  };
  if (process.platform === "win32" && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  let child,
    exit,
    stopped = false,
    seq = 0,
    remaining = "";
  const pending = new Map();
  const rejectAll = (why) => {
    stopped = true;
    for (const fn of pending.values()) fn(Error(why));
    pending.clear();
  };
  try {
    child = spawn(process.execPath, [configuredEntry], {
      cwd: dir,
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    exit = new Promise((r) => child.once("close", r));
    child.once("error", () => rejectAll("Staged MCP server could not start."));
    child.once("close", () => rejectAll("Staged MCP server stopped before initialization completed."));
    child.stdin.on("error", () => rejectAll("Staged MCP input closed."));
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (block) => {
      remaining += block;
      if (remaining.length > 8 * 1024 * 1024) {
        rejectAll("Staged MCP output exceeds its preflight limit.");
        child.kill();
        return;
      }
      for (let pos; (pos = remaining.indexOf("\n")) >= 0; ) {
        const line = remaining.slice(0, pos);
        remaining = remaining.slice(pos + 1);
        if (!line.trim()) continue;
        try {
          const x = JSON.parse(line);
          if (x.id !== null && x.id !== undefined)
            pending.get(x.id)?.(
              x.error ? Error("Staged MCP rejected a discovery request.") : null,
              x.result,
            );
        } catch {
          rejectAll("Staged MCP returned invalid JSON.");
          child.kill();
          return;
        }
      }
    });
    const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
    const call = (method, params = {}) =>
      new Promise((ok, no) => {
        if (stopped) {
          no(Error("Staged MCP stopped during preflight."));
          return;
        }
        const id = ++seq,
          timer = setTimeout(() => {
            pending.delete(id);
            no(Error("Staged MCP preflight timed out: " + method));
          }, 15000);
        pending.set(id, (e, v) => {
          clearTimeout(timer);
          pending.delete(id);
          e ? no(e) : ok(v);
        });
        send({ id, method, params });
      });
    const hello = await call("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "agy-comfyui-release-preflight", version: "1.0.0" },
    });
    if (hello?.serverInfo?.name !== "agy-comfyui" || hello.serverInfo.version !== expectedVersion)
      throw Error(
        "Staged MCP identity/version does not match plugin.json " +
          expectedVersion +
          ". Rebuild or extract the correct complete release; no plugin installed.",
      );
    send({ method: "notifications/initialized" });
    const tools = await call("tools/list");
    for (const name of [
      "comfyui_control",
      "comfyui_run_workflow",
      "comfyui_bind_chat",
      "comfyui_open_panel",
      "comfyui_find_submission",
    ]) {
      if (!tools?.tools?.some((t) => t.name === name))
        throw Error("Staged MCP is missing required integration tool: " + name);
    }
    if (tools.tools.some((t) => /^comfyui_session_/.test(t.name)))
      throw Error("Duplicate tool family in integrated release.");
    const portals = tools.tools.filter((t) =>
      (t._meta?.["com.google.antigravity/ui"]?.entrypoints || []).some(
        (x) => x.type === "global" || x.type === "aux_pane",
      ),
    );
    if (portals.length !== 1 || portals[0].name !== "comfyui_open_panel")
      throw Error("Expected only the existing Studio as a native navigation entrypoint.");
    const resources = await call("resources/list");
    const appResources =
      resources?.resources?.filter((r) => r.mimeType === "text/html;profile=mcp-app") || [];
    if (appResources.length !== 2) throw Error("Expected exactly one Studio and one inline card.");
    for (const name of ["studio", "inline-card"]) {
      const uri = "ui://agy-comfyui/" + name + ".html";
      if (!resources?.resources?.some((r) => r.uri === uri && r.mimeType === "text/html;profile=mcp-app"))
        throw Error("Missing bundled MCP App resource: " + uri);
      const resource = await call("resources/read", { uri });
      if (typeof resource?.contents?.[0]?.text !== "string" || !/<html\b/i.test(resource.contents[0].text))
        throw Error("Unreadable MCP App resource: " + uri);
    }
  } finally {
    if (child && exit) {
      child.stdin.end();
      const kill = setTimeout(() => child.kill("SIGKILL"), 1800);
      try {
        await exit;
      } finally {
        clearTimeout(kill);
      }
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
