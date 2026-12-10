# ComfyUI Studio 操作规则

1. 用现有工作台查找原图。将实际参数、媒体槽位、输出分支和调度选项传给 `comfyui_validate_workflow({includePlan:true})`。原生实时校验通过后，运行时复用同一设置，将计划的 `planRevision`、`comfyUrl` 和已保存模板的 `workflowUpdatedAt` 分别传为 `expectedPlanRevision`、`expectedComfyUrl` 和 `expectedWorkflowUpdatedAt`。计划变化后重新查验，已有预留或回执时先找原键。
2. 使用 `comfyui_run_workflow` 和一次 `comfyui_wait_job`，不写终端循环轮询。稳定提交键可找回原任务，不确定是否提交时不要重发。只有明确终态才报告成功。
3. 只在用户明确需要恢复旧 0.1.x 数据时关联本人已有的键；不要在共享聊天输出该键、扫描他人的工作区，或将其他用户的任务、授权或资产拿来使用。
4. 工具确认设备操作时传入刚核对的 `expectedComfyUrl`。停止一个作业使用其 `jobId`；全局队列操作会影响其他 ComfyUI 客户端。不得擅改本地 CUDA/PyTorch/模型环境或启动额外对话。
