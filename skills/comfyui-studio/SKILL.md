---
name: comfyui-studio
description: 使用 agy-comfyui 插件操作本地 Windows ComfyUI Desktop 生成图片、视频与音频。涉及同步与管理工作流、控制显存与队列、覆盖参数与多图批量生成、异步后台等待 WebSocket 完成事件、加载媒体与排查错误时激活此技能。
---

## 在同一工作台使用和恢复任务

原生生成优先使用稳定的 `idempotencyKey`；等候一次即可。提交答复不明用 `comfyui_find_submission`，不要重跑。旧交付包的用户在设置中关联自己的旧键后，用同一套 `comfyui_list_workflows`、`comfyui_run_workflow`、`comfyui_wait_job` 操作原 ID。无需另建工作室或复制图。单个完成回执用 `comfyui_read_completion`，不分享旧工作室键。安全说明和排查按需读取。



如果 `find_submission` 返回多个来源候选，或工作流列表为相同原始 ID 给出带 `native:` / `legacy:` 的完整 ID，先确定要操作哪一项；不要猜。重试也属于一次新的用户意图，应使用稳定的 `idempotencyKey`。选中资产时只操作具体 jobId 和 outputId。配置通知不影响先前未授权或已撤销的作业。

# ComfyUI Studio 使用技能包

本技能指导 Agent 高效、安全地协同 `agy-comfyui` 插件完成本地 AI 媒体生成，消除传统 HTTP 90 秒轮询延迟。

## 标准工作流（按需加载）

1. **检查连接、硬件状态与本地资源**
   - 首次调用时运行 `comfyui_connect`（自动识别 Windows `%APPDATA%\Comfy Desktop\port-locks` 动态端口或 `8188`）并启动持久 WebSocket 监听。
   - 若显存紧张、队列阻塞或需从 ComfyUI Desktop 一键拉取已有工作流，直接调用 `comfyui_control`（支持 `free_vram` / `unload_models` / `clear_pending_queue` / `interrupt_current` / `reconnect_ws` / `sync_userdata_workflows`）。
   - 按需使用 `comfyui_list_models(type, search)` 与 `comfyui_list_nodes(search)` 定向查询模型或节点，不要一次性把全部 `/object_info` 塞入上下文。

2. **选择、导入与验证工作流**
   - 先调用 `comfyui_list_workflows` 查找已注册工作流；若尚无记录，可调用 `comfyui_control({ action: "sync_userdata_workflows" })` 同步 ComfyUI Desktop 工作流，或用 `comfyui_import_workflow` 导入本地 `.json` / ComfyUI `userdata` 文件。
   - 选定工作流后，调用 `comfyui_get_workflow` 查看自动提取的参数 Key（`positive_prompt`、`negative_prompt`、`seed`、`steps`、`width`、`height`）及 Load Area 媒体槽位（`image_1`、`video_1`、`audio_1`）。
   - 读取专属技能经验请调用 `comfyui_workflow_skill(action="read", workflowId=...)`；验证节点和模型兼容性请调用 `comfyui_validate_workflow`。

3. **选择运行模式（同步 vs 异步 vs 批量）**
   - **快速单张图片**：调用 `comfyui_run_workflow({ workflowId, params, mode: "sync" })`。WebSocket 在完成瞬间即时返回输出路径与预览图。
   - **批量多图变体**：传 `batchCount: 2..8`，自动为每张分配安全随机种子并排入 ComfyUI 队列。
   - **耗时任务（Wan/Hunyuan 视频、高分辨率精绘）**：
     1. 调用 `comfyui_run_workflow({ workflowId, params, mode: "async" })`，立即获得 `jobId`。
     2. 接着调用 `comfyui_wait_job({ jobId })` —— 该工具配置了 `background: "always"`，Antigravity 会将其转为后台任务托管；根据宿主配置后台等待；工具完成时返回结果，不用模型轮询。宿主是否恢复对话要以实际客户端为准。
   - 引导用户点击 Antigravity 左侧栏 **Plugins > ComfyUI Studio**（或调用 `comfyui_open_panel()`）即可随时打开全屏/侧边栏实时面板。

4. **输入媒体上传与结果排查**
   - 直接在 `comfyui_run_workflow` 的 `loadArea` 传入受信任路径，或先调用 `comfyui_upload_media`。
   - 完成后调用 `comfyui_get_outputs(jobId)` 展示结果并说明工作流、耗时与参数。
   - 遇到参数选型、缺失节点/模型、显存不足等问题，请参阅：
     - [工作流选型与参数规范](references/workflow-patterns.md)
     - [常见错误排查手册](references/error-troubleshooting.md)

## 任务控制

- 用户已通过 HTTP 提交时，使用可信的 `prompt_id` 和 `comfyui_attach_job`，然后复用 Studio 任务 ID。取消外部任务须明确确认原设备与目标 ID。
- 大 Seed 用十进制字符串传递。有多个输出时，先查询 `includeOutputNodes:true`，再选择 `outputNodes`。
- 可暂停批次使用 `managedBatch:true` 和稳定的 `idempotencyKey`。暂停、继续或重跑明确失败项使用 `comfyui_batch_control`。保留正在核对的任务 ID。
