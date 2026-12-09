> 历史记录：以下研究针对交付版 0.1.x；工具名、入口与当前结论以本包根目录文档为准。

# agy-comfyui 研究笔记与兼容性边界

核查日期：2026-12-09。目标是 **Windows 上本地 ComfyUI Desktop + Google Antigravity**。先从公开协议和源码确认对端会做什么，再决定插件能承诺什么。下文的「官方」指有公开文档或对应上游版本源码；不是本机已跑通的同义词。本次开发机不是用户的 Windows 机器；发布版具体测试、测量条件和仍需验收的项目见 [TEST_REPORT.md](../../TEST_REPORT.md)。

## 1. 能力结论：什么能立即返回，什么能唤醒会话？

| 问题 | 可核实的能力 | 工程结论及边界 |
|---|---|---|
| 提交后 Agent 能否结束工具调用？ | 普通 MCP 工具就可以返回结构化句柄；Google 另允许在服务端配置中对单个工具设置 `tools.<toolName>.background` 为 `always` 或 `off`。 | 采用应用层 job ID，不把几个小时的视频绑在一次请求上。不要求用户开另一个终端，不让模型发定时查询。宿主的后台工具设置与插件自己的后台队列是两件事。 |
| 谁持续监听？ | 插件可附带 [Sidecar](https://antigravity.google/docs/sidecars/)。启用后由 Antigravity 管理进程、崩溃重启；**默认禁用，需用户显式打开**。 | 一条活着的监控进程可以持有 WebSocket 并写入任务状态；普通 stdio MCP 进程退出不等于无限期后台服务。若两者及宿主都关掉，不能承诺当时通知；之后只能依据队列/历史恢复。 |
| 哪个界面能显示进度和预览？ | [Google MCP Apps](https://antigravity.google/docs/mcp-apps/)：**Antigravity App v2.34.0+** 在握手中声明 `io.modelcontextprotocol/ui` 时可以挂载内联卡片。专有 `com.google.antigravity/ui` 扩展提供侧栏 `aux_pane`／全屏 `global`。CLI 和 IDE 不挂载这个 iframe。 | 面板画节点采样进度；没有总量时用「运行中」「排队中」。非 UI 客户端保留文本、结构化结果和可返回的媒体。工具的 MCP 进度通知**不是**宿主原生进度条必定渲染的证明。 |
| 完成能否通知原会话？ | [Sidecar agentapi](https://antigravity.google/docs/sidecars/#agentapi) 公开了 `agentapi send-message <conversation_id> <prompt>`；[PostToolUse Hook](https://antigravity.google/docs/hooks/#posttooluse) 有可信的宿主 `conversationId`。 | 可以设计明确的会话绑定后定向发送；**不是**跨会话猜「最近聊天」，也不是 MCP 自动附送原会话 ID。绑错、无权、宿主未运行或拒绝发送时，应保留任务并显示未送达。真实 Windows 宿主收取、恢复及模型继续执行要分别验收。 |
| 能否从面板继续当前对话？ | `ui/message` 的 `app.sendMessage()` 默认目标是当前线程，须宿主提供消息能力。全屏 `global` 没有 conversation-only 能力。增加 Google 专有目标 `new` 才要求同项目新会话。 | 侧栏中明确点击「发到当前对话」与后台自动回唤不同。面板未挂载不能作为可靠推送来源，也不能替任意历史会话发消息。 |
| 能否配置新会话？ | Sidecar 的 `agentapi new-conversation <prompt>` 要求宿主中显式配置对应 `projectId`；MCP App 的 `ui/message` 也有 Google 专有选项。 | 两者都不是恢复原会话。应默认关闭，不以项目名猜 ID，不把用户提示词或不可信节点输出拼成后台指令。一个任务的通知失败不等于要重跑图。 |
| 能自动把图放回聊天？ | 同步工具结果可携带标准 MCP 图片内容；支持 UI 的 App 可按工具的 `ui://` 资源显示预览。 | 同步返回、面板显示、向旧会话发完成消息，是三个独立步骤。后台完成事件**不会**自行替换旧的聊天消息；受信目标收到通知后可取结果。不能宣称用户客户端一定展示，更不能保证付费模型会自动推进下一步。 |

来源：[插件规范与官方 JSON Schema](https://antigravity.google/docs/build-plugins/)、[MCP 服务配置与后台工具](https://antigravity.google/docs/mcp/)、[MCP Apps 与各入口限制](https://antigravity.google/docs/mcp-apps/)、[Sidecar 与 agentapi](https://antigravity.google/docs/sidecars/)、[Hooks 的 Hook 输入/输出](https://antigravity.google/docs/hooks/)。

**证据分级：** 上表属于公开文档或固定版源码。模拟验证只证明本项目进程、协议和测试宿主中的观察结果；浏览器中的 MCP App 桥接模拟也不等于真实 Antigravity App。对 React/UI 卡片、真实通知或实际 GPU 的验收不凭推测打勾。公开 API 能请求某动作，不保证任意版本/权限/时刻都接受它。本文不把未文档化的唤醒 Hook、访问私有数据库、会话转储或内部进程注入列为降级方案。

### 当前实现（区别于上表的官方能力）

后台模式不是把终端定时器交给 Agent。普通工具先返回本地任务 ID，监控进程以 WS 驱动，视图以带修订号的有限等待更新。发送给已有会话时，本机操作人签发短期票据，宿主真实 PostToolUse 给出 conversationId，显式绑定后还要打开通知。启用新会话则另行授权项目。分发给聊天的是**仅能读取一个终态任务的短期回执**，不是能提交或取消任务的工作室键。完成消息先认领再发送；当发送处于不确定状态，宁可要求人工确认，也不自动再启动一次模型会话。Google 的逐工具后台选项、MCP Tasks、资源订阅是研究过的其他机制，本版不依赖它们才能用。

**模拟实验：** 在 Linux 直接启动两个发布版 MCP 子进程对接本地 HTTP/WS mock：工作中关闭原协调器，第二进程接管后顺利取到结果，重复使用同一幂等键只出现一次 `POST /prompt`；合法 8 MiB WAV 经真实 stdio 与本机协调器上传；只关闭宿主 stdin，也会正常退出并清理本机监听记录。独立回归见 `tests/scoped/review/process-boundaries.test.mjs`（见源码包）。这些是可复跑的工程证据，并**不能代替**真实用户会话、Win32、GPU 与视频编解码验收。

## 2. 包、MCP、Skills 与通知链路

- **打包方式。** 根目录 `plugin.json` 或 `.antigravity-plugin/plugin.json`（两者都有时优先后者）；组件仍放插件根目录，如 `mcp_config.json`、`skills/<name>/SKILL.md`、可选的 `hooks.json`。公开 [v1 manifest schema](https://antigravity.google/schemas/v1/plugin.json) 仅校验清单，不能替代 `agy plugin validate <解包目录> --strict`，也不能检验工具的业务逻辑。官方 [CLI](https://antigravity.google/docs/cli/plugins/) 支持安装本地插件**目录**；ZIP 是交付载体，不等于 Marketplace 已发布。
- **MCP 服务。** 插件使用标准 stdio 工具。宿主对插件服务命名为 `<plugin-name>_<server-key>`，懒加载可使用宿主通用 `call_mcp_tool`；不要在代码中依赖预填的内部工具名。Google 文档说明专用变量 `${PLUGIN_ROOT}` / `${PLUGIN_DATA}`，并且只有 `command: "node"` 时 App 可回退到内置 Node。不能将这一项外推为所有 Sidecar/CLI 都内置相同版本的 Node。
- **协议版本要以协商为准。** [MCP 当前文档](https://modelcontextprotocol.io/specification/versioning) 已将 **2026-07-28** 标记为 current；[2026 Tasks](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks) 是需要双方协商的扩展。此前 [2025-11-25 Tasks](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks) 是实验性接口，不能将两代 wire API 混用。本项目锁定的 TypeScript SDK 1.32.2 实际导出最高版本 **2025-11-25**，与 Google 文档所述 `initialize`/stdio 流程匹配；不是宣称实现 2026 无状态发现协议。普通 job ID、`watch/wait`、Google 后台工具状态不叫 MCP Tasks。
- **本地处理不等于宿主推理也在本地。** 插件只访问回环 ComfyUI，不主动上传模型、工作流或媒体。若用户要求把图片作为 MCP 结果返回给 Agent 或明确点击「发送到当前对话」，内容会交给 Antigravity；是否由其模型服务在云端处理取决于用户所用宿主与账号设置。需要严格不出本机时，不要把媒体或私密工作流显式发给模型，改用本地资源视图。
- **进度与订阅。** [2025 进度规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/progress) 要求调用端提供 `_meta.progressToken`；服务端在该请求存续期间用对应 token 发送 `notifications/progress`。客户端可以不请求/不显示；不要在调用结束后把相同 token 当推送渠道。跨节点的采样进度会重新从 0 开始，协议单调进度与「本节点 x/y」应分开。可使用 [资源订阅](https://modelcontextprotocol.io/specification/2025-11-25/server/resources) 做面板提示，但须声明并协商 `resources/subscribe` 等能力；通知失落、视图关闭时不丢失任务的依据仍是已持久化的状态。视图内等待新状态不是模型定时查询，更不能把轮询 ComfyUI 包装成 WebSocket。
- **App 视图。** 单文件 HTML 资源 MIME 为 `text/html;profile=mcp-app`。标准关联是 `_meta.ui.resourceUri`；Google 入口是 `_meta["com.google.antigravity/ui"].entrypoints`。附了侧栏/全屏入口的那个工具不再内联渲染，同一视图最多四个并发工具调用。宿主限制：HTML 10 MiB，持久化工具结果 1 MiB，后台隐藏视图最多五帧且可被逐出，关闭时不保证发 teardown。大图/视频不应整块塞入对话轨迹；面板用单独加载和受控资源。CLI 可能忽略 `_meta.ui.visibility`：**只读/写入权限、媒体目录和删除确认必须由服务端校验**。见 [扩展 SDK](https://github.com/modelcontextprotocol/ext-apps) 与 [宿主边界](https://antigravity.google/docs/mcp-apps/#antigravity-host-limits-and-notes)。
- **Sidecar 与进程权限。** `sidecars/<名称>/sidecar.json` 声明命令/参数及 `restart_policy`，进程的工作目录就是该配置所在目录。启用操作属于用户，插件不修改全局配置强行打开。宿主给 Sidecar 提供 `agentapi`，记录运行数据；不能假定任意终端都能直接调用。只有可信的会话绑定才可以让 Sidecar 定向发消息。官方 PostToolUse 输入为 `toolCall.{id,name,args}`、`stepIdx`、`error` 与公共字段，**没有工具结果或返回的 jobId**。利用一次性票据与成功提交的绑定操作对应，比从聊天内容/全局日志猜 ID 更可靠。所有自动新对话默认关；送达失败/不明时避免擅自重发或重新生成。
- **按需 Skills。** [官方 Skills](https://antigravity.google/docs/skills/) 采用有 `name`、`description` 的 YAML frontmatter；先发现摘要，实际需要时再读正文／references。一份内置通用 Skill 与运行时工作流资料分层。用户导入的 SKILL.md 是本地资料，不等同于新增受信的宿主技能、工具授权或对不明节点的安装同意。

## 3. 源码对照：为什么没有直接移植 dsh-comfyui

阅读基线为 dsh-comfyui **0.5.5**，提交 [1e10d0e](https://github.com/fandc520/dsh-comfyui/tree/1e10d0e2596956e9dffd85ff7f344151e57c34e0)。下列结论来自实现而非 README。本项目参考设计，不打包该仓库。

| 主题 | dsh-comfyui 实际实现 | 本项目取舍 |
|---|---|---|
| 工具与生命周期 | [src/index.ts](https://github.com/fandc520/dsh-comfyui/blob/1e10d0e2596956e9dffd85ff7f344151e57c34e0/src/index.ts#L39)、[src/tools.ts](https://github.com/fandc520/dsh-comfyui/blob/1e10d0e2596956e9dffd85ff7f344151e57c34e0/src/tools.ts#L1203)：Cordis `apply` 注入宿主服务，最后把多组工具交给 `tools.register`。 | 注册普通 MCP 工具。不要复制 DSH 的服务注入、私有角色或客户端槽位。 |
| 异步作业与「唤醒」 | [startPromptJob](https://github.com/fandc520/dsh-comfyui/blob/1e10d0e2596956e9dffd85ff7f344151e57c34e0/src/tools.ts#L285) 调 DSH `jobs.start`、传任务所有者/会话、提交进度和完成结果。旧版 jobs 接口和具备 session 的接口不同；DSH job ID 与 Comfy prompt ID 不是同一物。 | 同样分插件 job / Comfy prompt；通知改用上面可验证的 Google 能力，不能复用 DSH completion 回调当作原会话复活。 |
| Comfy API 与实时信息 | [waitForCompletion](https://github.com/fandc520/dsh-comfyui/blob/1e10d0e2596956e9dffd85ff7f344151e57c34e0/src/comfyui.ts#L549) 实际轮查 history；[progress.ts](https://github.com/fandc520/dsh-comfyui/blob/1e10d0e2596956e9dffd85ff7f344151e57c34e0/src/progress.ts#L28) 另开 WS 跟踪 JSON 采样步数并断线重连，不处理完整执行生命周期或二进制预览。 | 让 WS 触发任务完成/错误/预览，HTTP 用于初始化、提交、取结果和失联核对。不能把 DSH 的进度显示误认为基于事件的终态推送。 |
| 工作流与参数 | [analyzeWorkflowParameters / applyWorkflowParameters](https://github.com/fandc520/dsh-comfyui/blob/1e10d0e2596956e9dffd85ff7f344151e57c34e0/src/params.ts#L334) 从图和 object_info 取可编辑的命名参数；[convertGraphToApi](https://github.com/fandc520/dsh-comfyui/blob/1e10d0e2596956e9dffd85ff7f344151e57c34e0/src/convert.ts#L275) 处理图、控件、连接与节点元数据。 | 参数覆盖不能破坏边或原始工作流。前端 widget/自定义节点格式不是稳定的通用 API；只有能证明正确的图才运行，其余保留原件，请用户导出 API JSON。 |
| 专属技能 | [src/skillpack.ts](https://github.com/fandc520/dsh-comfyui/blob/1e10d0e2596956e9dffd85ff7f344151e57c34e0/src/skillpack.ts#L45) 读取工作流自己的 SKILL.md 和辅助资料，限制路径、文件和体积。 | 保存工作流资料并按需查看，不把整套资料或所有节点灌进上下文。 |
| 队列、媒体与界面 | [queue.ts](https://github.com/fandc520/dsh-comfyui/blob/1e10d0e2596956e9dffd85ff7f344151e57c34e0/src/queue.ts#L77) 使用 history sweep 对 run 去重归档；[collectMedia](https://github.com/fandc520/dsh-comfyui/blob/1e10d0e2596956e9dffd85ff7f344151e57c34e0/src/comfyui.ts#L631) 归类 images/videos/gifs/audio；[客户端槽位](https://github.com/fandc520/dsh-comfyui/blob/1e10d0e2596956e9dffd85ff7f344151e57c34e0/src/client/index.ts#L35) 与 [服务端代理](https://github.com/fandc520/dsh-comfyui/blob/1e10d0e2596956e9dffd85ff7f344151e57c34e0/src/proxy.ts) 相配。 | 使用 MCP Apps，不注入 DSH DOM。不服从输入提供的任意本地路径/远程 URL；仅处理归属于本地任务的资源引用，区分视频容器与图片扩展名。 |

## 4. 为什么不直接依赖官方 comfy-mcp

核读 [Comfy-Org/comfy-mcp 0.11.0，42cf0d1](https://github.com/Comfy-Org/comfy-mcp/tree/42cf0d1ccec128c9c4c2056b8efa0317d30dc73e)。它已实现不少可靠的功能：[run_workflow](https://github.com/Comfy-Org/comfy-mcp/blob/42cf0d1ccec128c9c4c2056b8efa0317d30dc73e/src/comfy_mcp/server.py#L4362) 支持 wait/提交、[job](https://github.com/Comfy-Org/comfy-mcp/blob/42cf0d1ccec128c9c4c2056b8efa0317d30dc73e/src/comfy_mcp/server.py#L7223) 提供 status/watch/wait，另有 [fetch_outputs / preview_media](https://github.com/Comfy-Org/comfy-mcp/blob/42cf0d1ccec128c9c4c2056b8efa0317d30dc73e/src/comfy_mcp/server.py#L7831) 和 [MCP App 媒体视图](https://github.com/Comfy-Org/comfy-mcp/blob/42cf0d1ccec128c9c4c2056b8efa0317d30dc73e/src/comfy_mcp/output_viewer.py)。在只需要通过标准工具运行工作流时，现成项目是可选方案。

但其执行路径依赖 Python + comfy-cli；其 docstring 特别指出，comfy-cli 1.15.0 的 run stream 并不产生逐采样步事件，不能孤立地调用 run 并假定它提供本需求的进度。项目还支持本任务不需要的远端/合作方节点、账号和可能产生费用的调用。本版本要保持 Windows 原安装不动、使用同一 WS 捕获生成全生命周期、保持本地项目/会话隔离，并直接接 Google Sidecar。因此仅参考公开行为，不安装 comfy-cli、不以它作运行时依赖、不复制其实现。它的 [许可声明](https://github.com/Comfy-Org/comfy-mcp/blob/42cf0d1ccec128c9c4c2056b8efa0317d30dc73e/pyproject.toml) 为 **AGPL-3.0-or-later OR LicenseRef-Comfy-Commercial**，不能混称为 MIT。

## 5. ComfyUI Desktop 与 WebSocket 核查

对照 [ComfyUI 服务端 40a0d32](https://github.com/Comfy-Org/ComfyUI/tree/40a0d32dbfa7ff33b681854dd58e11591a93f401)；旧版、不同节点和 Desktop 构建不一定发出所有事件。用户给的 8188 合理，但 [Comfy-Org/desktop 固定版默认配置](https://github.com/Comfy-Org/desktop/blob/e2d964b7456cea8423c7b9d3371c612313c06baa/src/constants.ts#L159) 是 **8000**。应先试手工设定，然后只试少量约定的回环端口，用真实 `/system_stats` 结构认出服务；高位动态端口可从 Desktop 的本地服务地址复制到设置中。不要扫描局域网，也不要重装或改动 GPU/Python 环境。见 [Desktop 官方本地与云端区别](https://docs.comfy.org/installation/desktop/windows)。

| 阶段 | 协议证据与行为 | 踩坑与处理 |
|---|---|---|
| 建立连接 | [server.py /ws](https://github.com/Comfy-Org/ComfyUI/blob/40a0d32dbfa7ff33b681854dd58e11591a93f401/server.py#L338) 使用查询键 `clientId`；[POST /prompt](https://github.com/Comfy-Org/ComfyUI/blob/40a0d32dbfa7ff33b681854dd58e11591a93f401/server.py#L1167) JSON 中则是 `client_id`，返回 `prompt_id`、`node_errors` 等。 | 先订阅再提交。相同 clientId 的新 socket 会替换旧 socket，重连时有的 executing 只给 node、不附 prompt_id；不能靠「当前正在看哪个项目」硬配。 |
| 队列、节点、采样 | [execution.py](https://github.com/Comfy-Org/ComfyUI/blob/40a0d32dbfa7ff33b681854dd58e11591a93f401/execution.py#L771)：`execution_start`、`execution_cached`、`executing`、`executed`、`execution_success`、`execution_error`、`execution_interrupted`；[main.py](https://github.com/Comfy-Org/ComfyUI/blob/40a0d32dbfa7ff33b681854dd58e11591a93f401/main.py#L501) 发送带 `prompt_id,node,value,max` 的 progress。 | 全局 status 只能更新连接/队列压力，不能确定某个任务位置。cached 表示部分节点跳过，executed 是节点输出，不是整张图完成。x/y 表示**当前节点或阶段**；多采样器、分支、缓存、视频帧都不能按一个分母估算总百分比。 |
| 预览 | [protocol.py](https://github.com/Comfy-Org/ComfyUI/blob/40a0d32dbfa7ff33b681854dd58e11591a93f401/protocol.py)、[发送格式](https://github.com/Comfy-Org/ComfyUI/blob/40a0d32dbfa7ff33b681854dd58e11591a93f401/server.py#L1421)、[元数据协商](https://github.com/Comfy-Org/ComfyUI/blob/40a0d32dbfa7ff33b681854dd58e11591a93f401/comfy_execution/progress.py#L204)：网络字节序；类型 1 为事件号 + 图片编码号（1 JPEG、2 PNG）+ 图；类型 4 为事件号 + UTF-8 JSON 长度 + JSON 元数据（含 prompt_id、node_id 等）+ 图。 | 首个客户端文本消息可宣告 `feature_flags` / `supports_preview_metadata`。类型 1 没有 prompt_id，不能在多个候选任务间盲发；无可证明的绑定就丢弃。类型 2 是内部未编码路径，不当作网络 JPEG；未知帧安全忽略。没预览的工作流仍可正常完成。 |
| 结束、失联和取消 | `GET /history/{prompt_id}` 拿输出引用，再由 `/view` 按 filename/subfolder/type 取媒体；`/queue` 可核对未完成任务。[官方队列/中断处理](https://github.com/Comfy-Org/ComfyUI/blob/40a0d32dbfa7ff33b681854dd58e11591a93f401/server.py#L1251) 支持按 ID 删除排队项；本次源码也支持按 prompt_id 中断运行项。 | 终态事件与可读 history 不是原子操作，需要有限重试。失联后按 ID 查证，不把“不在队列”武断当成功或取消。旧版若只支持全局中断，不应影响别人任务；HTTP 200 也不是已取消的证据。提交响应丢失应保留不确定状态，**不要自动重投**。 |
| 模型与工作流安全 | [模型/节点接口](https://github.com/Comfy-Org/ComfyUI/blob/40a0d32dbfa7ff33b681854dd58e11591a93f401/server.py#L418) 用于读本机现有能力；ComfyUI 的 API 工作流本质上会运行已安装节点。 | 回环地址限制插件自身访问范围，没有能力沙箱化用户已安装的第三方节点。未知、可联网/计费的节点属于不同的信任边界；只运行用户确认可信的本地工作流，不下载缺失模型/自定义节点，不把用户媒体传第三方。 |

## 6. 给复验人员的判断标准

1. **协议可复验：** 串起真实发布入口（非仅 mock 函数），让 mock ComfyUI 通过 HTTP 与 WS 发出上述事件。验证断线、串单、重复终态、提交响应丢失和二进制归属。计时从服务发送到本地接收/界面，不含 GPU 推理；不拿 mock 耗时冒充 Windows 实测。
2. **宿主须单验：** 官方校验、MCP handshake、MCP Apps 桥接交互、Windows 真机 UI 与本地 GPU 出图是不同的验收项。先开本地实际工作流，在不中断工作流的情况下观察持续进度；再测试断线与重启。不把「每隔一段时间查一次」当作实时通过。
3. **唤醒须有闭环：** 经用户开关+明确会话绑定后，检查通知准确到原线程，另一项目收不到，多次终态或重启只触发允许的次数。记录后台发送意图、宿主是否接收、原会话是否产生后续模型 turn，并单验取结果。不能仅用桌面通知、fake agentapi 或进程退出码证明完整闭环。
4. **升级时重查：** 重新读 Google 文档与 schema，对照实际 `agy --version`；核对锁定 SDK 和实际协议版本；用已安装 Desktop 的 `/system_stats` 与固定 Comfy 版本的线协议比较。引用快照：[上游与许可](../../THIRD_PARTY_NOTICES.md)。本项目不是 Google、Comfy Org 或 DeepSeek 官方发布。

## 0.1.1 复审的范围

本轮不把新 UI 或修复宣称为新的宿主 API。使用同一官方 CLI、固定上游资料和 0.1.0 实际交付包，对照 Windows 路径分隔符、当前 ComfyUI 节点/动态下拉 schema、局部工作室授权及宿主生命周期。0.1.1 的对照用例与是否实测见 [测试报告](../../TEST_REPORT.md)，真实 Windows/Antigravity App/模型 turn 仍独立待验。
