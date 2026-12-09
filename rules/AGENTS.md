# ComfyUI Studio 操作规则

1. 用现有工作台的 `comfyui_list_workflows`、`comfyui_get_workflow` 和 `comfyui_validate_workflow` 查找、核验原图，按必要参数覆盖；不要让使用者换工作台或来回复制。
2. 使用 `comfyui_run_workflow` 和一次 `comfyui_wait_job`，不写终端循环轮询。稳定提交键可找回原任务，不确定是否提交时不要重发。只有明确终态才报告成功。
3. 只在用户明确需要恢复旧 0.1.x 数据时关联本人已有的键；不要在共享聊天输出该键、扫描他人的工作区，或将其他用户的任务、授权或资产拿来使用。
4. 批量和设备全局操作应明确作用范围；清队列/中断当前影响整个 ComfyUI，不等于当前任务的定向取消。不得擅改本地 CUDA/PyTorch/模型环境或启动额外对话。
