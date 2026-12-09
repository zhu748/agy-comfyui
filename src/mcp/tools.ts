import {
  RESOURCE_MIME_TYPE,
  RESOURCE_URI_META_KEY,
} from "@modelcontextprotocol/ext-apps/server";
import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ComfyClient } from "../comfyui/client.js";
import { selectBestComfyEndpoint } from "../comfyui/discovery.js";
import type { ComfyWsMonitor } from "../comfyui/ws-monitor.js";
import { assertPathAuthorized, guessMimeType } from "../config/paths.js";
import type { JobManager } from "../jobs/job-manager.js";
import { isTerminal } from "../jobs/job-manager.js";
import { logger } from "../shared/logger.js";
import type { ComfyJob, PluginSettings, WorkflowRecord } from "../shared/types.js";
import type { PluginStore } from "../store/store.js";
import { gatherAnalyzeContext, validateWorkflow } from "../workflows/analyze.js";
import { findApiConnectedComponents } from "../workflows/graph.js";
import { applyWorkflowParams } from "../workflows/params.js";
import {
  ensureWorkflowSkillPack,
  listSkillPackFiles,
  readSkillPackFile,
  writeSkillPackFile,
} from "../workflows/skillpack.js";
import {
  exportWorkflowPresetZip,
  importWorkflowJson,
  importWorkflowPresetZip,
} from "../workflows/transfer.js";
import {
  INLINE_CARD_RESOURCE_URI,
  loadUiHtml,
  STUDIO_RESOURCE_URI,
} from "./ui-bridge.js";

const MAX_INLINE_IMAGE_BYTES = 512 * 1024;
const MAX_APP_MEDIA_BYTES = 700 * 1024; // Keeps base64 CallToolResult strictly under 1 MiB host cap

export interface ToolRuntimeContext {
  store: PluginStore;
  client: ComfyClient;
  ws: ComfyWsMonitor;
  jobManager: JobManager;
}

function getRootConversationId(extra: { _meta?: Record<string, unknown> }): string | undefined {
  const meta = extra?._meta;
  if (!meta) return undefined;
  const val = meta["antigravity.google/root_conversation_id"] || meta.conversationId;
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

function summarizeJobForModel(job: ComfyJob, includePreview = false) {
  return {
    id: job.id,
    promptId: job.promptId,
    workflowId: job.workflowId,
    workflowName: job.workflowName,
    conversationId: job.conversationId,
    mode: job.mode,
    status: job.status,
    progress: {
      percent: job.progress.percent,
      isDeterminate: job.progress.isDeterminate,
      label: job.progress.label,
      step: job.progress.step,
      maxSteps: job.progress.maxSteps,
      currentNodeId: job.progress.currentNodeId,
      currentNodeTitle: job.progress.currentNodeTitle,
      currentNodeType: job.progress.currentNodeType,
      queuePosition: job.progress.queuePosition,
      executedNodeCount: job.progress.executedNodeCount,
      totalNodes: job.progress.totalNodes,
    },
    outputs: job.outputs.map((o) => ({
      id: o.id,
      filename: o.filename,
      subfolder: o.subfolder,
      type: o.type,
      kind: o.kind,
      mimeType: o.mimeType,
      sizeBytes: o.sizeBytes,
      localPath: o.localPath,
    })),
    error: job.error,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    durationMs: job.durationMs,
    ...(includePreview && job.preview ? { preview: job.preview } : {}),
  };
}

function summarizeWorkflowForUi(wf: WorkflowRecord, skillFiles: string[]) {
  return {
    id: wf.id,
    name: wf.name,
    category: wf.category,
    tags: wf.tags,
    description: wf.description,
    sourceFormat: wf.sourceFormat,
    nodeCount: Object.keys(wf.apiPrompt).length,
    params: wf.params,
    loadArea: wf.loadArea,
    skillId: wf.skillId,
    skillFiles,
    verified: wf.verified,
    notes: wf.notes,
    updatedAt: wf.updatedAt,
  };
}

function buildImageContentBlocks(job: ComfyJob): Array<{ type: "image"; data: string; mimeType: string }> {
  const blocks: Array<{ type: "image"; data: string; mimeType: string }> = [];
  for (const out of job.outputs) {
    if (out.kind !== "image" || !out.localPath) continue;
    try {
      const stat = fs.statSync(out.localPath);
      if (stat.size > MAX_INLINE_IMAGE_BYTES) continue;
      const buf = fs.readFileSync(out.localPath);
      blocks.push({
        type: "image",
        data: buf.toString("base64"),
        mimeType: out.mimeType || guessMimeType(out.filename),
      });
      if (blocks.length >= 2) break;
    } catch {
      // skip unreadable image
    }
  }
  return blocks;
}

function jsonTextResult(payload: unknown, extraBlocks: Array<any> = [], isError = false) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(payload, null, 2) },
      ...extraBlocks,
    ],
    ...(isError ? { isError: true } : {}),
  };
}

function parseWorkflowInput(input: string | Record<string, unknown>): Record<string, any> {
  if (typeof input === "string") {
    return JSON.parse(input) as Record<string, any>;
  }
  return input as Record<string, any>;
}

async function resolveLoadAreaMedia(
  ctx: ToolRuntimeContext,
  loadAreaOverrides: Record<string, string> | undefined,
): Promise<Record<string, string>> {
  if (!loadAreaOverrides) return {};
  const mapped: Record<string, string> = {};
  const allowedDirs = ctx.store.getAuthorizedDirs();

  for (const [slotOrKey, value] of Object.entries(loadAreaOverrides)) {
    if (!value) continue;
    // If value is a local existing file path, validate and upload to ComfyUI input
    if (path.isAbsolute(value) || value.includes("/") || value.includes("\\")) {
      if (fs.existsSync(value)) {
        const safePath = assertPathAuthorized(value, allowedDirs);
        const buf = fs.readFileSync(safePath);
        const uploaded = await ctx.client.uploadMedia(buf, path.basename(safePath), {
          type: "input",
          overwrite: false,
        });
        mapped[slotOrKey] = uploaded.subfolder
          ? `${uploaded.subfolder}/${uploaded.name}`
          : uploaded.name;
        continue;
      }
    }
    mapped[slotOrKey] = value;
  }
  return mapped;
}

async function emitProgressIfSubscribed(
  extra: { _meta?: Record<string, unknown>; sendNotification?: (n: any) => Promise<void> },
  job: ComfyJob,
): Promise<void> {
  const token = extra?._meta?.progressToken;
  if ((typeof token !== "string" && typeof token !== "number") || !extra.sendNotification) {
    return;
  }
  const progress = job.progress.percent ?? job.progress.step ?? 0;
  const total = job.progress.percent !== null ? 100 : (job.progress.maxSteps || 100);
  try {
    await extra.sendNotification({
      method: "notifications/progress",
      params: {
        progressToken: token,
        progress,
        total,
        message: job.progress.label,
      },
    });
  } catch {
    // client may not keep notification pipe open
  }
}

function registerAppResource(
  server: McpServer,
  name: string,
  uri: string,
  config: { description?: string },
  readCallback: () => Promise<any>,
) {
  return server.registerResource(
    name,
    uri,
    { mimeType: RESOURCE_MIME_TYPE, ...config },
    readCallback,
  );
}

function registerAppTool<TInput extends z.ZodType>(
  server: McpServer,
  name: string,
  config: {
    title?: string;
    description?: string;
    inputSchema: TInput;
    _meta: Record<string, any>;
  },
  cb: ToolCallback<TInput>,
) {
  const uiMeta = config._meta?.ui as { resourceUri?: string } | undefined;
  const meta = {
    ...config._meta,
    ...(uiMeta?.resourceUri && !(RESOURCE_URI_META_KEY in config._meta)
      ? { [RESOURCE_URI_META_KEY]: uiMeta.resourceUri }
      : {}),
  };
  return server.registerTool(name, { ...config, _meta: meta }, cb);
}

export function registerComfyTools(server: McpServer, ctx: ToolRuntimeContext): void {
  // 1. Register MCP App UI Resources
  registerAppResource(
    server,
    "ComfyUI Studio",
    STUDIO_RESOURCE_URI,
    {
      description: "ComfyUI Studio full interactive panel (Task Queue, Workflows, Assets, Settings).",
    },
    async () => ({
      contents: [
        {
          uri: STUDIO_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: loadUiHtml("studio.html"),
          _meta: {
            ui: {
              prefersBorder: true,
              csp: {
                connectDomains: [],
                resourceDomains: [],
              },
            },
          },
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "ComfyUI Inline Job Card",
    INLINE_CARD_RESOURCE_URI,
    {
      description: "Compact real-time ComfyUI progress & output card displayed inline in conversation.",
    },
    async () => ({
      contents: [
        {
          uri: INLINE_CARD_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: loadUiHtml("inline-card.html"),
          _meta: {
            ui: {
              prefersBorder: true,
              csp: {
                connectDomains: [],
                resourceDomains: [],
              },
            },
          },
        },
      ],
    }),
  );

  // 2. Model-Visible Tools (17 structured tools)

  server.registerTool(
    "comfyui_connect",
    {
      title: "Connect to Local ComfyUI",
      description:
        "Auto-detect or connect to local ComfyUI Desktop (via Windows port-locks & common local ports 8188/8000) and start persistent WebSocket monitoring.",
      inputSchema: z.object({
        url: z.string().optional().describe("Explicit ComfyUI HTTP URL, e.g. http://127.0.0.1:8188"),
        autoDetect: z.boolean().optional().default(true).describe("Auto-scan Comfy Desktop port locks and common ports"),
        allowRemote: z.boolean().optional().describe("Allow non-loopback host (default false)"),
      }),
    },
    async ({ url, autoDetect, allowRemote }) => {
      const settings = ctx.store.getSettings();
      const useAllowRemote = allowRemote ?? settings.allowRemote;
      let targetUrl = url || settings.comfyUrl;
      let discoveryResult;

      if (autoDetect !== false && !url) {
        discoveryResult = await selectBestComfyEndpoint({
          preferredUrl: settings.comfyUrl,
          allowRemote: useAllowRemote,
        });
        if (discoveryResult.selected) {
          targetUrl = discoveryResult.selected.url;
        }
      }

      ctx.client.setEndpoint(targetUrl, useAllowRemote);
      ctx.ws.setEndpoint(targetUrl, useAllowRemote);
      ctx.ws.start();

      ctx.store.updateSettings({
        comfyUrl: ctx.client.getBaseUrl(),
        allowRemote: useAllowRemote,
        ...(autoDetect !== undefined ? { autoDetect } : {}),
      });

      let systemStats;
      let reachable = false;
      let error: string | undefined;
      try {
        systemStats = await ctx.client.getSystemStats();
        reachable = true;
        await ctx.jobManager.reconcileActiveJobs();
      } catch (err: any) {
        error = err?.message || String(err);
      }

      return jsonTextResult(
        {
          connected: reachable,
          url: ctx.client.getBaseUrl(),
          ws: ctx.ws.getStatus(),
          systemStats,
          discovered: discoveryResult?.candidates,
          ...(error ? { error } : {}),
        },
        [],
        !reachable,
      );
    },
  );

  server.registerTool(
    "comfyui_system_info",
    {
      title: "ComfyUI System & Queue Info",
      description:
        "Inspect local ComfyUI GPU/VRAM/RAM stats, server version, queue counts, WebSocket status, and active agy-comfyui job counts.",
      inputSchema: z.object({}),
    },
    async () => {
      ctx.store.syncIfModifiedExternally();
      const stats = await ctx.client.getSystemStats();
      const features = await ctx.client.getFeatures();
      const queue = await ctx.client.getQueue();
      const jobs = ctx.store.listJobs();

      return jsonTextResult({
        url: ctx.client.getBaseUrl(),
        ws: ctx.ws.getStatus(),
        systemStats: stats,
        features,
        queue: {
          runningCount: queue.queue_running?.length || 0,
          pendingCount: queue.queue_pending?.length || 0,
        },
        jobsSummary: {
          running: jobs.filter((j) => j.status === "running").length,
          queued: jobs.filter((j) => j.status === "queued").length,
          completed: jobs.filter((j) => j.status === "completed").length,
          failed: jobs.filter((j) => j.status === "failed").length,
        },
      });
    },
  );

  server.registerTool(
    "comfyui_list_models",
    {
      title: "List Local ComfyUI Models",
      description:
        "List available model folders (when type omitted) or model filenames in a specific ComfyUI model folder (checkpoints, loras, vae, diffusion_models, text_encoders, etc.).",
      inputSchema: z.object({
        type: z.string().optional().describe("Model folder name, e.g. checkpoints, loras, vae, diffusion_models"),
        search: z.string().optional().describe("Optional case-insensitive substring filter"),
        limit: z.number().int().min(1).max(300).optional().default(80),
      }),
    },
    async ({ type, search, limit }) => {
      if (!type) {
        const folders = await ctx.client.getModelTypes();
        return jsonTextResult({ folders });
      }
      let items = await ctx.client.getModels(type);
      if (search) {
        const q = search.toLowerCase();
        items = items.filter((m) => m.toLowerCase().includes(q));
      }
      const total = items.length;
      return jsonTextResult({
        type,
        total,
        showing: Math.min(total, limit),
        models: items.slice(0, limit),
      });
    },
  );

  server.registerTool(
    "comfyui_list_nodes",
    {
      title: "Search Installed ComfyUI Nodes",
      description:
        "Search installed ComfyUI node types and custom nodes cleanly with bounded results (never floods context with full /object_info).",
      inputSchema: z.object({
        search: z.string().optional().describe("Substring match against node type, display name, or category"),
        category: z.string().optional().describe("Exact or prefix category filter"),
        nodeType: z.string().optional().describe("If provided, fetch full schema of this exact single node type"),
        limit: z.number().int().min(1).max(150).optional().default(40),
      }),
    },
    async ({ search, category, nodeType, limit }) => {
      if (nodeType) {
        const info = await ctx.client.getObjectInfo(nodeType);
        return jsonTextResult(info);
      }
      const all = await ctx.client.getObjectInfo();
      const q = search?.toLowerCase();
      const cat = category?.toLowerCase();
      const matches: Array<{
        classType: string;
        displayName?: string;
        category?: string;
        outputNode?: boolean;
      }> = [];

      for (const [cls, def] of Object.entries<any>(all)) {
        const disp = String(def?.display_name || "");
        const nodeCat = String(def?.category || "");
        if (cat && !nodeCat.toLowerCase().startsWith(cat)) continue;
        if (
          q &&
          !cls.toLowerCase().includes(q) &&
          !disp.toLowerCase().includes(q) &&
          !nodeCat.toLowerCase().includes(q)
        ) {
          continue;
        }
        matches.push({
          classType: cls,
          displayName: disp || undefined,
          category: nodeCat || undefined,
          outputNode: Boolean(def?.output_node),
        });
      }

      return jsonTextResult({
        totalInstalled: Object.keys(all).length,
        matched: matches.length,
        nodes: matches.slice(0, limit),
      });
    },
  );

  server.registerTool(
    "comfyui_list_workflows",
    {
      title: "List Saved Workflows",
      description:
        "List registered local ComfyUI workflows (and optionally query ComfyUI /api/userdata workflows). Prefer using saved verified workflows with parameter overrides.",
      inputSchema: z.object({
        category: z.string().optional(),
        search: z.string().optional(),
        tag: z.string().optional(),
        includeComfyUserData: z.boolean().optional().default(false),
      }),
    },
    async ({ category, search, tag, includeComfyUserData }) => {
      ctx.store.syncIfModifiedExternally();
      let workflows = ctx.store.listWorkflows();
      if (category) {
        workflows = workflows.filter((w) => w.category === category);
      }
      if (tag) {
        workflows = workflows.filter((w) => w.tags.includes(tag));
      }
      if (search) {
        const q = search.toLowerCase();
        workflows = workflows.filter(
          (w) =>
            w.id.toLowerCase().includes(q) ||
            w.name.toLowerCase().includes(q) ||
            w.description.toLowerCase().includes(q),
        );
      }

      let comfyUserData: string[] | undefined;
      if (includeComfyUserData) {
        try {
          comfyUserData = await ctx.client.listUserDataWorkflows();
        } catch {
          comfyUserData = [];
        }
      }

      return jsonTextResult({
        workflows: workflows.map((w) => ({
          id: w.id,
          name: w.name,
          category: w.category,
          tags: w.tags,
          description: w.description,
          sourceFormat: w.sourceFormat,
          verified: w.verified,
          paramKeys: w.params.map((p) => p.key),
          loadAreaSlots: w.loadArea.map((l) => l.slotId),
          skillId: w.skillId,
          updatedAt: w.updatedAt,
        })),
        ...(comfyUserData !== undefined ? { comfyUserDataWorkflows: comfyUserData } : {}),
      });
    },
  );

  server.registerTool(
    "comfyui_get_workflow",
    {
      title: "Get Workflow Details & Parameters",
      description:
        "Retrieve full parameter definitions, Load Area media slots, connected subgraph components, and skill pack metadata for a saved workflow.",
      inputSchema: z.object({
        workflowId: z.string().describe("Workflow ID or exact name"),
        includePromptGraph: z.boolean().optional().default(false),
      }),
    },
    async ({ workflowId, includePromptGraph }) => {
      ctx.store.syncIfModifiedExternally();
      const wf = ctx.store.getWorkflow(workflowId);
      if (!wf) {
        return jsonTextResult({ error: `Workflow "${workflowId}" not found.` }, [], true);
      }
      const skillFiles = listSkillPackFiles(ctx.store.paths.skillsDir, wf.id);
      const components = findApiConnectedComponents(wf.apiPrompt);

      return jsonTextResult({
        id: wf.id,
        name: wf.name,
        category: wf.category,
        tags: wf.tags,
        description: wf.description,
        sourceFormat: wf.sourceFormat,
        verified: wf.verified,
        notes: wf.notes,
        params: wf.params,
        loadArea: wf.loadArea,
        componentsCount: components.length,
        skillFiles,
        ...(includePromptGraph ? { apiPrompt: wf.apiPrompt } : {}),
      });
    },
  );

  server.registerTool(
    "comfyui_validate_workflow",
    {
      title: "Validate ComfyUI Workflow",
      description:
        "Check a ComfyUI UI or API workflow for missing custom nodes, missing local models, broken links, and output nodes against connected ComfyUI.",
      inputSchema: z.object({
        workflowId: z.string().optional(),
        workflowJson: z.union([z.string(), z.record(z.string(), z.any())]).optional(),
        checkRemoteServer: z.boolean().optional().default(true),
      }),
    },
    async ({ workflowId, workflowJson, checkRemoteServer }) => {
      ctx.store.syncIfModifiedExternally();
      let raw: Record<string, any> | undefined;
      if (workflowJson) {
        raw = parseWorkflowInput(workflowJson);
      } else if (workflowId) {
        const wf = ctx.store.getWorkflow(workflowId);
        if (!wf) {
          return jsonTextResult({ error: `Workflow "${workflowId}" not found.` }, [], true);
        }
        raw = wf.rawWorkflow;
      } else {
        return jsonTextResult({ error: "Provide workflowId or workflowJson." }, [], true);
      }

      const analyzeCtx = checkRemoteServer ? await gatherAnalyzeContext(ctx.client) : {};
      const result = validateWorkflow(raw, analyzeCtx);
      return jsonTextResult({
        valid: result.valid,
        format: result.format,
        nodeCount: result.nodeCount,
        missingNodes: result.missingNodes,
        missingModels: result.missingModels,
        detectedMediaOutputs: result.detectedMediaOutputs,
        issues: result.issues,
      });
    },
  );

  server.registerTool(
    "comfyui_import_workflow",
    {
      title: "Import or Sync ComfyUI Workflow",
      description:
        "Register a ComfyUI UI or API workflow from a local file path, raw JSON, or ComfyUI Desktop's saved userdata workflows directory. Extracts editable parameters, Load Area slots, and initializes its isolated Skill Pack without overwriting existing workflows by default.",
      inputSchema: z.object({
        name: z.string().optional().describe("Human-readable workflow name"),
        filePath: z.string().optional().describe("Local authorized path to a ComfyUI .json workflow file"),
        workflowJson: z.union([z.string(), z.record(z.string(), z.any())]).optional(),
        fromComfyUserData: z
          .string()
          .optional()
          .describe("Filename inside ComfyUI Desktop userdata/workflows/ (e.g. 'flux_product.json')"),
        category: z.string().optional(),
        tags: z.array(z.string()).optional(),
        description: z.string().optional(),
        overwrite: z.boolean().optional().default(false),
        autoValidate: z.boolean().optional().default(true),
      }),
    },
    async ({
      name,
      filePath,
      workflowJson,
      fromComfyUserData,
      category,
      tags,
      description,
      overwrite,
      autoValidate,
    }) => {
      ctx.store.syncIfModifiedExternally();
      let raw: Record<string, any>;
      let inferredName = name;

      if (fromComfyUserData) {
        const cleanFile = fromComfyUserData.replace(/^workflows\//i, "");
        const text = await ctx.client.getUserDataFile(`workflows/${cleanFile}`);
        raw = JSON.parse(text) as Record<string, any>;
        inferredName = inferredName || path.basename(cleanFile, ".json");
      } else if (filePath) {
        const safePath = assertPathAuthorized(filePath, ctx.store.getAuthorizedDirs());
        if (!fs.existsSync(safePath)) {
          return jsonTextResult({ error: `Workflow file not found: ${safePath}` }, [], true);
        }
        raw = JSON.parse(fs.readFileSync(safePath, "utf8")) as Record<string, any>;
        inferredName = inferredName || path.basename(safePath, ".json");
      } else if (workflowJson) {
        raw = parseWorkflowInput(workflowJson);
        inferredName = inferredName || "Imported Workflow";
      } else {
        return jsonTextResult(
          { error: "Provide filePath, workflowJson, or fromComfyUserData." },
          [],
          true,
        );
      }

      const analyzeCtx = await gatherAnalyzeContext(ctx.client, autoValidate ? undefined : []).catch(
        () => ({}),
      );
      const validation = autoValidate ? validateWorkflow(raw, analyzeCtx) : undefined;
      const saved = importWorkflowJson(
        ctx.store,
        raw,
        {
          name: inferredName || "Imported Workflow",
          category,
          tags,
          description,
          overwrite,
          verified: validation ? validation.valid : false,
        },
        analyzeCtx,
      );

      return jsonTextResult({
        imported: true,
        workflow: summarizeWorkflowForUi(
          saved,
          listSkillPackFiles(ctx.store.paths.skillsDir, saved.id),
        ),
        ...(validation
          ? {
              validation: {
                valid: validation.valid,
                missingNodes: validation.missingNodes,
                missingModels: validation.missingModels,
                issues: validation.issues,
              },
            }
          : {}),
      });
    },
  );

  server.registerTool(
    "comfyui_control",
    {
      title: "Control Local ComfyUI Engine & Queue",
      description:
        "Direct hardware & queue control for local ComfyUI Desktop: free VRAM, unload models, clear pending queue, interrupt active generation, reconnect WebSocket, or sync workflows saved inside ComfyUI Desktop.",
      inputSchema: z.object({
        action: z.enum([
          "free_vram",
          "unload_models",
          "clear_pending_queue",
          "interrupt_current",
          "reconnect_ws",
          "sync_userdata_workflows",
        ]),
      }),
    },
    async ({ action }) => {
      if (action === "free_vram") {
        await ctx.client.freeMemory(true, true);
        return jsonTextResult({ ok: true, action, message: "Requested ComfyUI to unload models and free VRAM/RAM." });
      }
      if (action === "unload_models") {
        await ctx.client.freeMemory(true, false);
        return jsonTextResult({ ok: true, action, message: "Requested ComfyUI to unload cached models." });
      }
      if (action === "clear_pending_queue") {
        const res = await ctx.jobManager.clearPendingQueue();
        return jsonTextResult({ ok: true, action, ...res });
      }
      if (action === "interrupt_current") {
        const res = await ctx.jobManager.interruptActive();
        return jsonTextResult({ ok: true, action, ...res });
      }
      if (action === "reconnect_ws") {
        ctx.ws.reconnectNow();
        await ctx.jobManager.reconcileActiveJobs().catch(() => {});
        return jsonTextResult({ ok: true, action, ws: ctx.ws.getStatus() });
      }
      if (action === "sync_userdata_workflows") {
        const files = await ctx.client.listUserDataWorkflows();
        const existingNames = new Set(ctx.store.listWorkflows().map((w) => w.name.toLowerCase()));
        const analyzeCtx = await gatherAnalyzeContext(ctx.client, []).catch(() => ({}));
        const imported: Array<{ id: string; name: string; file: string }> = [];
        const skipped: string[] = [];
        for (const file of files) {
          const cleanName = path.basename(file, ".json");
          if (existingNames.has(cleanName.toLowerCase())) {
            skipped.push(file);
            continue;
          }
          try {
            const rel = file.startsWith("workflows/") ? file : `workflows/${file}`;
            const raw = JSON.parse(await ctx.client.getUserDataFile(rel)) as Record<string, any>;
            const wf = importWorkflowJson(ctx.store, raw, { name: cleanName, overwrite: false }, analyzeCtx);
            imported.push({ id: wf.id, name: wf.name, file });
            existingNames.add(cleanName.toLowerCase());
          } catch (err: any) {
            logger.warn("comfyui_control", `Skipped userdata workflow ${file}: ${err?.message || err}`);
          }
        }
        return jsonTextResult({ ok: true, action, found: files.length, imported, skipped });
      }
      return jsonTextResult({ error: `Unsupported control action: ${action}` }, [], true);
    },
  );

  registerAppTool(
    server,
    "comfyui_run_workflow",
    {
      title: "Run ComfyUI Workflow",
      description:
        "Execute a saved workflow (recommended) or raw workflow JSON on local ComfyUI with parameter overrides, batchCount (1-8 multi-seed runs), and Load Area media uploads. Supports mode='sync' (real-time WebSocket wait with progress) and mode='async' (immediate return of jobId; follow up with background comfyui_wait_job).",
      inputSchema: z.object({
        workflowId: z.string().optional().describe("ID or name of registered workflow to execute"),
        workflowJson: z
          .union([z.string(), z.record(z.string(), z.any())])
          .optional()
          .describe("Ad-hoc ComfyUI UI or API workflow JSON when not using a saved workflow"),
        workflowName: z.string().optional(),
        params: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Parameter overrides e.g. { positive_prompt, negative_prompt, seed: -1, steps, cfg, width, height } or '<nodeId>.<inputName>'"),
        loadArea: z
          .record(z.string(), z.string())
          .optional()
          .describe("Media overrides mapped by slotId e.g. { image_1: '/path/to/photo.png' }"),
        batchCount: z
          .number()
          .int()
          .min(1)
          .max(8)
          .optional()
          .default(1)
          .describe("Submit 1..8 runs in queue (auto-randomizes seed per run when batchCount > 1)"),
        mode: z.enum(["sync", "async"]).optional().default("sync"),
        waitTimeoutSec: z.number().min(5).max(3600).optional().default(180),
      }),
      _meta: {
        ui: {
          resourceUri: INLINE_CARD_RESOURCE_URI,
        },
      },
    },
    async ({ workflowId, workflowJson, workflowName, params, loadArea, batchCount, mode, waitTimeoutSec }, extra) => {
      ctx.store.syncIfModifiedExternally();
      const conversationId = getRootConversationId(extra);
      let wf: WorkflowRecord | undefined;
      let basePrompt: Record<string, any>;
      let paramSpecs = [] as WorkflowRecord["params"];
      let labelName = workflowName || workflowId || "Ad-hoc Workflow";

      if (workflowId) {
        wf = ctx.store.getWorkflow(workflowId);
        if (!wf) {
          return jsonTextResult({ error: `Workflow "${workflowId}" not found.` }, [], true);
        }
        basePrompt = wf.apiPrompt;
        paramSpecs = wf.params;
        labelName = wf.name;
      } else if (workflowJson) {
        const raw = parseWorkflowInput(workflowJson);
        const analyzeCtx = await gatherAnalyzeContext(ctx.client, []).catch(() => ({}));
        const validation = validateWorkflow(raw, analyzeCtx);
        basePrompt = validation.apiPrompt;
      } else {
        return jsonTextResult({ error: "Provide workflowId or workflowJson." }, [], true);
      }

      const resolvedLoadArea = await resolveLoadAreaMedia(ctx, loadArea);
      const count = Math.min(8, Math.max(1, batchCount || 1));
      const submittedJobs: ComfyJob[] = [];

      for (let i = 0; i < count; i += 1) {
        const overrides: Record<string, unknown> = { ...(params || {}), ...resolvedLoadArea };
        if (count > 1 && overrides.seed === undefined && paramSpecs.some((p) => p.kind === "seed")) {
          overrides.seed = -1;
        }
        const { prompt, resolvedParams } = applyWorkflowParams(basePrompt, paramSpecs, overrides);
        const job = await ctx.jobManager.submitWorkflow({
          prompt,
          workflowId: wf?.id,
          workflowName: count > 1 ? `${labelName} (${i + 1}/${count})` : labelName,
          mode: count > 1 ? "async" : mode,
          conversationId,
          paramsUsed: resolvedParams,
        });
        submittedJobs.push(job);
      }

      const primaryJob = submittedJobs[0];

      if (mode === "async" || count > 1) {
        return jsonTextResult({
          submitted: true,
          mode: count > 1 ? "async_batch" : "async",
          batchCount: count,
          job: summarizeJobForModel(primaryJob),
          ...(count > 1 ? { jobs: submittedJobs.map((j) => summarizeJobForModel(j)) } : {}),
          nextStep:
            "Task(s) actively monitored over WebSocket. Call comfyui_wait_job({ jobId }) to await completion silently without polling, or open ComfyUI Studio.",
        });
      }

      try {
        const finished = await ctx.jobManager.waitForJob(primaryJob.id, {
          timeoutMs: waitTimeoutSec * 1000,
          signal: extra.signal,
          onProgress: (updated) => {
            void emitProgressIfSubscribed(extra, updated);
          },
        });
        finished.notifiedAgent = true;
        ctx.store.saveJob(finished);
        ctx.store.consumeWakeup(finished.id);

        const imageBlocks = finished.status === "completed" ? buildImageContentBlocks(finished) : [];
        return jsonTextResult(
          {
            mode: "sync",
            job: summarizeJobForModel(finished),
          },
          imageBlocks,
          finished.status === "failed",
        );
      } catch (err: any) {
        // Timeout or aborted wait — report live state cleanly without losing background job
        const latest = ctx.store.getJob(primaryJob.id) || primaryJob;
        return jsonTextResult({
          mode: "sync_timed_out_still_running",
          message: err?.message || "Sync wait timed out; generation continues in background.",
          job: summarizeJobForModel(latest),
          nextStep: "Call comfyui_wait_job({ jobId }) to resume waiting over WebSocket.",
        });
      }
    },
  );

  registerAppTool(
    server,
    "comfyui_wait_job",
    {
      title: "Wait for ComfyUI Job Completion (WebSocket)",
      description:
        "Await completion of a queued/running ComfyUI job via real-time WebSocket events (zero 90s polling). Configured as a background-capable MCP tool; automatically streams MCP progress notifications and returns generated asset paths + image previews immediately on finish.",
      inputSchema: z.object({
        jobId: z.string().describe("Job ID returned by comfyui_run_workflow or comfyui_list_jobs"),
        timeoutSec: z.number().min(5).max(3600).optional().default(1800),
      }),
      _meta: {
        ui: {
          resourceUri: INLINE_CARD_RESOURCE_URI,
        },
      },
    },
    async ({ jobId, timeoutSec }, extra) => {
      ctx.store.syncIfModifiedExternally();
      if (!ctx.ws.getStatus().connected) {
        ctx.ws.start();
      }
      const done = await ctx.jobManager.waitForJob(jobId, {
        timeoutMs: timeoutSec * 1000,
        signal: extra.signal,
        onProgress: (updated) => {
          void emitProgressIfSubscribed(extra, updated);
        },
      });
      done.notifiedAgent = true;
      ctx.store.saveJob(done);
      ctx.store.consumeWakeup(done.id);

      const imageBlocks = done.status === "completed" ? buildImageContentBlocks(done) : [];
      return jsonTextResult(
        {
          job: summarizeJobForModel(done),
        },
        imageBlocks,
        done.status === "failed",
      );
    },
  );

  registerAppTool(
    server,
    "comfyui_watch_job",
    {
      title: "Watch Job Live Progress Snapshot",
      description:
        "Get immediate live WebSocket progress snapshot or wait briefly (default 3s) for the next progress tick/preview/completion without blocking the conversation.",
      inputSchema: z.object({
        jobId: z.string(),
        waitMs: z.number().min(0).max(15000).optional().default(2500),
        includePreview: z.boolean().optional().default(false),
      }),
      _meta: {
        ui: {
          resourceUri: INLINE_CARD_RESOURCE_URI,
        },
      },
    },
    async ({ jobId, waitMs, includePreview }) => {
      ctx.store.syncIfModifiedExternally();
      const job = ctx.store.getJob(jobId);
      if (!job) {
        return jsonTextResult({ error: `Job "${jobId}" not found.` }, [], true);
      }
      if (isTerminal(job.status) || waitMs === 0) {
        return jsonTextResult({
          ws: ctx.ws.getStatus(),
          job: summarizeJobForModel(job, includePreview),
        });
      }

      const updated = await new Promise<ComfyJob>((resolve) => {
        let timer: NodeJS.Timeout | null = null;
        const onUpdate = (j: ComfyJob) => {
          if (j.id !== jobId) return;
          if (isTerminal(j.status) || j.progress.step !== job.progress.step || j.progress.currentNodeId !== job.progress.currentNodeId) {
            if (timer) clearTimeout(timer);
            ctx.jobManager.off("job_updated", onUpdate);
            resolve(j);
          }
        };
        ctx.jobManager.on("job_updated", onUpdate);
        timer = setTimeout(() => {
          ctx.jobManager.off("job_updated", onUpdate);
          resolve(ctx.store.getJob(jobId) || job);
        }, waitMs);
      });

      return jsonTextResult({
        ws: ctx.ws.getStatus(),
        job: summarizeJobForModel(updated, includePreview),
      });
    },
  );

  server.registerTool(
    "comfyui_get_job",
    {
      title: "Get ComfyUI Job Status",
      description: "Fetch exact status, progress, step info, outputs, and errors for a ComfyUI job.",
      inputSchema: z.object({
        jobId: z.string(),
        reconcile: z.boolean().optional().default(false),
      }),
    },
    async ({ jobId, reconcile }) => {
      ctx.store.syncIfModifiedExternally();
      if (reconcile) {
        await ctx.jobManager.reconcileActiveJobs().catch(() => {});
      }
      const job = ctx.store.getJob(jobId);
      if (!job) {
        return jsonTextResult({ error: `Job "${jobId}" not found.` }, [], true);
      }
      return jsonTextResult({ job: summarizeJobForModel(job) });
    },
  );

  server.registerTool(
    "comfyui_list_jobs",
    {
      title: "List ComfyUI Jobs",
      description: "List queued, running, completed, failed, and canceled jobs with optional conversation isolation.",
      inputSchema: z.object({
        status: z.enum(["queued", "running", "completed", "failed", "canceled"]).optional(),
        currentConversationOnly: z.boolean().optional().default(false),
        limit: z.number().int().min(1).max(100).optional().default(20),
      }),
    },
    async ({ status, currentConversationOnly, limit }, extra) => {
      ctx.store.syncIfModifiedExternally();
      const conversationId = currentConversationOnly ? getRootConversationId(extra) : undefined;
      const jobs = ctx.store.listJobs({ status, conversationId, limit });
      return jsonTextResult({
        total: jobs.length,
        jobs: jobs.map((j) => summarizeJobForModel(j)),
      });
    },
  );

  server.registerTool(
    "comfyui_cancel_job",
    {
      title: "Cancel ComfyUI Job",
      description:
        "Safely cancel a specific queued or running ComfyUI job (deletes pending queue item or sends targeted /interrupt without disturbing unrelated queued tasks).",
      inputSchema: z.object({
        jobId: z.string(),
      }),
    },
    async ({ jobId }) => {
      const canceled = await ctx.jobManager.cancelJob(jobId);
      return jsonTextResult({ job: summarizeJobForModel(canceled) });
    },
  );

  server.registerTool(
    "comfyui_get_outputs",
    {
      title: "Get Generated Assets & Previews",
      description:
        "Retrieve archived generated images, videos, audio files, parameters, and local paths by jobId or filter.",
      inputSchema: z.object({
        jobId: z.string().optional(),
        kind: z.enum(["image", "video", "audio"]).optional(),
        search: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional().default(12),
        includeImageBlocks: z.boolean().optional().default(true),
      }),
    },
    async ({ jobId, kind, search, limit, includeImageBlocks }) => {
      ctx.store.syncIfModifiedExternally();
      let assets = ctx.store.listAssets({ kind, search, limit: jobId ? 200 : limit });
      if (jobId) {
        assets = assets.filter((a) => a.jobId === jobId).slice(0, limit);
      }

      const blocks: Array<{ type: "image"; data: string; mimeType: string }> = [];
      if (includeImageBlocks) {
        for (const a of assets) {
          if (a.kind !== "image" || !a.localPath) continue;
          try {
            const stat = fs.statSync(a.localPath);
            if (stat.size <= MAX_INLINE_IMAGE_BYTES) {
              blocks.push({
                type: "image",
                data: fs.readFileSync(a.localPath).toString("base64"),
                mimeType: a.mimeType,
              });
              if (blocks.length >= 2) break;
            }
          } catch {
            // ignore missing local copy
          }
        }
      }

      return jsonTextResult({ assets }, blocks);
    },
  );

  server.registerTool(
    "comfyui_upload_media",
    {
      title: "Upload Media to ComfyUI Input",
      description:
        "Upload a local image, video, or audio file from an authorized workspace or plugin directory into ComfyUI input/ without overwriting existing files unless overwrite=true.",
      inputSchema: z.object({
        filePath: z.string().optional(),
        base64: z.string().optional(),
        filename: z.string().optional(),
        subfolder: z.string().optional(),
        overwrite: z.boolean().optional().default(false),
      }),
    },
    async ({ filePath, base64, filename, subfolder, overwrite }) => {
      let buffer: Buffer;
      let targetName: string;

      if (filePath) {
        const safePath = assertPathAuthorized(filePath, ctx.store.getAuthorizedDirs());
        if (!fs.existsSync(safePath)) {
          return jsonTextResult({ error: `File not found: ${safePath}` }, [], true);
        }
        buffer = fs.readFileSync(safePath);
        targetName = filename || path.basename(safePath);
      } else if (base64 && filename) {
        buffer = Buffer.from(base64, "base64");
        targetName = path.basename(filename);
      } else {
        return jsonTextResult(
          { error: "Provide filePath OR (base64 and filename)." },
          [],
          true,
        );
      }

      const uploaded = await ctx.client.uploadMedia(buffer, targetName, {
        subfolder,
        type: "input",
        overwrite,
      });
      return jsonTextResult({ uploaded });
    },
  );

  server.registerTool(
    "comfyui_workflow_skill",
    {
      title: "Manage Per-Workflow Skill Pack",
      description:
        "List, ensure, read, or update per-workflow isolated SKILL.md and reference documents.",
      inputSchema: z.object({
        action: z.enum(["list", "ensure", "read", "write"]),
        workflowId: z.string(),
        relPath: z.string().optional().default("SKILL.md"),
        content: z.string().optional(),
      }),
    },
    async ({ action, workflowId, relPath, content }) => {
      ctx.store.syncIfModifiedExternally();
      const wf = ctx.store.getWorkflow(workflowId);
      if (!wf) {
        return jsonTextResult({ error: `Workflow "${workflowId}" not found.` }, [], true);
      }

      if (action === "ensure") {
        const created = ensureWorkflowSkillPack(ctx.store.paths.skillsDir, wf);
        return jsonTextResult({
          workflowId: wf.id,
          ...created,
          files: listSkillPackFiles(ctx.store.paths.skillsDir, wf.id),
        });
      }
      if (action === "list") {
        return jsonTextResult({
          workflowId: wf.id,
          files: listSkillPackFiles(ctx.store.paths.skillsDir, wf.id),
        });
      }
      if (action === "read") {
        const text = readSkillPackFile(ctx.store.paths.skillsDir, wf.id, relPath);
        return jsonTextResult({ workflowId: wf.id, relPath, content: text });
      }
      if (action === "write") {
        if (typeof content !== "string") {
          return jsonTextResult({ error: "content is required for write action." }, [], true);
        }
        const savedPath = writeSkillPackFile(ctx.store.paths.skillsDir, wf.id, relPath, content);
        return jsonTextResult({ workflowId: wf.id, relPath, savedPath });
      }
      return jsonTextResult({ error: `Unsupported action: ${action}` }, [], true);
    },
  );

  let cachedSystemStats: import("../shared/types.js").ComfySystemStats | null = null;
  let lastStatsFetchMs = 0;
  let statsFetchInFlight = false;

  const refreshSystemStatsAsync = (force = false) => {
    const now = Date.now();
    if (statsFetchInFlight) return;
    if (!force && now - lastStatsFetchMs < 4000) return;
    statsFetchInFlight = true;
    lastStatsFetchMs = now;
    void ctx.client
      .getSystemStats()
      .then((s) => {
        cachedSystemStats = s;
      })
      .catch(() => {
        // leave last known stats or clear when disconnected
        if (!ctx.ws.getStatus().connected) cachedSystemStats = null;
      })
      .finally(() => {
        statsFetchInFlight = false;
      });
  };

  registerAppTool(
    server,
    "comfyui_open_panel",
    {
      title: "ComfyUI Studio",
      description:
        "Open the interactive Antigravity ComfyUI Studio UI (Sidebar Full Page & Side Panel: Task Queue, Live GPU/VRAM, Real-Time WebSocket Progress, Workflow Manager, Assets Gallery, Settings).",
      inputSchema: z.object({
        initialTab: z.enum(["queue", "workflows", "assets", "settings"]).optional().default("queue"),
        jobId: z.string().optional(),
        workflowId: z.string().optional(),
      }),
      _meta: {
        ui: {
          resourceUri: STUDIO_RESOURCE_URI,
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "global", title: "ComfyUI Studio" },
            { type: "aux_pane", title: "ComfyUI Studio" },
          ],
        },
      },
    },
    async ({ initialTab, jobId, workflowId }) => {
      ctx.store.syncIfModifiedExternally();
      const settings = ctx.store.getSettings();
      if (!ctx.ws.getStatus().connected) {
        if (settings.autoDetect) {
          void selectBestComfyEndpoint({
            preferredUrl: settings.comfyUrl,
            allowRemote: settings.allowRemote,
          })
            .then((res) => {
              if (res.selected) {
                ctx.client.setEndpoint(res.selected.url, settings.allowRemote);
                ctx.ws.setEndpoint(res.selected.url, settings.allowRemote);
                ctx.store.updateSettings({ comfyUrl: res.selected.url });
              }
              ctx.ws.start();
              refreshSystemStatsAsync(true);
            })
            .catch(() => {
              ctx.ws.start();
            });
        } else {
          ctx.ws.start();
        }
      } else {
        refreshSystemStatsAsync(true);
      }

      const jobs = ctx.store.listJobs({ limit: 8 });
      const workflows = ctx.store.listWorkflows();
      return jsonTextResult({
        panel: "ComfyUI Studio",
        initialTab,
        focusJobId: jobId,
        focusWorkflowId: workflowId,
        ws: ctx.ws.getStatus(),
        url: ctx.client.getBaseUrl(),
        systemStats: cachedSystemStats,
        summary: {
          activeJobs: jobs.filter((j) => !isTerminal(j.status)).length,
          recentJobs: jobs.map((j) => summarizeJobForModel(j)),
          workflowCount: workflows.length,
          assetCount: ctx.store.listAssets({ limit: 500 }).length,
        },
      });
    },
  );

  // 3. App-Only Tools (visibility: ["app"]) — called directly by Studio & Inline Card UI iframes

  registerAppTool(
    server,
    "comfyui_ui_state",
    {
      title: "UI Snapshot State",
      description: "Internal app-only snapshot of ComfyUI connection, GPU/VRAM telemetry, jobs, external ComfyUI activity, workflows, assets, settings, and debug logs.",
      inputSchema: z.object({
        jobLimit: z.number().int().min(1).max(100).optional().default(30),
        assetLimit: z.number().int().min(1).max(200).optional().default(60),
        includePreviews: z.boolean().optional().default(true),
      }),
      _meta: {
        ui: {
          resourceUri: STUDIO_RESOURCE_URI,
          visibility: ["app"],
        },
      },
    },
    async ({ jobLimit, assetLimit, includePreviews }) => {
      ctx.store.syncIfModifiedExternally();
      if (ctx.ws.getStatus().connected) {
        refreshSystemStatsAsync(false);
      }
      const jobs = ctx.store.listJobs({ limit: jobLimit });
      const workflows = ctx.store.listWorkflows();
      const assets = ctx.store.listAssets({ limit: assetLimit });
      const settings = ctx.store.getSettings();

      // Include tiny previews ONLY for actively running jobs (and guard total payload size!)
      let previewBudget = 350 * 1024;
      const uiJobs = jobs.map((j) => {
        let previewDataUrl: string | undefined;
        if (includePreviews && !isTerminal(j.status) && j.preview?.dataUrl) {
          if (j.preview.dataUrl.length <= previewBudget) {
            previewDataUrl = j.preview.dataUrl;
            previewBudget -= j.preview.dataUrl.length;
          }
        }
        return {
          ...summarizeJobForModel(j, false),
          ...(previewDataUrl
            ? { preview: { ...j.preview, dataUrl: previewDataUrl } }
            : {}),
        };
      });

      const uiWorkflows = workflows.map((wf) =>
        summarizeWorkflowForUi(wf, listSkillPackFiles(ctx.store.paths.skillsDir, wf.id)),
      );

      return jsonTextResult({
        ws: ctx.ws.getStatus(),
        systemStats: cachedSystemStats,
        externalExecution: ctx.jobManager.getExternalExecution(),
        settings,
        jobs: uiJobs,
        workflows: uiWorkflows,
        assets,
        logs: logger.getEntries(80),
        serverTime: new Date().toISOString(),
      });
    },
  );

  registerAppTool(
    server,
    "comfyui_ui_job_media",
    {
      title: "UI Media Data Loader",
      description: "App-only bounded base64/dataUrl loader for image/video/audio previews under the 1 MiB CallToolResult limit.",
      inputSchema: z.object({
        jobId: z.string().optional(),
        assetId: z.string().optional(),
        mode: z.enum(["preview", "asset"]).optional().default("asset"),
      }),
      _meta: {
        ui: {
          resourceUri: STUDIO_RESOURCE_URI,
          visibility: ["app"],
        },
      },
    },
    async ({ jobId, assetId, mode }) => {
      ctx.store.syncIfModifiedExternally();
      if (mode === "preview" && jobId) {
        const job = ctx.store.getJob(jobId);
        if (job?.preview?.dataUrl && job.preview.dataUrl.length <= 900 * 1024) {
          return jsonTextResult({
            dataUrl: job.preview.dataUrl,
            mimeType: job.preview.mimeType,
          });
        }
        return jsonTextResult({ dataUrl: null });
      }

      const targetAsset = assetId ? ctx.store.getAsset(assetId) : undefined;
      const fallbackJob = jobId ? ctx.store.getJob(jobId) : undefined;
      const media = targetAsset || fallbackJob?.outputs?.[0];
      if (!media) {
        return jsonTextResult({ error: "Asset not found." }, [], true);
      }

      let buffer: Buffer | undefined;
      let mimeType = media.mimeType || guessMimeType(media.filename);
      if (media.localPath && fs.existsSync(media.localPath)) {
        const stat = fs.statSync(media.localPath);
        if (stat.size <= MAX_APP_MEDIA_BYTES) {
          buffer = fs.readFileSync(media.localPath);
        } else {
          return jsonTextResult({
            tooLargeForInline: true,
            sizeBytes: stat.size,
            localPath: media.localPath,
            filename: media.filename,
            mimeType,
          });
        }
      } else {
        const viewed = await ctx.client.viewMedia(media);
        mimeType = viewed.mimeType || mimeType;
        if (viewed.buffer.length <= MAX_APP_MEDIA_BYTES) {
          buffer = viewed.buffer;
        } else {
          return jsonTextResult({
            tooLargeForInline: true,
            sizeBytes: viewed.buffer.length,
            localPath: media.localPath,
            filename: media.filename,
            mimeType,
          });
        }
      }

      return jsonTextResult({
        filename: media.filename,
        mimeType,
        sizeBytes: buffer.length,
        localPath: media.localPath,
        dataUrl: `data:${mimeType};base64,${buffer.toString("base64")}`,
      });
    },
  );

  registerAppTool(
    server,
    "comfyui_ui_job_action",
    {
      title: "UI Job & Asset Action",
      description: "App-only action handler to cancel/retry jobs, clear queue, interrupt running execution, delete assets with confirmation, free VRAM, or open output folders.",
      inputSchema: z.object({
        action: z.enum([
          "cancel",
          "retry",
          "clear_pending_queue",
          "interrupt_current",
          "delete_asset",
          "open_dir",
          "free_memory",
          "clear_logs",
        ]),
        jobId: z.string().optional(),
        assetId: z.string().optional(),
        confirm: z.boolean().optional(),
      }),
      _meta: {
        ui: {
          resourceUri: STUDIO_RESOURCE_URI,
          visibility: ["app"],
        },
      },
    },
    async ({ action, jobId, assetId, confirm }, extra) => {
      if (action === "cancel" && jobId) {
        const job = await ctx.jobManager.cancelJob(jobId);
        return jsonTextResult({ ok: true, job: summarizeJobForModel(job) });
      }
      if (action === "retry" && jobId) {
        const job = await ctx.jobManager.retryJob(jobId, getRootConversationId(extra));
        return jsonTextResult({ ok: true, job: summarizeJobForModel(job) });
      }
      if (action === "clear_pending_queue") {
        const res = await ctx.jobManager.clearPendingQueue();
        return jsonTextResult({ ok: true, ...res });
      }
      if (action === "interrupt_current") {
        const res = await ctx.jobManager.interruptActive();
        return jsonTextResult({ ok: true, ...res });
      }
      if (action === "delete_asset" && assetId) {
        const ok = ctx.store.deleteAsset(assetId, {
          confirm: Boolean(confirm),
          deleteLocalFile: true,
        });
        return jsonTextResult({ ok });
      }
      if (action === "open_dir") {
        const asset = assetId ? ctx.store.getAsset(assetId) : undefined;
        const job = jobId ? ctx.store.getJob(jobId) : undefined;
        const target = asset?.localPath
          ? path.dirname(asset.localPath)
          : job?.outputs?.[0]?.localPath
            ? path.dirname(job.outputs[0].localPath)
            : ctx.store.paths.outputsDir;
        const safeDir = assertPathAuthorized(target, ctx.store.getAuthorizedDirs());
        openLocalFolder(safeDir);
        return jsonTextResult({ ok: true, openedDir: safeDir });
      }
      if (action === "free_memory") {
        await ctx.client.freeMemory(true, true);
        refreshSystemStatsAsync(true);
        return jsonTextResult({ ok: true });
      }
      if (action === "clear_logs") {
        logger.clear();
        return jsonTextResult({ ok: true });
      }
      return jsonTextResult({ error: "Invalid action or missing parameters" }, [], true);
    },
  );

  registerAppTool(
    server,
    "comfyui_ui_workflow_action",
    {
      title: "UI Workflow Manager Action",
      description: "App-only action handler for importing/validating/running workflows, batch execution, Load Area uploads, syncing ComfyUI Desktop workflows, editing parameters/skills, and .zip presets.",
      inputSchema: z.object({
        action: z.enum([
          "import_json",
          "import_zip",
          "export_zip",
          "run",
          "validate",
          "delete",
          "save_skill",
          "read_skill",
          "update_params",
          "import_comfy_userdata",
          "list_comfy_userdata",
          "sync_all_comfy_userdata",
          "upload_media",
        ]),
        workflowId: z.string().optional(),
        name: z.string().optional(),
        category: z.string().optional(),
        tags: z.array(z.string()).optional(),
        description: z.string().optional(),
        jsonText: z.string().optional(),
        zipBase64: z.string().optional(),
        mediaBase64: z.string().optional(),
        filename: z.string().optional(),
        batchCount: z.number().int().min(1).max(8).optional().default(1),
        overwrite: z.boolean().optional().default(false),
        params: z.record(z.string(), z.unknown()).optional(),
        relPath: z.string().optional(),
        content: z.string().optional(),
        userDataFile: z.string().optional(),
      }),
      _meta: {
        ui: {
          resourceUri: STUDIO_RESOURCE_URI,
          visibility: ["app"],
        },
      },
    },
    async (args, extra) => {
      if (args.action === "import_json") {
        if (!args.jsonText) return jsonTextResult({ error: "Missing jsonText" }, [], true);
        const raw = JSON.parse(args.jsonText) as Record<string, any>;
        const analyzeCtx = await gatherAnalyzeContext(ctx.client, []).catch(() => ({}));
        const wf = importWorkflowJson(
          ctx.store,
          raw,
          {
            name: args.name || "Imported Workflow",
            category: args.category,
            tags: args.tags,
            description: args.description,
            overwrite: args.overwrite,
          },
          analyzeCtx,
        );
        return jsonTextResult({
          ok: true,
          workflow: summarizeWorkflowForUi(
            wf,
            listSkillPackFiles(ctx.store.paths.skillsDir, wf.id),
          ),
        });
      }

      if (args.action === "import_zip") {
        if (!args.zipBase64) return jsonTextResult({ error: "Missing zipBase64" }, [], true);
        const analyzeCtx = await gatherAnalyzeContext(ctx.client, []).catch(() => ({}));
        const wf = importWorkflowPresetZip(
          ctx.store,
          Buffer.from(args.zipBase64, "base64"),
          { nameOverride: args.name, overwrite: args.overwrite },
          analyzeCtx,
        );
        return jsonTextResult({
          ok: true,
          workflow: summarizeWorkflowForUi(
            wf,
            listSkillPackFiles(ctx.store.paths.skillsDir, wf.id),
          ),
        });
      }

      if (args.action === "export_zip" && args.workflowId) {
        const exported = exportWorkflowPresetZip(ctx.store, args.workflowId);
        return jsonTextResult({
          ok: true,
          filename: exported.filename,
          base64: exported.buffer.toString("base64"),
        });
      }

      if (args.action === "upload_media") {
        if (!args.mediaBase64 || !args.filename) {
          return jsonTextResult({ error: "Missing mediaBase64 or filename" }, [], true);
        }
        const buf = Buffer.from(args.mediaBase64, "base64");
        if (buf.length > 15 * 1024 * 1024) {
          return jsonTextResult({ error: "File too large for inline UI upload (max 15 MiB)." }, [], true);
        }
        const uploaded = await ctx.client.uploadMedia(buf, path.basename(args.filename), {
          type: "input",
          overwrite: false,
        });
        const comfyRef = uploaded.subfolder
          ? `${uploaded.subfolder}/${uploaded.name}`
          : uploaded.name;
        return jsonTextResult({ ok: true, uploaded, comfyRef });
      }

      if (args.action === "validate") {
        const wf = args.workflowId ? ctx.store.getWorkflow(args.workflowId) : undefined;
        const raw = args.jsonText ? JSON.parse(args.jsonText) : wf?.rawWorkflow;
        if (!raw) return jsonTextResult({ error: "Workflow not found." }, [], true);
        const analyzeCtx = await gatherAnalyzeContext(ctx.client);
        const res = validateWorkflow(raw, analyzeCtx);
        if (wf && res.valid && !wf.verified) {
          wf.verified = true;
          ctx.store.upsertWorkflow(wf, { overwrite: true });
        }
        return jsonTextResult({ validation: res });
      }

      if (args.action === "update_params" && args.workflowId && args.params) {
        const wf = ctx.store.getWorkflow(args.workflowId);
        if (!wf) return jsonTextResult({ error: "Workflow not found." }, [], true);
        const { prompt, resolvedParams } = applyWorkflowParams(wf.apiPrompt, wf.params, args.params);
        wf.apiPrompt = prompt;
        wf.params = wf.params.map((p) =>
          p.key in resolvedParams ? { ...p, currentValue: resolvedParams[p.key] } : p,
        );
        wf.updatedAt = new Date().toISOString();
        const saved = ctx.store.upsertWorkflow(wf, { overwrite: true });
        return jsonTextResult({
          ok: true,
          workflow: summarizeWorkflowForUi(
            saved,
            listSkillPackFiles(ctx.store.paths.skillsDir, saved.id),
          ),
        });
      }

      if (args.action === "run" && args.workflowId) {
        const wf = ctx.store.getWorkflow(args.workflowId);
        if (!wf) return jsonTextResult({ error: "Workflow not found." }, [], true);
        const count = Math.min(8, Math.max(1, args.batchCount || 1));
        const submittedJobs: ComfyJob[] = [];
        for (let i = 0; i < count; i += 1) {
          const overrides: Record<string, unknown> = { ...(args.params || {}) };
          if (count > 1 && wf.params.some((p) => p.kind === "seed")) {
            overrides.seed = -1;
          }
          const { prompt, resolvedParams } = applyWorkflowParams(wf.apiPrompt, wf.params, overrides);
          const job = await ctx.jobManager.submitWorkflow({
            prompt,
            workflowId: wf.id,
            workflowName: count > 1 ? `${wf.name} (${i + 1}/${count})` : wf.name,
            mode: "async",
            conversationId: getRootConversationId(extra),
            paramsUsed: resolvedParams,
          });
          submittedJobs.push(job);
        }
        return jsonTextResult({
          ok: true,
          batchCount: count,
          job: summarizeJobForModel(submittedJobs[0]),
          jobs: submittedJobs.map((j) => summarizeJobForModel(j)),
        });
      }

      if (args.action === "read_skill" && args.workflowId) {
        const text = readSkillPackFile(
          ctx.store.paths.skillsDir,
          args.workflowId,
          args.relPath || "SKILL.md",
        );
        return jsonTextResult({ ok: true, content: text });
      }

      if (args.action === "save_skill" && args.workflowId && typeof args.content === "string") {
        writeSkillPackFile(
          ctx.store.paths.skillsDir,
          args.workflowId,
          args.relPath || "SKILL.md",
          args.content,
        );
        return jsonTextResult({ ok: true });
      }

      if (args.action === "list_comfy_userdata") {
        const files = await ctx.client.listUserDataWorkflows();
        return jsonTextResult({ ok: true, files });
      }

      if (args.action === "sync_all_comfy_userdata") {
        const files = await ctx.client.listUserDataWorkflows();
        const existingNames = new Set(ctx.store.listWorkflows().map((w) => w.name.toLowerCase()));
        const analyzeCtx = await gatherAnalyzeContext(ctx.client, []).catch(() => ({}));
        const imported: string[] = [];
        for (const file of files) {
          const cleanName = path.basename(file, ".json");
          if (existingNames.has(cleanName.toLowerCase())) continue;
          try {
            const rel = file.startsWith("workflows/") ? file : `workflows/${file}`;
            const raw = JSON.parse(await ctx.client.getUserDataFile(rel)) as Record<string, any>;
            const wf = importWorkflowJson(ctx.store, raw, { name: cleanName, overwrite: false }, analyzeCtx);
            imported.push(wf.name);
            existingNames.add(cleanName.toLowerCase());
          } catch {
            // skip incompatible file cleanly
          }
        }
        return jsonTextResult({ ok: true, found: files.length, importedCount: imported.length, imported });
      }

      if (args.action === "import_comfy_userdata" && args.userDataFile) {
        const cleanFile = args.userDataFile.replace(/^workflows\//i, "");
        const jsonText = await ctx.client.getUserDataFile(`workflows/${cleanFile}`);
        const raw = JSON.parse(jsonText) as Record<string, any>;
        const analyzeCtx = await gatherAnalyzeContext(ctx.client, []).catch(() => ({}));
        const wf = importWorkflowJson(
          ctx.store,
          raw,
          {
            name: args.name || path.basename(cleanFile, ".json"),
            overwrite: false,
          },
          analyzeCtx,
        );
        return jsonTextResult({
          ok: true,
          workflow: summarizeWorkflowForUi(
            wf,
            listSkillPackFiles(ctx.store.paths.skillsDir, wf.id),
          ),
        });
      }

      if (args.action === "delete" && args.workflowId) {
        const ok = ctx.store.deleteWorkflow(args.workflowId);
        return jsonTextResult({ ok });
      }

      return jsonTextResult({ error: "Unsupported workflow action" }, [], true);
    },
  );

  registerAppTool(
    server,
    "comfyui_ui_settings_action",
    {
      title: "UI Settings & Diagnostics Action",
      description: "App-only action handler to save plugin settings, auto-detect ComfyUI Desktop ports, or reconnect WebSocket.",
      inputSchema: z.object({
        action: z.enum(["save", "auto_detect", "reconnect_ws"]),
        settings: z.record(z.string(), z.unknown()).optional(),
      }),
      _meta: {
        ui: {
          resourceUri: STUDIO_RESOURCE_URI,
          visibility: ["app"],
        },
      },
    },
    async ({ action, settings: rawPatch }) => {
      if (action === "save" && rawPatch) {
        const patch = rawPatch as Partial<PluginSettings>;
        const current = ctx.store.getSettings();
        const nextAllowRemote = patch.allowRemote ?? current.allowRemote;
        if (patch.comfyUrl) {
          ctx.client.setEndpoint(patch.comfyUrl, nextAllowRemote);
          ctx.ws.setEndpoint(patch.comfyUrl, nextAllowRemote);
        }
        const saved = ctx.store.updateSettings({
          ...patch,
          ...(patch.comfyUrl ? { comfyUrl: ctx.client.getBaseUrl() } : {}),
        });
        return jsonTextResult({ ok: true, settings: saved, ws: ctx.ws.getStatus() });
      }

      if (action === "auto_detect") {
        const current = ctx.store.getSettings();
        const res = await selectBestComfyEndpoint({
          preferredUrl: current.comfyUrl,
          allowRemote: current.allowRemote,
        });
        if (res.selected) {
          ctx.client.setEndpoint(res.selected.url, current.allowRemote);
          ctx.ws.setEndpoint(res.selected.url, current.allowRemote);
          ctx.ws.reconnectNow();
          ctx.store.updateSettings({ comfyUrl: res.selected.url });
        }
        return jsonTextResult({ ok: true, ...res, ws: ctx.ws.getStatus() });
      }

      if (action === "reconnect_ws") {
        ctx.ws.reconnectNow();
        await ctx.jobManager.reconcileActiveJobs().catch(() => {});
        return jsonTextResult({ ok: true, ws: ctx.ws.getStatus() });
      }

      return jsonTextResult({ error: "Unsupported settings action" }, [], true);
    },
  );
}

function openLocalFolder(dirPath: string): void {
  try {
    if (process.platform === "win32") {
      spawn("explorer.exe", [dirPath], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [dirPath], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [dirPath], { detached: true, stdio: "ignore" }).unref();
    }
  } catch (err: any) {
    logger.warn("ui-action", `Failed to open directory ${dirPath}: ${err?.message || err}`);
  }
}
