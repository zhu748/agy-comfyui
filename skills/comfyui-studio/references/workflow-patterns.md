# 工作流选型与参数覆写规范

## 1. 优先复用已有工作流

- **不要每次手写庞大的 API JSON**：若用户已有 `.json` 工作流（UI 导出格式或 API 格式），引导导入或在工作流管理中复用。
- `agy-comfyui` 会自动处理：
  - UI 工作流中 `Reroute`、`PrimitiveNode`、`SetNode/GetNode`、Bypass 节点穿透还原为真实执行连线。
  - ComfyUI V3 `DynamicCombo` 嵌套对象展平。
  - 按连接链路区分 `positive_prompt` 与 `negative_prompt`（而不是猜测节点顺序）。
  - 为 `LoadImage` / `VHS_LoadVideo` / `LoadAudio` 自动分配 `image_1` / `video_1` / `audio_1` Load Area 槽位。

## 2. 常用参数覆写规则

- **Seed 随机化**：传 `"seed": -1` 让插件在设备声明的有效范围内选值，可能为零；独立提交不保证永不重复。要复现某次结果，请用已记录的确切 Seed，超过 JavaScript 安全整数范围时传十进制字符串。
- **整数对齐**：`width`、`height`、`steps`、`batch_size` 等整数字段会自动四舍五入；建议使用 8 或 16 的倍数分辨率。
- **精准节点路径**：若工作流存在多个同类型采样器，可用 `"<nodeId>.<inputName>"`（例如 `"12.steps": 24`）精确覆写，不影响其它节点。

## 3. 常见模型家族提示

- **FLUX / SD3.5**：通常使用 `EmptySD3LatentImage`、`UNETLoader`/`DualCLIPLoader`，CFG 一般较低（`1.0` ~ `3.5`）或依赖 `FluxGuidance`。
- **SDXL / Illustrious**：常用分辨率 `1024x1024`、`896x1152`、`1216x832`，建议步数 `20~35`，CFG `5~8`。
- **Wan / HunyuanVideo**：计算时间较长（数十秒到数分钟），**务必使用 `mode: "async"` + `comfyui_wait_job`**，避免同步超时。
