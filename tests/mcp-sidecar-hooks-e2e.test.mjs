import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { validatePluginDirectory } from "../scripts/validate-plugin.mjs";
import { logger } from "../.test-dist/shared/logger.js";
import { ComfySidecarDaemon } from "../.test-dist/sidecar/main.js";
import { PluginStore } from "../.test-dist/store/store.js";
import { importWorkflowJson } from "../.test-dist/workflows/transfer.js";
import { startMockComfyServer } from "./mock-comfyui.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const BASIC_API_WF = {
  "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "sdxl_base_v1.safetensors" } },
  "2": { class_type: "CLIPTextEncode", inputs: { text: "cat in space", clip: ["1", 1] } },
  "3": {
    class_type: "KSampler",
    inputs: { seed: 7, steps: 3, cfg: 7, sampler_name: "euler", scheduler: "normal", model: ["1", 0], positive: ["2", 0], negative: ["2", 0], latent_image: ["4", 0], denoise: 1 },
  },
  "6": { class_type:"VAEDecode",inputs:{samples:["3",0],vae:["1",2]} },
  "4": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
  "5": { class_type: "SaveImage", inputs: { images: ["6", 0], filename_prefix: "e2e" } },
};

describe("MCP Stdio Server, MCP Apps Resources, Sidecar AgentAPI & Hooks E2E", () => {
  let mock;
  let tmpRoot;

  before(async () => {
    logger.setStderrOutput(false);
    mock = await startMockComfyServer({ stepCount: 3, stepDelayMs: 25 });
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-comfy-e2e-"));
  });

  after(async () => {
    await mock.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("validates plugin manifest, mcp_config, hooks.json, sidecar.json, skills & HTML bundles cleanly", () => {
    const res = validatePluginDirectory(repoRoot);
    assert.equal(res.valid, true, `Validation errors: ${res.errors.join("; ")}`);
  });

  test("starts bundled dist/mcp-server.mjs over stdio, completes handshake, lists tools/UI resources, executes workflow & receives WS progress", async () => {
    const dataDir = path.join(tmpRoot, "mcp-data");
    const store = new PluginStore(dataDir);
    store.updateSettings({ comfyUrl: mock.url, autoDetect: false });
    const wf = importWorkflowJson(store, BASIC_API_WF, { name: "E2E Cat" });

    const transport = new StdioClientTransport({
      command: "node",
      args: [path.join(repoRoot, "dist", "mcp-server.mjs")],
      env: {
        ...process.env,
        AGY_COMFYUI_DATA_DIR: dataDir,
        AGY_COMFYUI_NO_POINTER: "1",
      },
      stderr: "pipe",
    });

    const client = new Client({ name: "test-harness", version: "1.0.0" }, { capabilities: {} });
    await client.connect(transport);

    try {
      // 1. Check Tools & Resources
      const toolsRes = await client.listTools();
      const toolNames = new Set(toolsRes.tools.map((t) => t.name));
      for (const reqTool of [
        "comfyui_connect",
        "comfyui_system_info",
        "comfyui_list_models",
        "comfyui_list_nodes",
        "comfyui_list_workflows",
        "comfyui_get_workflow",
        "comfyui_validate_workflow",
        "comfyui_import_workflow",
        "comfyui_control",
        "comfyui_run_workflow",
        "comfyui_get_job",
        "comfyui_watch_job",
        "comfyui_wait_job",
        "comfyui_list_jobs",
        "comfyui_cancel_job",
        "comfyui_get_outputs",
        "comfyui_upload_media",
        "comfyui_open_panel",
        "comfyui_workflow_skill",
        "comfyui_ui_state",
        "comfyui_ui_job_media",
      ]) {
        assert.ok(toolNames.has(reqTool), `Missing registered tool: ${reqTool}`);
      }

      const openPanelTool = toolsRes.tools.find((t) => t.name === "comfyui_open_panel");
      assert.equal(openPanelTool._meta?.["ui/resourceUri"], "ui://agy-comfyui/studio.html");
      const entrypoints = openPanelTool._meta?.["com.google.antigravity/ui"]?.entrypoints || [];
      assert.ok(entrypoints.some((e) => e.type === "global" && e.title === "ComfyUI Studio"));
      assert.ok(entrypoints.some((e) => e.type === "aux_pane" && e.title === "ComfyUI Studio"));

      const resList = await client.listResources();
      assert.ok(resList.resources.some((r) => r.uri === "ui://agy-comfyui/studio.html"));
      assert.ok(resList.resources.some((r) => r.uri === "ui://agy-comfyui/inline-card.html"));

      const studioHtmlRes = await client.readResource({ uri: "ui://agy-comfyui/studio.html" });
      assert.equal(studioHtmlRes.contents[0].mimeType, RESOURCE_MIME_TYPE);
      assert.ok(studioHtmlRes.contents[0].text.includes("ComfyUI Studio"));
      assert.ok(studioHtmlRes.contents[0].text.length < 10 * 1024 * 1024);

      // 2. Connect, manual sidebar open ({}), sync userdata workflow & control ComfyUI
      const conn = await client.callTool({ name: "comfyui_connect", arguments: { url: mock.url, autoDetect: false } });
      assert.equal(Boolean(conn.isError), false);

      const openedEmpty = await client.callTool({ name: "comfyui_open_panel", arguments: {} });
      assert.equal(Boolean(openedEmpty.isError), false);

      const synced = await client.callTool({
        name: "comfyui_control",
        arguments: { action: "sync_userdata_workflows" },
      });
      const syncedParsed = JSON.parse(synced.content[0].text);
      assert.equal(syncedParsed.ok, true);
      assert.equal(syncedParsed.imported.length, 1);

      const importedDirect = await client.callTool({
        name: "comfyui_import_workflow",
        arguments: { fromComfyUserData: "demo.json", name: "Demo Imported" },
      });
      assert.equal(JSON.parse(importedDirect.content[0].text).imported, true);

      const freed = await client.callTool({
        name: "comfyui_control",
        arguments: { action: "free_vram" },
      });
      assert.equal(JSON.parse(freed.content[0].text).ok, true);
      assert.ok(mock.getFreeMemoryCalls() >= 1);

      // 3. Async Run + Background Wait with Progress Notification
      // The waiter's exact history probe establishes that it is registered.
      // Keep WS progress behind that probe so a fast mock cannot win the race.
      mock.gateNextProgressOnExactHistory();
      const runAsync = await client.callTool({
        name: "comfyui_run_workflow",
        arguments: {
          workflowId: wf.id,
          params: { positive_prompt: "astronaut corgi", seed: -1 },
          mode: "async",
        },
      });
      const asyncParsed = JSON.parse(runAsync.content[0].text);
      assert.equal(asyncParsed.submitted, true);
      const jobId = asyncParsed.job.id;

      const progressEvents = [];
      const waited = await client.callTool(
        { name: "comfyui_wait_job", arguments: { jobId, timeoutSec: 15 } },
        undefined,
        {
          onprogress: (p) => progressEvents.push(p),
        },
      );
      const waitedParsed = JSON.parse(waited.content[0].text);
      assert.equal(waitedParsed.job.status, "completed");
      assert.equal(waitedParsed.job.outputs.length, 1);
      // Verify standard MCP ImageContent fallback was included for non-UI clients!
      assert.ok(waited.content.some((b) => b.type === "image"));
      assert.ok(progressEvents.length > 0, "Expected real-time MCP progress notifications during wait_job");

      // 4. Multi-seed Batch Run (batchCount=2)
      const batchRes = await client.callTool({
        name: "comfyui_run_workflow",
        arguments: {
          workflowId: wf.id,
          batchCount: 2,
          mode: "async",
        },
      });
      const batchParsed = JSON.parse(batchRes.content[0].text);
      assert.equal(batchParsed.batchCount, 2);
      assert.equal(batchParsed.jobs.length, 2);
      await Promise.all(
        batchParsed.jobs.map((j) =>
          client.callTool({ name: "comfyui_wait_job", arguments: { jobId: j.id, timeoutSec: 15 } }),
        ),
      );

      // 5. Verify App UI State (with GPU telemetry) & Load Area direct upload
      const uiState = await client.callTool({ name: "comfyui_ui_state", arguments: {} });
      const uiBytes = Buffer.byteLength(uiState.content[0].text, "utf8");
      assert.ok(uiBytes < 1024 * 1024, `comfyui_ui_state payload must stay below 1 MiB (got ${uiBytes})`);
      const uiUpload = await client.callTool({
        name: "comfyui_ui_workflow_action",
        arguments: {
          action: "upload_media",
          filename: "ref_ui.png",
          mediaBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        },
      });
      assert.equal(JSON.parse(uiUpload.content[0].text).comfyRef, "ref_ui.png");
    } finally {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    }
  });

  test("Sidecar respects notifyMode='none' default and invokes agentapi cleanly once when opted in", async () => {
    const dataDir = path.join(tmpRoot, "sidecar-data");
    const logFile = path.join(tmpRoot, "agentapi-calls.log");
    const mockAgentApi = path.join(tmpRoot, "mock-agentapi.sh");
    fs.writeFileSync(
      mockAgentApi,
      `#!/usr/bin/env bash\nnode -e "const fs=require('fs');fs.appendFileSync(process.argv[1], JSON.stringify(process.argv.slice(2))+'\\n')" "${logFile}" "$@"\n`,
      { mode: 0o755 },
    );

    const sidecar = new ComfySidecarDaemon({ dataDir, agentApiBin: mockAgentApi, reconcileIntervalMs: 50000 });
    try {
      const fakeJob = {
        id: "job-sc-1",
        promptId: "p-sc-1",
        clientId: "c1",
        conversationId: "conv-xyz",
        workflowName: "FLUX Test",
        mode: "async",
        status: "completed",
        progress: { percent: 100, isDeterminate: true, label: "done" },
        outputs: [{ id: "a1", filename: "test.png", subfolder: "", type: "output", mimeType: "image/png", createdAt: new Date().toISOString() }],
        createdAt: new Date().toISOString(),
        durationMs: 1200,
      };

      // Default notifyMode='none' MUST NOT launch agentapi
      const rNone = await sidecar.handleTerminalJob(fakeJob);
      assert.equal(rNone.dispatched, false);
      assert.equal(rNone.reason, "notify_mode_none");
      assert.equal(fs.existsSync(logFile), false);

      // Explicitly opt in -> invokes send-message ONCE (deduplicated)
      sidecar.store.updateSettings({ notifyMode: "sidecar_send_message" });
      const fakeJob2 = { ...fakeJob, id: "job-sc-2", promptId: "p-sc-2" };
      // Shared mode is intentionally not enough: an agent-editable preference cannot grant authority.
      sidecar.store.saveJob(fakeJob2);
      const previous = process.env.AGY_COMFY_HOME;
      process.env.AGY_COMFY_HOME=path.join(tmpRoot, "shared-operator");
      try {
      assert.equal((await sidecar.handleTerminalJob(fakeJob2)).reason, "not_armed_at_submission");
      const local = await execFileAsync(process.execPath, [path.join(repoRoot,"dist/scoped/configure.mjs"), "--bind-current"]);
      const ticket = JSON.parse(local.stdout).ticket;
      await new Promise((resolve,reject)=>{
        const p=execFile(process.execPath,[path.join(repoRoot,"dist/scoped/hook.mjs")],(error,out)=>{
          if(error) return reject(error);
          try { assert.deepEqual(JSON.parse(out),{}); resolve(); } catch(e) { reject(e); }
        });
        p.stdin.end(JSON.stringify({hookEventName:"PostToolUse",conversationId:"conv-xyz",workspacePaths:[],
          toolCall:{name:"mcp_agy-comfyui_comfyui_comfyui_bind_chat",args:{ticket}}}));
      });
      assert.equal((await sidecar.handleTerminalJob(fakeJob2)).reason,"not_armed_at_submission"); // binding never retroactively arms a job
      fakeJob2.id="job-sc-3";fakeJob2.promptId="p-sc-3";fakeJob2.createdAt=new Date().toISOString();
      const {captureNativeNoticePlan}=await import("../.test-dist/scoped/service/classic-route.js");
      fakeJob2.noticePlan=await captureNativeNoticePlan("sidecar_send_message",sidecar.store.getNotificationEpoch(),"conv-xyz",fakeJob2.createdAt);
      sidecar.store.saveJob(fakeJob2);
      const rOptIn = await sidecar.handleTerminalJob(fakeJob2);
      assert.equal(rOptIn.dispatched, true);
      assert.equal(rOptIn.method, "send-message");

      const rDup = await sidecar.handleTerminalJob(fakeJob2);
      assert.equal(rDup.dispatched, false);
      assert.equal(rDup.reason, "already_notified");

      const logLines = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(logLines.length, 1);
      assert.equal(logLines[0][0], "send-message");
      assert.ok(!logLines[0].join(" ").includes("FLUX Test"));
      assert.equal(logLines[0][1], "conv-xyz");
      assert.ok(logLines[0][2].includes("job-sc-3"));
      assert.equal(sidecar.store.getJob(fakeJob2.id).notificationDelivery.status,"accepted");
      assert.match(logLines[0][2],/只读回执：[0-9a-f]{48}/, "approved terminal receiver gets a single-job receipt");
      } finally { if(previous===undefined) delete process.env.AGY_COMFY_HOME; else process.env.AGY_COMFY_HOME=previous; }
    } finally {
      sidecar.stop();
    }
  });

  test("dist/hook.mjs outputs valid camelCase protojson context for shell polling & SessionStart wakeups, failing open", async () => {
    const dataDir = path.join(tmpRoot, "hook-data");
    const store = new PluginStore(dataDir);
    store.enqueueWakeup({
      jobId: "job-done-9",
      promptId: "p-9",
      conversationId: "conv-h",
      workflowName: "Wan Video",
      status: "completed",
      createdAt: new Date().toISOString(),
    });

    const hookBin = path.join(repoRoot, "dist", "hook.mjs");

    const runHook = (stdinObj) =>
      new Promise((resolve, reject) => {
        const child = execFile("node", [hookBin], {
          env: { ...process.env, AGY_COMFYUI_DATA_DIR: dataDir, AGY_COMFYUI_NO_POINTER: "1" },
        }, (err, stdout) => {
          if (err) reject(err);
          else resolve(JSON.parse(stdout));
        });
        child.stdin.write(typeof stdinObj === "string" ? stdinObj : JSON.stringify(stdinObj));
        child.stdin.end();
      });

    const preTool = await runHook({
      hookEventName: "PreToolUse",
      toolCall: { name: "run_command", args: { CommandLine: "curl http://127.0.0.1:8188/history/abc" } },
    });
    assert.equal(preTool.decision, "allow");
    assert.ok(preTool.reason.includes("comfyui_wait_job"));
    const pythonPoll = await runHook({
      hookEventName: "PreToolUse",
      toolCall: { name: "run_command", args: { CommandLine: "python -c \"import urllib.request; urllib.request.urlopen('http://127.0.0.1:8188/queue')\"" } },
    });
    assert.equal(pythonPoll.decision, "allow");
    assert.match(pythonPoll.reason, /comfyui_run_workflow.*mode: 'async'/);

    const sessionStart = await runHook({ hookEventName: "SessionStart", conversationId: "conv-h" });
    assert.equal(sessionStart.injectSteps.length, 1);
    assert.ok(sessionStart.injectSteps[0].systemMessage.systemMessage.includes("job-done-9"));

    assert.deepEqual(await runHook({hookEventName:"PreInvocation",conversationId:"conv-h"}),{}); // no duplicate hook injection
    const active={id:"job-new-10",promptId:"p-10",conversationId:"conv-h",workflowName:"new work",
      mode:"async",status:"queued",createdAt:new Date().toISOString(),outputs:[],progress:{isDeterminate:false,percent:0,label:"queued"}};
    store.saveJob(active);
    const changed=await runHook({hookEventName:"PreInvocation",conversationId:"conv-h"});
    assert.match(changed.injectSteps[0].systemMessage.systemMessage,/job-new-10/);
    assert.doesNotMatch(changed.injectSteps[0].systemMessage.systemMessage,/job-done-9/);
    store.finishJob({...active,status:"completed"});
    const completed=await runHook({hookEventName:"PreInvocation",conversationId:"conv-h"});
    assert.match(completed.injectSteps[0].systemMessage.systemMessage,/job-new-10\(completed\)/);
    assert.doesNotMatch(completed.injectSteps[0].systemMessage.systemMessage,/job-done-9/);
    assert.deepEqual(await runHook({hookEventName:"PreInvocation",conversationId:"conv-h"}),{});
    assert.deepEqual(await runHook({hookEventName:"SessionStart",conversationId:"different-conversation"}),{});
    assert.deepEqual(await runHook({hookEventName:"SessionStart"}),{});
    // Fail-open check on malformed stdin
    const malformed = await execFileAsync("bash", ["-c", `printf "not-json" | node "${hookBin}"`]);
    assert.equal(malformed.stdout.trim(), "{}");
  });
});
