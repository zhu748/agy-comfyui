# ARCHITECTURE.md — agy-comfyui 插件系统架构

## 一、总体架构图

```mermaid
flowchart LR
  subgraph Host["Google Antigravity 宿主"]
    Agent["Agent 对话执行引擎"]
    Panel["MCP Apps 面板\n(studio.html / inline-card.html)"]
    BgTask["Background Tasks\n(comfyui_wait_job)"]
    Hooks["Lifecycle Hooks\n(SessionStart / PreToolUse)"]
    SidecarMgr["Sidecar 管理器\n(可选 · agentapi)"]
  end

  subgraph Plugin["agy-comfyui 插件核心"]
    MCP["dist/mcp-server.mjs\n(17 Model Tools + 5 App Tools)"]
    HookBin["dist/hook.mjs"]
    SidecarBin["dist/sidecar.mjs"]
    JM["JobManager\n状态机 / 预览 / 资产归档"]
    WF["Workflow Engine\n图转换 / 参数提取 / 验证 / Skill / Zip"]
    Store["PluginStore\n原子 JSON 持久化 + 目录权限检查"]
    WS["ComfyWsMonitor\nWS 持久连接 + 二进制预览解码 + 重连"]
    HTTP["ComfyClient + Discovery\nport-locks 探测 + HTTP API"]
  end

  subgraph LocalComfy["Windows ComfyUI Desktop (127.0.0.1)"]
    PortLock["%APPDATA%/Comfy Desktop/port-locks"]
    ComfyHTTP["ComfyUI HTTP API\n(/prompt, /history, /queue, /view)"]
    ComfyWS["ComfyUI WebSocket\n(/ws?clientId=...)"]
  end

  Agent --> MCP
  Panel <-- "app.callServerTool (<=2并发)" --> MCP
  Agent -.-> BgTask --> MCP
  Hooks --> HookBin --> Store
  SidecarMgr --> SidecarBin
  MCP --> JM
  MCP --> WF
  SidecarBin --> JM
  JM <--> Store
  JM <--> WS
  JM <--> HTTP
  HTTP --> PortLock
  HTTP <--> ComfyHTTP
  WS <--> ComfyWS
  SidecarBin -. "opt-in agentapi send-message" .-> SidecarMgr
```

---

## 二、异步任务与实时进度时序图

```mermaid
sequenceDiagram
  participant U as 用户 / Antigravity Agent
  participant MCP as MCP Server (mcp-server.mjs)
  participant JM as JobManager
  participant Comfy as Windows ComfyUI Desktop

  U->>MCP: comfyui_run_workflow(workflowId, params, mode="async")
  JM->>JM: 预生成 prompt_id (UUID) 与 jobId，写入 store.json
  JM->>Comfy: POST /prompt { prompt, client_id, prompt_id }
  MCP-->>U: 立即返回 { jobId, promptId, status: "queued" } (+ Inline Card)

  U->>MCP: comfyui_wait_job(jobId) [background: "always"]
  Note over U,MCP: Antigravity 将等待挂起为后台任务，Agent 释放且不消耗轮询 Token

  Comfy-->>JM: WS: execution_start / executing(KSampler)
  Comfy-->>JM: WS: progress(18/28) & Binary Frame 1/4 预览图
  JM-->>MCP: sendNotification("notifications/progress", ...)
  Comfy-->>JM: WS: execution_success(prompt_id)

  JM->>Comfy: GET /history/{prompt_id} & GET /view?filename=...
  JM->>JM: 归档媒体至 PLUGIN_DATA/outputs & 记录 AssetRecord
  JM-->>MCP: 在 200ms 内触发 waiter 完成回调
  MCP-->>U: 返回输出路径与内联 ImageContent，唤醒原对话继续后续流程
```

---

## 三、核心模块职责

| 目录 / 文件 | 职责与关键实现 |
| --- | --- |
| [`src/config/paths.ts`](file:///home/antigravity/agy-comfyui/src/config/paths.ts) | 多进程共享数据目录定位（`AGY_COMFYUI_DATA_DIR` / `PLUGIN_DATA` / `runtime-dir.json`），原子写文件（写临时文件再 `renameSync`），`assertPathAuthorized` 与 `isWithinDir` 沙箱边界检查 |
| [`src/comfyui/discovery.ts`](file:///home/antigravity/agy-comfyui/src/comfyui/discovery.ts) | 扫描 Windows/macOS/Linux `Comfy Desktop/port-locks/port-*.json`，校对进程存活后并发探测可用实例；强制默认仅允许 `127.0.0.1` / `localhost` 回环地址 |
| [`src/comfyui/client.ts`](file:///home/antigravity/agy-comfyui/src/comfyui/client.ts) | 统一 HTTP 客户端：支持 `/api` 前缀自适应、预分配 `prompt_id` 提交、按队列位置区分删队与靶向 `/interrupt`、防覆盖上传、`/api/v2/userdata` 降级兼容 |
| [`src/comfyui/ws-monitor.ts`](file:///home/antigravity/agy-comfyui/src/comfyui/ws-monitor.ts) | Node 22 原生 WebSocket 持久监控，`feature_flags` 握手，解析全量文本事件及二进制 Frame Type `1`/`3`/`4`，指数退避断线重连并发出 `reconnected` 对账信号 |
| [`src/jobs/job-manager.ts`](file:///home/antigravity/agy-comfyui/src/jobs/job-manager.ts) | 实时任务状态机、诚实进度计算、瞬态预览缓存、即刻归档输出与元数据、`pendingWakeups` 去重队列、启动及重连自动对账恢复 |
| [`src/workflows/`](file:///home/antigravity/agy-comfyui/src/workflows/convert.ts) | `graph.ts`（虚拟 Set/Get/Reroute/Bypass 链路解析、连通分量分析）、`convert.ts`（UI→API 映射与 V3 DynamicCombo 展平）、`params.ts`（正反提示词/Seed/Load Area 提取与安全克隆覆写）、`analyze.ts`（节点/模型离线与在线校验）、`skillpack.ts`（每工作流独立安全 `SKILL.md`）、`transfer.ts`（`fflate` `.zip` 预设包导入导出） |
| [`src/mcp/`](file:///home/antigravity/agy-comfyui/src/mcp/tools.ts) | 17 个模型工具 + 5 个 App 专属工具，支持 MCP Apps 资源（`ui://agy-comfyui/studio.html` & `inline-card.html`）以及纯文本/`ImageContent` 非 UI 降级兼容 |
| [`src/sidecar/main.ts`](file:///home/antigravity/agy-comfyui/src/sidecar/main.ts) | 后台独立监听进程，默认 `notifyMode: "none"`（安全静默归档）；仅用户显式启用后方调用 `agentapi send-message` / `new-conversation` 且保证每任务最多通知一次 |
| [`src/hooks/main.ts`](file:///home/antigravity/agy-comfyui/src/hooks/main.ts) | 极速 (<5ms) Hook：拦截终端 `curl 127.0.0.1:8188/history` 轮询并引导改用 WebSocket 工具；在 `SessionStart`/`PreInvocation` 提示未消费的已完成任务 |
| [`src/ui/`](file:///home/antigravity/agy-comfyui/src/ui/studio.tsx) | 基于 Preact + `@modelcontextprotocol/ext-apps` 构建零外链单文件 HTML 面板，适配浅/深双色与简中/英文，自带 <=2 并发 RPC 队列控制 |

---

## 四、安全边界设计

1. **网络边界**：默认仅允许 `127.0.0.1` / `localhost` / `::1`，从根本上阻止工作流与本地图片泄露至外网或局域网第三方。
2. **文件边界**：所有上传与工作流技能读写均执行 `realpathSync` + `path.relative` 校验；删除资产强制校验 `confirm === true` 且仅清理插件自身 `outputsDir` 内归档文件；绝不修改用户 ComfyUI 目录、PyTorch、CUDA 或模型文件。
3. **UI CSP 边界**：前端完全内联打包，不依赖任何 CDN、不读写 `localStorage`，大图预览严控在 `700 KB` 二进制（`CallToolResult` < 1 MiB）。
4. **隐私与配置保护**：Windows 安装脚本备份用户原 `~/.gemini/config/config.json`，Sidecar 默认关闭，`notifyMode` 默认 `"none"`，不经用户确认绝不自动启动新 AI 会话。
