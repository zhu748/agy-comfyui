> 上游 95fe7f6 原研究记录，不是本次整合版的验收结果。当前结论以同目录的 [RESEARCH.md](RESEARCH.md) 为准。

# RESEARCH.md — Antigravity 插件机制与 ComfyUI 协议调研报告

> 本报告基于 Google Antigravity 官方文档、官方 `plugin.schema.json`、`@modelcontextprotocol/sdk` / `@modelcontextprotocol/ext-apps` 源码类型定义、`dsh-comfyui`（MIT）与 `comfy-mcp`（AGPL-3.0-or-later）源码阅读，以及 ComfyUI `server.py` / `protocol.py` / `execution.py` 实际源码调研整理。

---

## 一、能力分级总览表（Antigravity 官方支持 vs 限制 vs 暂不支持）

| 能力维度 | 分类 | 官方支持情况 / 实测依据 | `agy-comfyui` 的实现策略 |
| --- | --- | --- | --- |
| **Plugin Manifest 规范** | 官方明确支持 | `plugin.json`（严格 `additionalProperties: false`）、`mcp_config.json`、根目录 `hooks.json`、`sidecars/<name>/sidecar.json`、`rules/*.md`（总计 ≤24 KB）、`skills/<name>/SKILL.md` | 严格遵循 Schema 并内置 `scripts/validate-plugin.mjs`（若宿主机存在 `agy` 则联动调用 `agy plugin validate --strict`） |
| **MCP 长耗时异步后台等待与原会话唤醒** | 官方明确支持 | `mcp_config.json` 中 `tools.<toolName>.background: "always"` 将持久等候型 MCP 工具纳入 Antigravity 后台任务管理；工具返回后自动唤醒原会话 | `comfyui_wait_job` 配置 `eager: true` + `background: "always"`，底层使用 WebSocket 事件挂起等候，不轮询 |
| **会话隔离标识传递** | 官方明确支持 | Antigravity 在 `tools/call` 请求的 `_meta["antigravity.google/root_conversation_id"]` 注入根会话 ID | `JobManager` 持久化记录 `conversationId`，支持按会话隔离队列及任务通知 |
| **MCP Apps 原生交互界面** | 官方明确支持（Antigravity App） | `ui://` 资源（`text/html;profile=mcp-app`，≤10 MiB）、`_meta["com.google.antigravity/ui"].entrypoints`（`aux_pane` 侧边栏 + `global` 全屏）、行内结果卡片、主题变量与字体自动同步 | 提供 `studio.html`（4 大页签全功能工作台）和 `inline-card.html`（对话内实时卡片），同时保留标准 JSON + `ImageContent` 降级兼容 |
| **Sidecar 常驻后台与 `agentapi`** | 官方明确支持（需用户显式授权） | `sidecars/<name>/sidecar.json` 在 `~/.gemini/config/config.json` 中配置 `sidecars["agy-comfyui/comfyui-watcher"] = { enabled: true }` 后随 App 启动并获注入 `agentapi` CLI（`send-message` / `new-conversation`） | 默认 `notifyMode: "none"` 且默认不启用 Sidecar；仅在用户显式同意授权后写入配置并按策略单次去重唤醒 |
| **MCP `notifications/progress` 进度条** | 协议支持 / 宿主表现差异 | MCP Server 可通过 `sendNotification("notifications/progress")` 上报 `_meta.progressToken` 进度；但不同 Antigravity 宿主界面对内置工具卡片原生进度条的渲染粒度未作统一承诺 | **双轨机制**：标准端发送 `notifications/progress`；同时通过 MCP Apps (`inline-card.html` + `studio.html`) 保证毫秒级真实进度条与预览图呈现 |
| **MCP App 沙箱安全限制** | 官方明确限制 | Iframe 为 `default-deny` CSP（`connect-src 'none'`）、禁用 `localStorage/sessionStorage`、关闭面板**不发送** `ui/resource-teardown`、单个 `CallToolResult` 持久化上限 1 MiB、单视图最多 4 个并发 `tools/call` | 一切资源均通过 `app.callServerTool` 串行队列（并发上限 2）按需传输，媒体转为 `<700 KB` 的 `data:` URL；大图/视频引导本地查看或 `downloadFile` |
| **CLI / IDE 扩展兼容性** | 环境差异 | Antigravity CLI 与 IDE 扩展主要消费 stdio MCP 文本/图片内容、Hooks、Skills 和 Rules；不运行 App 专属 Sidecar / `ui://` | 所有核心功能均可通过模型工具纯文本 + `ImageContent` 完整使用，不强依赖 GUI |
| **私有数据库注入 / 进程劫持 / `Stop` Hook 长阻塞** | 明确不支持 / 禁止 | Antigravity 文档禁止读写内部私有 DB；`Stop` Hook 具有约 30 秒同步超时 | 完全不触碰私有数据库；坚持 MCP / Sidecar / Hook 官方通道 |

---

## 二、参考项目源码深度对比结论

### 1. `dsh-comfyui`（MIT 开源项目）核心值得借鉴与重实现的部分

1. **图解析与参数提取（`graph.ts` / `convert.ts` / `params.ts`）**：
   - 将 ComfyUI 导出的 UI Workflow（`nodes` + `links`）转换为可提交 `/prompt` 的 API Prompt；正确跳过 LiteGraph 中的 `seed` 自动附加项 `control_after_generate`，消除节点参数偏移错位。
   - 穿透 `Reroute`、`PrimitiveNode`、`SetNode` / `GetNode` 虚拟变量连线以及 `mode === 4`（Bypass）与 `mode === 2`（Mute）节点。
   - 展平 ComfyUI V3 `DynamicCombo` `{ value, values }` 嵌套字典。
   - 顺着采样器 `positive`/`negative` 连线精准区分正反向提示词；对 `steps`/`width`/`height` 等 `INT` 参数严格取整；为媒体加载节点自动分配 **Load Area**（`image_1`、`video_1`、`audio_1`）。
2. **每工作流独立 Skill 包与 `.zip` 预设导入导出（`skillpack.ts` / `transfer.ts`）**：
   - 每个工作流拥有独立隔离目录与 `SKILL.md`，严格阻断 `..` 路径穿越与 ZipSlip。
   - 导入同类名称工作流时默认自动后缀避让，绝不静默覆盖既有文件。
3. **精准任务取消与媒体管理**：
   - 取消任务前先核对 `/queue`：若处于 `queue_pending` 则只调用 `POST /queue { delete: [prompt_id] }`；若处于 `queue_running` 则发送带 `prompt_id` 的 `/interrupt`，绝不误杀同队列其他用户任务。

### 2. 为何不直接封装 `Comfy-Org/comfy-mcp`

1. **许可证冲突规避**：`comfy-mcp` 与底层的 `comfy-cli` 采用 **AGPL-3.0-or-later**，而本插件需作为干净独立发行的 MIT 插件，故**未复制任何 `comfy-mcp` 源代码**，全部 TypeScript 客户端均按照 ComfyUI 官方开放 HTTP/WS 协议栈纯净实现。
2. **实效与延迟问题**：源码查验显示 `comfy-mcp` 仍依赖通过子进程调用 `comfy-cli` 或每 2 秒轮询 `comfy jobs status`，无法原生直连二进制实时预览帧（`BinaryEventTypes` 1 / 4），也不具备 UI-to-API 转换与每工作流独立 Skill 包系统。
3. **跨平台参考确认的本地桌面约定**：通过公开 Comfy Desktop 协议约定，Windows ComfyUI Desktop 将动态监听端口写入 `%APPDATA%\Comfy Desktop\port-locks\port-<port>.json`（含 `pid`、`installationName`、`timestamp`），本插件使用 Node 原生 `fs` + `process.kill(pid, 0)` 净室实现端口锁定自动探测。

---

## 三、ComfyUI WebSocket & HTTP 关键协议细节

- **消除竞态的唯一关联设计**：在提交 `POST /prompt` **之前**先生成客户端 UUID `prompt_id` 并随 `{ prompt, client_id, prompt_id }` 一并提交，杜绝因工作流全部命中缓存（毫秒级完成）导致的漏监听 `execution_start` / `execution_success`。
- **完整文本事件状态机**：`feature_flags`（协商预览元数据支持）、`status`、`execution_start`、`execution_cached`、`executing`、`progress`、`progress_state`、`executed`、`execution_success`、`execution_error`、`execution_interrupted`。
- **完整二进制帧解码**：大端序 `uint32be` 帧头：
  - Type `1` (`PREVIEW_IMAGE`): `[1][1=JPEG|2=PNG][ImageBytes]`
  - Type `3` (`TEXT`): `[3][nodeIdLen][nodeId][UTF8Text]`
  - Type `4` (`PREVIEW_IMAGE_WITH_METADATA`): `[4][metaLen][metaJSON][ImageBytes]`
- **诚实进度显示原则**：只有收到真实采样器的 `progress`（`max > 0`）才计算并展示步数百分比（例如 `KSampler · 18/28 Steps (64%)`）；节点切换（例如加载模型、CLIP 编码、VAE 解码）时清除上一节点残留进度，如实展示当前运行节点名称与不确定脉冲条，**绝不伪造整体完成百分比**。
- **断线重连恢复**：WebSocket 断线采用指数退避（500ms → 15s）自动重连，重连成功瞬间即刻执行一次 `/queue` 与 `/history/{prompt_id}` 状态校对，接管断网期间已完成或失败的任务。

---

## 四、本开发环境的验证边界声明

当前 Linux 开发容器内未安装 Google Antigravity 桌面端（无 `agy` CLI）及 Windows ComfyUI Desktop 本机实例。因此：
- 所有 HTTP API、WebSocket 文本与二进制帧、断线恢复、MCP Stdio 握手、`notifications/progress`、Hooks 与 Sidecar `agentapi` 分发均已通过自研 RFC 6455 Mock Server 与真实子进程完成了自动化端到端验证。
- Windows ComfyUI Desktop 实机连接、Antigravity App 面板渲染及实机 GPU 生成将在安装至用户 Windows 宿主机后进行实环境验收。
