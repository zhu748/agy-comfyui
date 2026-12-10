# 一套 Studio、工具和已有数据（0.0.1）

插件和 MCP 服务仍叫 `agy-comfyui / comfyui`。日常操作只使用 GitHub 项目原有的 **ComfyUI Studio**：全屏和侧栏打开同一个面板，对话任务卡是同一任务的简版视图。没有另一个工作室、平行的工具目录，也不需要复制工作流。

**新任务**：连接本机（`comfyui_connect`），选择已保存的 `workflowId`，用 `comfyui_run_workflow` 提交。给一次生成意图分配一个 `idempotencyKey`；重复同一键、同一有效载荷只找到现有任务，不另发生成。键已预留但提交情况不明确时也是如此。答复丢失用 `comfyui_find_submission({idempotencyKey})`；拿到任务 ID 后用单次 `comfyui_wait_job` 或在面板中看 WebSocket 事件，不要循环运行终端命令。不需要先建工作室或向每个工具传密钥。

**以前独立交付的 0.1.0 / 0.1.1 数据**：在 Studio 设置里输入你已经拥有的旧工作区密钥，再确认恢复；程序接口是 `comfyui_restore_legacy({sessionKey,confirm:true})`。只打开这一个已授权的旧存储，不查找别人的密钥。旧工作流、任务和资产在同一列表里出现，保留原 ID；直接选中即可验证、运行、等待或查看媒体，没有导入/复制步骤。原目录、不可变工作流包、私有节点及通知许可仍受原有规则保护。解除关联只移除当前上下文的可见性，不会删档。关联不永久存储，重启或换到另一非绑定视图后需要重新提供该旧键。不要公开旧密钥，也不要把通知回执当成工作区密钥。

**授权和统计范围**：新的原生任务按受信宿主会话或当前客户端拥有的本地上下文记录；未提供宿主身份的独立 stdio 客户端不会继承别的客户端任务。GitHub 版旧资料按原共享设备记录保留；恢复的独立版本资料只对显式授权上下文可见。全局 GPU 忙和排队数量不表示你拥有其他客户端的任务。操作系统管理员或直接访问 ComfyUI API 的用户不属于插件能隔离的边界。设备全局清队列或中断操作会影响同一设备上的其他客户端，两者均要求用户明确确认。只取消单项任务用原 `jobId` 的取消操作。

**结果和诊断**：`comfyui_get_job`、`comfyui_list_jobs`、`comfyui_get_outputs`、`comfyui_get_preview`、`comfyui_get_media`、`comfyui_create_receipt` 和 `comfyui_read_completion` 对当前可访问记录提供按任务查询、有限分片和只读交接。预览的后续分片带第一片获得的 `frameId`。原生 `unresolved` 表示已见结束信号但原实例历史尚未证实终态，并不等于成功、失败或取消：保留原 ID，用 `comfyui_get_job({jobId,reconcile:true})` 定向核对；不触发完成通知，也不自动重跑。

**查旧档时区分来源**：已关联的旧工作流可以用 `comfyui_get_workflow({workflowId,includeTopology:true})` 分页读已存拓扑，但不能据此证明设备当前装有这些节点。需要旧任务的帧时另用 `comfyui_get_preview`；`get_job({reconcile:true})` 是原生任务的定向设备核对，不是旧工作区的能力。已完成的旧任务显式调用 `get_outputs` 时，只有核对到同一任务的设备历史才补入文字；之后用 `get_job.textView` 从本机分片读取。媒体清单的每项可直接用其 `jobId` 和 `outputId` 读取，无需按文件名猜测。

普通 MCP 客户端用 `tools/list` 读取当前工具的唯一规范；原 GitHub 工具名和必填字段保持，新增功能就地补充。兼容层只为以前直接编写的程序接受原有已授权调用，没有第二个可发现的开启工作室工具。只加载 `ui://agy-comfyui/studio.html` 和 `ui://agy-comfyui/inline-card.html` 两个资源；不支持交互组件的客户端仍可调用工具。宿主会话绑定的正式 Hook 工具名为 `mcp_agy-comfyui_comfyui_comfyui_bind_chat`。默认不启动额外 AI 对话。

验证：`tests/integration-mcp-bridge.test.mjs` 通过发布配置的真实 SDK stdio 入口验证一个工具列表、两个资源、无重复 UI/名称、原始必填参数、原 ID 直接恢复、两类任务同列表、同一键不重复提交、解除关联和跨客户端不可见。服务端采用本地 HTTP + WebSocket ComfyUI Mock，不代表生产 Windows GPU 或真实宿主聊天实测。

极少数情况下，GitHub 的标题 slug 与另一份旧库的 UUID 碰巧相同：使用列表返回的完整 `native:wf_…` 或 `legacy:wf_…`。两条记录都可直接运行；不带来源的歧义 ID 明确拒绝。常规 ID 和磁盘数据不改名。
