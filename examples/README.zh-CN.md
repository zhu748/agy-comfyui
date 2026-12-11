# 可导入的 API 工作流

- **01-local-smoke.api.json**：仅用内置 EmptyImage → SaveImage 保存 128 × 96 色卡，不需模型，适合验证连通性、成品读取与项目隔离。没有采样器，因此不会产生“第几步/共几步”；不把成功生成色卡当作 GPU 生成测试。
- **02-local-checkpoint.api.json**：普通单 checkpoint、配套 CLIP/VAE 的本地文生图示例。导入后，从本机模型列表选择兼容的 checkpoint，给 `1.ckpt_name` 设置实际的相对名称；占位名不存在时验证应拒绝。此单模型结构不适用于需要独立 VAE、文本编码器的所有 FLUX、Wan 或专用流水线。显存不足先降低尺寸/批量。
- **03-local-variation.api.json**：已有本地图片的轻度变体。除 checkpoint 外，还需上传或选择本机 ComfyUI input 目录中的图片，并覆盖 `8.image`。保持图像使用权，不把源文件上传到第三方。
- **04-local-video-check.api.json**：不需要模型。生成六帧测试色卡，以 VP9 保存一秒 WebM，供检查视频资产能否播放；不是 Wan 扩散生成。需要本机已提供 SaveWEBM（上游标为实验性）及编码器，不自动补装。
- **05-local-audio-check.api.json**：不需要模型。生成一秒单声道静音 FLAC，用于检查音频资产、时长和播放控件；不是语音合成。需要本机提供 EmptyAudio 和 SaveAudioAdvanced。
- **06-local-region-repair.api.json**：可先放大全图，再用内置节点对手选区域进行 768×768 图生图，最后用随包的 `06-region-mask.png` 羽化贴回。这套图需要兼容的单 checkpoint、CLIP 和 VAE。

### 局部修补

可导入模板，也可直接传 `workflowJson`。源图和遮罩可先放进 ComfyUI 的 `input` 目录，再用文件名填媒体槽位。使用 `loadArea` 传绝对路径时，文件需要位于已授权的目录，例如插件的 `outputs/<jobId>/`。同一组 `params` 和 `loadArea` 用于校验和提交。

| 参数 | 示例 |
| --- | --- |
| `loadArea` | `{"1.image":"source.png","11.image":"06-region-mask.png"}` |
| `4.ckpt_name` | 本机实际 checkpoint 文件名 |
| `14.scale_by` | 全图缩放倍数，默认 1。例如传 2 时，下面的位置与尺寸以放大后的图为准 |
| `2.x`、`2.y` | 缩放后的图上的像素坐标，框左上角 |
| `12.x`、`12.y` | 与 `2.x`、`2.y` 相同 |
| `2.width`、`2.height` | 裁切框尺寸，默认 384×384，框应完整落在缩放后的图内 |
| `10.width`、`10.height` | 与 `2.width`、`2.height` 相同。默认放大到 768×768 修补，合成前缩回框尺寸 |
| `5.text`、`6.text`、`8.denoise` | 局部目标、负向词和重绘强度 |
| `13.filename_prefix` | 例如 `project/final/repair`，相对于 ComfyUI 输出目录 |

遮罩使用与裁切框同宽高的 PNG，默认 384×384。先把全图遮罩按相同的 `x`、`y` 和宽高裁下来。示例的 `LoadImageMask` 读取红色通道，白色采用修补结果，黑色保留原图，灰色混合。请把遮罩画进 RGB 像素，只有 Alpha 有内容的黑底图片在此模板中会得到全黑遮罩。

点号键可直接用在 `params` 中，如 `{"2.x":64,"2.y":96,"12.x":64,"12.y":96}`。键名本身不含引号。先用 `comfyui_validate_workflow({includePlan:true})` 核对实际节点、模型和两个媒体槽位，再持计划凭证提交。

面板导入时给工作流起名并可选分类/标签；同名再导入会产生新的工作流 ID，不会覆盖旧图。复用工作流时仅提交想改的参数，如 `{"2.text":"淡蓝色磨砂杯，浅灰背景","5.seed":71,"5.steps":18}`。工作流目录的参考文档按需读取，不作为额外的可执行脚本。
