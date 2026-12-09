# 可导入的 API 工作流

- **01-local-smoke.api.json**：仅用内置 EmptyImage → SaveImage 保存 128 × 96 色卡，不需模型，适合验证连通性、成品读取与项目隔离。没有采样器，因此不会产生“第几步/共几步”；不把成功生成色卡当作 GPU 生成测试。
- **02-local-checkpoint.api.json**：普通单 checkpoint、配套 CLIP/VAE 的本地文生图示例。导入后，从本机模型列表选择兼容的 checkpoint，给 `1.ckpt_name` 设置实际的相对名称；占位名不存在时验证应拒绝。此单模型结构不适用于需要独立 VAE、文本编码器的所有 FLUX、Wan 或专用流水线。显存不足先降低尺寸/批量。
- **03-local-variation.api.json**：已有本地图片的轻度变体。除 checkpoint 外，还需上传或选择本机 ComfyUI input 目录中的图片，并覆盖 `8.image`。保持图像使用权，不把源文件上传到第三方。
- **04-local-video-check.api.json**：不需要模型。生成六帧测试色卡，以 VP9 保存一秒 WebM，供检查视频资产能否播放；不是 Wan 扩散生成。需要本机已提供 SaveWEBM（上游标为实验性）及编码器，不自动补装。
- **05-local-audio-check.api.json**：不需要模型。生成一秒单声道静音 FLAC，用于检查音频资产、时长和播放控件；不是语音合成。需要本机提供 EmptyAudio 和 SaveAudioAdvanced。

面板导入时给工作流起名并可选分类/标签；同名再导入会产生新的工作流 ID，不会覆盖旧图。复用工作流时仅提交想改的参数，如 `{"2.text":"淡蓝色磨砂杯，浅灰背景","5.seed":71,"5.steps":18}`。工作流目录的参考文档按需读取，不作为额外的可执行脚本。
