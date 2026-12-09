# 常见错误排查手册

## 1. 连接不到 Windows ComfyUI Desktop

- **现象**：`comfyui_connect` 报错 `ECONNREFUSED`。
- **排查**：
  1. 确认 Windows ComfyUI Desktop 已启动并完成模型服务初始化。
  2. 插件会优先读取 `%APPDATA%\Comfy Desktop\port-locks\port-*.json` 中的动态端口（例如 8000 或 8188）。
  3. 若 ComfyUI 绑定在自定义本机端口，在设置中修改或显式调用 `comfyui_connect({ url: "http://127.0.0.1:<端口>" })`。
  4. 出于安全隔离，插件默认拒绝连接非 `127.0.0.1/localhost` 地址。

## 2. 缺失节点或缺失模型

- 调用 `comfyui_validate_workflow` 查看 `missingNodes` 和 `missingModels`。
- 对原生工作流显式开启 `includeNodeCandidates:true`，可以从操作者预先放置的本机 Manager 快照寻找候选。说明哪些是设备确实缺少的**类名**，哪些只是本地快照中的**候选包**，哪些仍然未知。不能从没命中推断未安装、禁用或加载失败。不要把候选当作可执行证明，也不要自行安装、下载、重启、授权或修改用户 Python/CUDA 环境。

## 3. 显存不足 (CUDA Out of Memory)

- 在 ComfyUI Studio 面板点击 **释放显存 (Free VRAM)**，或适当降低 `width`/`height`、`batch_size` 或视频帧数 `length`。

## 4. 进度百分比不固定 / 显示“正在执行 XXX”

- 若当前执行的是模型加载、CLIP 编码或 VAE 解码节点，ComfyUI 本身不会广播逐 step 百分比。插件**不会伪造整体进度百分比**，而是如实展示当前节点名称（或在采样阶段展示精确的 `18/28 Steps (64%)`）。

## 5. 任务取消注意事项

- 使用 `comfyui_cancel_job` 撤销指定任务；运行中的任务只走设备提供的逐项取消接口。设备不支持时应拒绝，不能改用全局 `/interrupt`。若设备确认或回读不明确，读原任务的状态与历史，不再次发送取消，也不要报告已成功。
