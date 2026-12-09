# agy-comfyui 操作规则

1. **禁止使用终端脚本轮询 ComfyUI**：不要通过 `curl`、`Invoke-RestMethod`、`sleep` 或 90 秒循环命令检查 ComfyUI 队列/历史状态。始终使用 `comfyui_run_workflow` 与 `comfyui_wait_job`（由持久 WebSocket 与后台任务驱动）。
2. **优先使用已验证工作流**：生成或编辑媒体前，先调用 `comfyui_list_workflows` / `comfyui_get_workflow` 检查已有工作流，仅覆盖必要参数（`positive_prompt`、`seed: -1`、`steps`、`width`、`height`、Load Area `image_1` 等）。
3. **根据耗时选择执行模式**：快速文生图使用 `mode: "sync"`；视频生成（Wan/Hunyuan）、大图放大或批量生图使用 `mode: "async"` 随后调用 `comfyui_wait_job` 挂起等待完成事件。
4. **严格遵守本地安全边界**：不要修改用户本机 ComfyUI 安装环境、PyTorch/CUDA 或 Python 依赖；不要擅自下载大型模型；不要覆盖或静默删除现有工作流与生成资产。
