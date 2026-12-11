/** Short-lived stdio discovery only. Never calls a tool, opens a studio, reads an
 * existing home, contacts ComfyUI, or launches the optional Sidecar. */
import { spawn } from "node:child_process";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
const studioUri = "ui://agy-comfyui/studio.html";
const cardUri = "ui://agy-comfyui/inline-card.html";
const mimeType = "text/html;profile=mcp-app";
const batchProgressTool = "comfyui_ui_batch_progress";
const cardTools = ["comfyui_run_workflow", "comfyui_watch_job", batchProgressTool];
const studioTools = ["comfyui_ui_state", "comfyui_ui_job_media", "comfyui_ui_job_action",
  "comfyui_ui_workflow_action", "comfyui_ui_settings_action"];
// This is the published control contract, independent of both the candidate
// server and its generated inventory. New tools may be added; a partial
// runtime must not turn a missing recovery/readback action into the new norm.
const modelTools = `
  attach_job batch_control bind_chat cancel_job check_update connect control create_receipt
  debug_log delete_workflow find_submission forget_asset get_job get_media get_outputs get_preview
  get_queue get_settings get_workflow import_workflow list_jobs list_models list_nodes list_workflows
  open_panel output_path read_completion restore_legacy retry_job run_workflow snapshot system_info
  update_plugin update_settings update_workflow upload_media validate_workflow wait_job watch_job workflow_skill
`.trim().split(/\s+/).map(name => "comfyui_" + name);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const hasCommand = (handlers, command) => Array.isArray(handlers) &&
  handlers.some(h => h?.type === "command" && h.command === command && Number.isFinite(h.timeout) && h.timeout > 0);
const matchesTool = (matcher, tool) => {
  if (typeof matcher !== "string") return false;
  if (matcher === "" || matcher === "*") return true;
  try { return new RegExp(matcher).test(tool); } catch { return false; }
};

export const comfySidecarManifest = "sidecars/comfyui-watcher/sidecar.json";
export const comfySidecarRuntime = "dist/sidecar.mjs";

export function comfySidecarBindingErrors(definition) {
  const label = comfySidecarManifest;
  if (!isObject(definition)) return [label + " must contain a JSON object."];
  const errors = [];
  for (const key of ["display_name", "description"]) {
    if (typeof definition[key] !== "string" || !definition[key].trim())
      errors.push(label + " must define a non-empty " + key + ".");
  }
  if (definition.command !== "node" || !Array.isArray(definition.args) ||
      definition.args.length !== 1 || definition.args[0] !== "../../" + comfySidecarRuntime)
    errors.push(label + " must launch node ../../" + comfySidecarRuntime + " with no extra arguments.");
  if (definition.restart_policy !== "on-failure")
    errors.push(label + " must use the on-failure restart policy.");
  return errors;
}

export function comfyHookBindingErrors(hooks) {
  const errors = [];
  // This is a release invariant, not a substitute for agy plugin validate's
  // general host schema. A syntactically valid but missing/disabled group can
  // render the workflow safety hook or notification binding inoperative.
  const group = isObject(hooks) && hooks["comfyui-events"];
  if (!isObject(group) || (group.enabled !== undefined && group.enabled !== true)) {
    errors.push('hooks.json must define the enabled "comfyui-events" group.');
    return errors;
  }
  const command = "node ./dist/hook.mjs";
  for (const event of ["SessionStart", "PreInvocation"]) {
    if (!hasCommand(group[event], command))
      errors.push(`hooks.json.comfyui-events.${event} must directly include ${command}.`);
  }
  for (const [event, tool, expected] of [
    ["PreToolUse", "run_command", command],
    ["PostToolUse", "mcp_agy-comfyui_comfyui_comfyui_bind_chat", "node ./dist/scoped/hook.mjs"],
  ]) {
    if (!Array.isArray(group[event]) || !group[event].some(
      row => matchesTool(row?.matcher, tool) && hasCommand(row?.hooks, expected),
    ))
      errors.push(`hooks.json.comfyui-events.${event} must match ${tool} and include ${expected}.`);
  }
  return errors;
}

// The native CLI validates the general manifest schema; an intentionally
// disabled server or hidden tool is valid there. Discovery here launches an
// isolated child directly, so check the host-facing configuration separately.
export function comfyMcpBindingErrors(config) {
  const spec = config?.mcpServers;
  const cfg = spec?.comfyui;
  const errors = [];
  if (!isObject(spec) || Object.keys(spec).length !== 1 || !isObject(cfg) ||
      cfg.command !== "node" || !Array.isArray(cfg.args) || cfg.args.length !== 1 ||
      cfg.args[0] !== "${PLUGIN_ROOT}/dist/mcp-server.mjs" || cfg.env?.AGY_COMFYUI_NATIVE_HOST !== "1")
    return ["Expected one canonical local stdio entrypoint in mcp_config.json."];
  if (cfg.disabled !== undefined && cfg.disabled !== false)
    errors.push("The ComfyUI MCP server must not be disabled in the release configuration.");
  if (cfg.disabledTools !== undefined && (!Array.isArray(cfg.disabledTools) || cfg.disabledTools.length))
    errors.push("The release configuration must not hide ComfyUI MCP tools with disabledTools.");
  if (cfg.enabledTools !== undefined)
    errors.push("The release configuration must not restrict discovery with an enabledTools allowlist.");
  if (cfg.env?.AGY_COMFYUI_PLUGIN_DATA !== "${PLUGIN_DATA}")
    errors.push("Expected AGY_COMFYUI_PLUGIN_DATA to bind the host's ${PLUGIN_DATA} in mcp_config.json.");
  if (!isObject(cfg.env) || Object.keys(cfg.env).some(k => !["AGY_COMFYUI_NATIVE_HOST", "AGY_COMFYUI_PLUGIN_DATA"].includes(k)))
    errors.push("The bundled MCP environment must contain only the two published host bindings; remove extra launch or data overrides.");
  if (!isObject(cfg.tools) || cfg.tools.comfyui_wait_job?.background !== "always")
    errors.push("Expected comfyui_wait_job to be configured for background execution.");
  return errors;
}

export async function verifyRuntime(stage, expectedVersion) {
  const config = JSON.parse(await readFile(path.join(stage, "mcp_config.json"), "utf8"));
  const errors = comfyMcpBindingErrors(config);
  if (errors.length) throw Error(errors.join(" "));
  const cfg = config.mcpServers.comfyui;
  const hasBatchProgress = Object.hasOwn(cfg.tools, batchProgressTool);
  const expectedTools = new Set([...modelTools, ...studioTools, ...Object.keys(cfg.tools)]);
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
    // SDK clients can withhold discovery when a server did not advertise the
    // capability, even if a raw JSON-RPC request would happen to work.
    for (const capability of ["tools", "resources"]) {
      const advertised = hello.capabilities?.[capability];
      if (!advertised || typeof advertised !== "object" || Array.isArray(advertised))
        throw Error("Staged MCP did not advertise its discovery capability: " + capability);
    }
    send({ method: "notifications/initialized" });
    const tools = await call("tools/list");
    if (!Array.isArray(tools?.tools) || tools.nextCursor)
      throw Error("Expected a complete staged MCP tool inventory in one response.");
    const names = new Set(tools.tools.map(t => t?.name));
    if ([...names].some(name => typeof name !== "string" || !name) || names.size !== tools.tools.length)
      throw Error("Staged MCP tool inventory has missing or duplicate names.");
    for (const name of expectedTools) {
      if (!names.has(name))
        throw Error("Staged MCP is missing required integration tool: " + name);
    }
    if (tools.tools.some((t) => /^comfyui_session_/.test(t.name)))
      throw Error("Duplicate tool family in integrated release.");
    const portals = tools.tools.filter((t) =>
      (t._meta?.["com.google.antigravity/ui"]?.entrypoints || []).some(
        (x) => x.type === "global" || x.type === "aux_pane",
      ),
    );
    const entries = portals[0]?._meta?.["com.google.antigravity/ui"]?.entrypoints ?? [];
    if (portals.length !== 1 || portals[0].name !== "comfyui_open_panel" ||
        portals[0]._meta?.ui?.resourceUri !== studioUri ||
        entries.filter(e => e?.type === "global").length !== 1 ||
        entries.filter(e => e?.type === "aux_pane").length !== 1)
      throw Error("Expected only the existing Studio as a native navigation entrypoint.");
    // A valid, readable HTML resource is not enough. The host locates it
    // from each tool's metadata; dangling, mismatched, or missing bindings
    // can hide the app or accidentally expose an app-only action to the model.
    for (const tool of tools.tools) {
      const ui = tool._meta?.ui;
      const uri = ui?.resourceUri;
      const legacyUri = tool._meta?.["ui/resourceUri"];
      const backgroundWait = tool.name === "comfyui_wait_job";
      const appOnly = studioTools.includes(tool.name) || tool.name === batchProgressTool;
      const expected = cardTools.includes(tool.name) || (backgroundWait && !hasBatchProgress) ? cardUri :
        appOnly || tool.name === "comfyui_open_panel" ? studioUri : undefined;
      if ((expected !== undefined && (uri !== expected || legacyUri !== expected)) ||
          (backgroundWait && hasBatchProgress && (uri !== undefined || legacyUri !== undefined)) ||
          (uri !== undefined && uri !== cardUri && uri !== studioUri) ||
          (legacyUri !== undefined && legacyUri !== uri))
        throw Error("Staged MCP App binding is missing or inconsistent: " + tool.name);
      if ((appOnly && (!Array.isArray(ui?.visibility) || ui.visibility.length !== 1 || ui.visibility[0] !== "app")) ||
          (!appOnly && expectedTools.has(tool.name) && ui?.visibility !== undefined &&
            (!Array.isArray(ui.visibility) || !ui.visibility.includes("model"))))
        throw Error("Staged MCP App visibility does not match its role: " + tool.name);
    }
    const resources = await call("resources/list");
    const appResources =
      resources?.resources?.filter((r) => r.mimeType === mimeType) || [];
    if (appResources.length !== 2 || resources.nextCursor)
      throw Error("Expected exactly one Studio and one inline card.");
    for (const name of ["studio", "inline-card"]) {
      const uri = "ui://agy-comfyui/" + name + ".html";
      if (!appResources.some((r) => r.uri === uri))
        throw Error("Missing bundled MCP App resource: " + uri);
      const expectedFile = path.join(stage, "dist", "ui", name + ".html");
      const expectedHtml = await readFile(expectedFile, "utf8").catch(() => {
        throw Error("Missing packaged app HTML: " + uri);
      });
      const resource = await call("resources/read", { uri });
      const content = resource?.contents?.[0];
      if (resource?.contents?.length !== 1 || content?.uri !== uri ||
          content.mimeType !== mimeType || !/<html\b/i.test(expectedHtml) || content.text !== expectedHtml)
        throw Error("Served MCP App does not match packaged HTML: " + uri);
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
