---
name: comfyui-studio
description: 使用 agy-comfyui 插件操作本地 Windows ComfyUI Desktop 生成图片、视频与音频。涉及选择本地工作流与模型、覆盖参数、异步后台等待 WebSocket 完成事件、加载媒体与排查错误时激活此技能。
---

# ComfyUI Studio 使用技能包

本技能指导 Agent 高效、安全地协同 `agy-comfyui` 插件完成本地 AI 媒体生成，消除传统 HTTP 90 秒轮询延迟。

## 标准工作流（按需加载）

1. **检查连接与本地资源**
   - 首次调用时运行 `comfyui_connect`（自动识别 Windows `%APPDATA%\Comfy Desktop\port-locks` 端口或 `8188`）并启动持久 WebSocket 监听。
   - 按需使用 `comfyui_list_models(type, search)` 与 `comfyui_list_nodes(search)` 定向查询模型或节点，不要一次性把全部 `/object_info` 塞入上下文。

2. **选择工作流与专属 Skill**
   - 先调用 `comfyui_list_workflows` 查找已注册的工作流。
   - 选定工作流后，调用 `comfyui_get_workflow` 查看自动提取的参数 Key（例如 `positive_prompt`、`negative_prompt`、`seed`、`steps`、`width`、`height`）以及 Load Area 媒体槽位（例如 `image_1`、`video_1`、`audio_1`）。
   - 如果该工作流包含专属技能说明，调用 `comfyui_workflow_skill(action="read", workflowId=...)` 读取参数经验，无需猜测节点编号。
   - 如需验证本地兼容性（检测缺失自定义节点或模型），先运行 `comfyui_validate_workflow`。

3. **选择运行模式（同步 vs 异步）**
   - **快速图片生成**：调用 `comfyui_run_workflow({ workflowId, params, mode: "sync" })`。WebSocket 会在生成完成瞬间立即返回输出路径和内联预览图，期间实时触发 MCP 进度通知与内联进度卡片。
   - **耗时任务（Wan/Hunyuan 视频、高分辨率精绘、多图批次）**：
     1. 调用 `comfyui_run_workflow({ workflowId, params, mode: "async" })`，立即获得 `jobId`（无需占用对话等待）。
     2. 接着调用 `comfyui_wait_job({ jobId })` —— 该工具在 `mcp_config.json` 中配置了 `background: "always"`，Antigravity 会将其转为后台任务托管；后台持久 WebSocket 监听到 `execution_success` 后会自动唤醒当前对话并返回全部生成结果，零轮询、零多余 Token 消耗。
   - 如用户想直观查看队列进度、调节参数或浏览历史生成，调用 `comfyui_open_panel()` 打开 **ComfyUI Studio** 侧边栏/全屏界面。

4. **输入媒体上传（图生图 / 视频生成）**
   - 直接在 `comfyui_run_workflow` 的 `loadArea` 中传入工作区或受信任目录内的本地路径（例如 `{ image_1: "D:/inputs/product.png" }`），或先通过 `comfyui_upload_media` 上传。插件默认不覆盖同名文件。

5. **展示生成结果与异常排查**
   - 完成后调用 `comfyui_get_outputs(jobId)` 或直接引用返回中的 `localPath` 展示预览图，并附带所用工作流名称、耗时、主要参数与模型摘要。
   - 遇到缺失节点、缺失模型、显存不足（OOM）或端口未连接时，请参阅：
     - [工作流选型与参数规范](references/workflow-patterns.md)
     - [常见错误排查手册](references/error-troubleshooting.md)
