// Standalone diagnostic for the RELEASE bundle. Uses only Node built-ins.
// No CLI installation, background service, cloud call, or existing plugin state.
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const bundle = fileURLToPath(new URL("../../", import.meta.url));
const usage = "node scripts/windows/smoke.mjs [--url http://127.0.0.1:8188] [--generate]";
const check = (condition, reason) => {
  if (!condition) throw Error(reason);
};
const clean = (s) =>
  String(s || "")
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ")
    .slice(0, 400);
const pass = (s) => console.log("PASS " + s);
const info = (s) => console.log("INFO " + s);
function options(argv) {
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0])) return { help: true };
  let url,
    generate = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--generate" && !generate) {
      generate = true;
      continue;
    }
    if (argv[i] === "--url" && !url) {
      const value = argv[++i];
      check(
        typeof value === "string" &&
          /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?\/?$/i.test(value),
        "--url 仅接受 HTTP 本机回环地址与端口，不接受密码、远程主机、路径或查询参数。",
      );
      const u = new URL(value);
      check(u.port !== "0", "端口不能为零。");
      if (u.hostname === "localhost") u.hostname = "127.0.0.1";
      url = u.origin;
      continue;
    }
    throw Error(usage);
  }
  return { url, generate };
}

// A small single-connection JSON-RPC/MCP stdio client: one async operation
// per request, one notification subscription, no shell, no HTTP polling.
const toolName = (k) => "comfyui_" + k;
function rpc(temp, signal) {
  const env = {
    AGY_COMFYUI_PREFLIGHT: "1",
    AGY_COMFYUI_NO_POINTER: "1",
    AGY_COMFYUI_DATA_DIR: path.join(temp, "shared"),
    PATH: path.dirname(process.execPath),
    HOME: temp,
    USERPROFILE: temp,
    AGY_COMFY_HOME: path.join(temp, "isolated-studio"),
    XDG_DATA_HOME: temp,
    LOCALAPPDATA: temp,
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
  };
  if (process.platform === "win32" && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const child = spawn(process.execPath, [path.join(bundle, "dist", "mcp-server.mjs")], {
    cwd: temp,
    env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const ended = once(child, "close").catch(() => []),
    lines = createInterface({ input: child.stdout }),
    wait = new Map(),
    tokens = new Map();
  let seq = 0,
    closed = false;
  const settle = (id, e, v) => {
    const p = wait.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    wait.delete(id);
    tokens.delete(id);
    e ? p.reject(e) : p.resolve(v);
  };
  const rejectAll = (why) => {
    closed = true;
    for (const id of wait.keys()) settle(id, new Error(why));
  };
  const abort = () => rejectAll("本次等待被中断；不会重试、取消或删除 ComfyUI 的任务。");
  signal.addEventListener("abort", abort, { once: true });
  child.stderr.resume(); // do not echo environment-specific logs or private info
  child.on("error", (e) => rejectAll("无法启动发行包的 MCP 程序：" + clean(e.code)));
  child.stdin.on("error", () => rejectAll("本地 MCP 输入已关闭。"));
  child.once("close", () => rejectAll("本地 MCP 连接已关闭。"));
  lines.on("line", (line) => {
    try {
      const v = JSON.parse(line);
      if (v.id != null) {
        settle(v.id, v.error ? new Error(clean(v.error.message)) : null, v.result);
      } else if (v.method === "notifications/progress") {
        tokens.get(v.params?.progressToken)?.(v.params);
      }
    } catch {
      rejectAll("MCP 程序输出了无效的 JSON 行。");
    }
  });
  const send = (v) => child.stdin.write(JSON.stringify(v) + "\n");
  const request = (method, params, timeoutMs = 34000, progress) => {
    if (closed || signal.aborted) return Promise.reject(Error("MCP 请求已结束。"));
    const id = ++seq;
    if (progress) {
      params = { ...params, _meta: { progressToken: id } };
      tokens.set(id, progress);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(id, Error("等待 " + method + " 超时。")), timeoutMs);
      wait.set(id, { resolve, reject, timer });
      try {
        send({ jsonrpc: "2.0", id, method, params });
      } catch (e) {
        settle(id, e);
      }
    });
  };
  async function call(tool, args = {}, timeout, progress) {
    const r = await request("tools/call", { name: toolName(tool), arguments: args }, timeout, progress);
    check(
      r && !r.isError,
      "comfyui_" + tool + "：" + clean(r?.content?.find((x) => x.type === "text")?.text || "工具失败"),
    );
    const data =
      r.structuredContent || JSON.parse(r.content?.find((x) => x.type === "text")?.text || "null");
    check(data && typeof data === "object", "工具结果无效：" + tool);
    return { ...data, _images: r.content?.filter((x) => x.type === "image") || [] };
  }
  async function close() {
    signal.removeEventListener("abort", abort);
    rejectAll("结束");
    lines.close();
    child.stdin.end();
    const soft = setTimeout(() => child.kill("SIGTERM"), 350),
      hard = setTimeout(() => child.kill("SIGKILL"), 1600);
    try {
      await ended;
    } finally {
      clearTimeout(soft);
      clearTimeout(hard);
    }
  }
  return {
    request,
    call,
    initialized: () => send({ jsonrpc: "2.0", method: "notifications/initialized" }),
    close,
  };
}

async function colorCard() {
  const file = path.join(bundle, "examples", "01-local-smoke.api.json"),
    raw = await readFile(file, "utf8");
  check(Buffer.byteLength(raw) < 8192, "色卡样例异常，不会执行。");
  const g = JSON.parse(raw);
  const expected = {
    1: {
      class_type: "EmptyImage",
      inputs: { width: 128, height: 96, batch_size: 1, color: 2631980 },
      _meta: { title: "本地连接测试色卡" },
    },
    2: { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "agy-studio/smoke" } },
  };
  check(
    isDeepStrictEqual(g, expected),
    "色卡样例内容不符合本版约定；为避免运行用户替换的工作流，不会提交。",
  );
  // Even a concurrent run has its own prefix. Never delete or overwrite existing output.
  const name = "smoke-" + randomUUID();
  g["2"].inputs.filename_prefix = "agy-studio/" + name;
  return { graph: g, name };
}
async function run(o) {
  const version = process.versions.node.split(".").map(Number);
  check(version[0] > 22 || (version[0] === 22 && version[1] >= 15), "需要 Node.js 22.15 或以上。");
  try {
    await access(path.join(bundle, "dist", "mcp-server.mjs"));
  } catch {
    throw Error("未找到 dist/mcp-server.mjs；请完整解压发行包。");
  }
  const temp = await mkdtemp(path.join(tmpdir(), "agy-comfy-smoke-"));
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  let client,
    attempt = false;
  try {
    client = rpc(temp, controller.signal);
    const hi = await client.request(
      "initialize",
      {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "agy-comfyui-local-smoke", version: "1.0.0" },
      },
      10000,
    );
    check(hi?.serverInfo?.name === "agy-comfyui", "MCP 不是 agy-comfyui 发布程序。");
    client.initialized();
    const listing = await client.request("tools/list", {});
    for (const name of [
      "connect",
      "get_settings",
      "system_info",
      "list_nodes",
      "list_models",
      "import_workflow",
      "validate_workflow",
      "run_workflow",
      "find_submission",
      "wait_job",
      "get_outputs",
    ])
      check(
        listing.tools?.some((t) => t.name === toolName(name)),
        "缺少工具：" + name,
      );
    pass(
      "已与发布包 MCP 握手：" +
        clean(hi.serverInfo.version) +
        "（协议 " +
        clean(hi.protocolVersion) +
        "）。",
    );
    const use = client.call;
    let cnn;
    try {
      cnn = await use("connect", o.url ? { url: o.url, autoDetect: false } : { autoDetect: true });
    } catch (e) {
      throw Error(
        clean(e?.message) +
          "。请先启动 ComfyUI Desktop，核对它显示的本地 API 端口，并确认 WebSocket 可用。",
      );
    }
    const sysInfo = await use("system_info");
    let liveTransport = cnn.ws?.connected || sysInfo.ws?.connected;
    // HTTP readiness and the WS upgrade are separate. A route fallback can
    // legitimately finish after the first system snapshot.
    const deadline = performance.now() + 4500;
    while (cnn.connected === true && !liveTransport && performance.now() < deadline) {
      await delay(100, undefined, { signal: controller.signal });
      liveTransport = (await use("get_settings", {}, 5000)).connection?.connected === true;
    }
    check(
      cnn?.connected === true && liveTransport,
      "ComfyUI WebSocket 未连通。",
    );
    pass("本机 ComfyUI HTTP + WebSocket 已连接：" + clean(cnn.url));
    const sys = sysInfo.systemStats;
    check(sys?.system && Array.isArray(sys.devices), "系统摘要格式异常。");
    pass("系统摘要可读；识别设备 " + sys.devices.length + " 个。");
    const nodes = await use("list_nodes", { limit: 1 });
    check(
      Number.isInteger(nodes.totalInstalled) && nodes.totalInstalled > 0 && nodes.nodes?.length > 0,
      "没有可用节点。",
    );
    pass("可读取节点目录：" + nodes.totalInstalled + " 类。");
    const categories = await use("list_models", { limit: 250 });
    check(Array.isArray(categories.folders), "模型类别接口响应异常。");
    if (categories.folders.length) {
      const folder = categories.folders.includes("checkpoints") ? "checkpoints" : categories.folders[0];
      const group = await use("list_models", { type: folder, limit: 1 });
      check(Number.isInteger(group.total) && Array.isArray(group.models), "模型目录响应异常。");
      pass(
        "模型类别 " +
          categories.folders.length +
          " 项；" +
          clean(folder) +
          " 含 " +
          group.total +
          " 项。没有下载或加载模型。",
      );
    } else pass("模型类别成功返回空列表；没有下载或加载模型。");
    if (!o.generate) {
      info("只读模式：未导入工作流、未生成文件；如要写入一张测试色卡，请显式加 --generate。");
      return;
    }
    const { graph, name } = await colorCard(),
      wf = (await use("import_workflow", { name: "Windows 本机验收色卡", workflowJson: graph })).workflow;
    check(wf?.id, "未能导入本地色卡。");
    const pinned = { workflowId: wf.id, expectedWorkflowUpdatedAt: wf.updatedAt, expectedComfyUrl: cnn.url };
    const v = await use("validate_workflow", { ...pinned, includePlan: true });
    check(
      v.valid === true && v.liveValidated === true && v.missingNodes?.length === 0 && v.missingModels?.length === 0 &&
      v.executionPlan?.workflowUpdatedAt === wf.updatedAt && v.executionPlan?.comfyUrl === cnn.url,
      "色卡未通过实时节点校验：" +
        clean(
          v.issues
            ?.map((x) => x.message)
            .slice(0, 3)
            .join("；"),
        ),
    );
    pass("128×96 无模型色卡已通过当前 ComfyUI 的节点验证。");
    info("仅提交一次。将保留 ComfyUI 输出目录中的 agy-studio/" + name + "*.png。");
    attempt = true;
    const t = performance.now();
    const idempotencyKey = "local-smoke-" + randomUUID();
    const request = { ...pinned, idempotencyKey, mode: "async" };
    const submitted = await use("run_workflow", request);
    const first = submitted.job;
    check(first?.id, "提交结果缺少任务 ID。");
    info(
      "任务 ID：" +
        clean(first.id) +
        (first.promptId ? "，ComfyUI prompt_id：" + clean(first.promptId) : ""),
    );
    const ended = await use("wait_job", { jobId: first.id, timeoutSec: 105 }, 112000, (p) => {
      if (p?.message) info("任务事件：" + clean(p.message));
    });
    check(
      ended.job?.id === first.id && ended.job.status === "completed",
      "任务尚未确认成功（" + clean(ended.job?.status || "未知") + "）。",
    );
    pass(
      "收到任务成功终态。从提交到返回约 " +
        ((performance.now() - t) / 1000).toFixed(2) +
        " 秒（不是界面或事件传输延迟）。",
    );
    const found = await use("find_submission", { idempotencyKey });
    check(found.found === true && found.job?.id === first.id, "未能按原幂等键找回任务。");
    const replay = await use("run_workflow", request);
    check(replay.replayed === true && replay.jobIds?.length === 1 && replay.jobIds[0] === first.id,
      "原请求重放未返回相同任务 ID。");
    pass("原提交键可找回同一个任务，重放返回原 ID。");
    const media = await use("get_outputs", { jobId: first.id, includeImageBlocks: true });
    const outputs = media.assets;
    const im =
      Array.isArray(outputs) &&
      outputs.find(
        (x) =>
          x.type === "output" &&
          x.nodeId === "2" &&
          x.kind === "image" &&
          x.mimeType === "image/png" &&
          x.subfolder === "agy-studio" &&
          typeof x.filename === "string" &&
          x.filename.startsWith(name),
      );
    check(im, "终态未找到这次验收专属的新 PNG 输出；请查看本机输出目录。");
    check(outputs.length === 1 && media._images.length === 1, "结果集合不唯一；已停止校验。");
    const b = Buffer.from(media._images[0].data || "", "base64");
    check(
      b.length >= 33 &&
        b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
        b.toString("ascii", 12, 16) === "IHDR" &&
        b.readUInt32BE(16) === 128 &&
        b.readUInt32BE(20) === 96,
      "输出的 PNG 头部或尺寸不符合测试色卡。",
    );
    pass(
      "已读回 PNG 头，尺寸 128×96；文件保留在 ComfyUI 输出目录相对路径：" +
        clean(im.subfolder + "/" + im.filename),
    );
  } catch (e) {
    if (attempt) info("不会自动重试、取消或删除输出。若提交结果不确定，请先核对原任务或上述输出前缀。");
    throw e;
  } finally {
    try {
      if (client) await client.close();
    } finally {
      try {
        await rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
      } finally {
        process.removeListener("SIGINT", stop);
        process.removeListener("SIGTERM", stop);
      }
    }
  }
}
try {
  const o = options(process.argv.slice(2));
  if (o.help) console.log(usage + "\n默认仅读。--generate 明确允许提交一张无模型色卡并保留其 PNG。");
  else {
    await run(o);
    info("此命令不测试采样步数、真实 Antigravity GUI、侧车或原会话续接；没有启动持久后台程序。");
    pass("本次所选本机验收已结束。");
  }
} catch (e) {
  console.error("FAIL " + clean(e?.message ?? e));
  process.exitCode = 1;
}
