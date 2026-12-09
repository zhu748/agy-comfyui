# 变更记录

## 0.0.1（正式版）

- 纳入两轮全项目审查修复，覆盖工作流转换、MCP、任务恢复、流式媒体归档、Studio、安装与更新。详见 [审查报告](docs/AUDIT.md)。
- 从 `0.0.1` 开始正式版编号；旧 `0.2.x` 测试构建不会被内置更新器自动降级。请依照 [安装与迁移说明](README.md#windows-安装不改-comfyui) 操作。

## 0.2.3-beta.1（测试版）

- 标记为 `0.2.3-beta.1` 测试版本（顶栏与设置页显示 `测试版` 标识，SemVer 预发布版本号兼容校验与受管安装器）。
- 新增 **GitHub `main` 分支检测与一键更新**能力：
  - 新增 MCP 工具 `comfyui_check_update` 与 `comfyui_update_plugin`（需 `confirm: true`），支持在 Antigravity 对话或本地 CLI（`node dist/scoped/configure.mjs --check-update` / `--update`）检测与执行更新。
  - 在 Studio 面板「设置 → 版本与更新 (main 分支)」提供检测更新、最新提交摘要/版本号对比与两步确认更新流程。
  - 兼容 Git 克隆（`--ff-only` 拉取 `origin/main`）、独立压缩包/文件夹（基于内置 `fflate` 拉取校验 `main.zip` 并更新产物）及 `agy` 受管安装目录（预先验证后再升级，或生成校验暂存包与升级指令）。
- 全面重设 Studio 面板与对话内联任务卡 UI（亮/暗双主题快速切换、分组工具栏、分段批次进度条、非对称主从工作流双列参数网格、粘性运行栏、暗房媒体预览/灯箱及窄侧栏响应式适配）。

## 0.2.2

- 在原 GitHub Studio 的工具和面板加入外部任务登记、精确 64 位 Seed、指定输出节点，以及可暂停和重跑失败项的托管批次。
- 给提交和重试保留准确的接收状态、原任务 ID 与节点错误，按原任务 ID 核对断线或晚到的结果。
- 新增 `comfyui_get_queue`、`comfyui_update_workflow`、`comfyui_delete_workflow` 工具；扩展 `comfyui_control`（`free_memory_only`、`clear_history`、`save_userdata_workflow`）、`comfyui_system_info`（队列明细/日志/Embeddings/扩展）、`comfyui_get_workflow`（`includeTopology`、`liveChoices`）、`comfyui_run_workflow`（`front` 优先插队、`paramOverrides` 扫参、`seedKey: "__ALL__"`）及 `comfyui_batch_control`（`skip_entry`、单条 `jobId` 重试）。
- 修复并完善 ComfyUI 工作流图处理与校验：支持 `definitions.subgraphs` 嵌套子图展开、多槽位 Bypass 按类型/序数连线路由、`forceInput`/`*_upload` 槽位解析、`CLIPVisionLoader -> clip_vision` 映射、扩展节点参数提取，以及未信任自定义节点的 `untrustedNodes` 详情与 `configure --list-device-nodes` / 多类名 `--trust-device-node`。
- 底层链路与 Studio UI 升级：WebSocket 切换为标准 `ws`（Ping/Pong 心跳保活、断线重连同步 `runningIds`、安全中止未就绪连接）、捕获节点 `textOutputs` 与逐节点状态 `nodeStates`、持久化上传回执（24h TTL）并并行下载结果；面板支持实时队列/一键接管、多 GPU+RAM 监控、工作流拓扑/实时选项/推回与删除、`nodeId.inputName` 高级覆盖、24 MiB 上传以及视频/音频/文本输出展示。
- 沿用仓库的会话所有权、历史资料恢复、设备授权和零构建安装形式。

## 0.2.1 · 两个旧发行版的行为对齐
- 修正重复重试、作业和资产的真实分页、旧服务回执丢失、定向取消，以及多阶段进度通知。
- 两份历史库与原生工作流同时可见；碰撞的 ID 要选来源。中文工作流参考和完整备注可无损导出/导入；同一 Studio 可选定特定输出并显示真实任务详情。
- 已关闭/撤回的通知不在重新启用后补发，终态和投递记录分开。新增三条受管版本升级回退测试。
- 详见 [逐项审查](docs/PARITY-0.2.1.md) 和 [测试报告](TEST_REPORT.md)。

## 0.2.0 — 合并到 GitHub 原有 ComfyUI Studio

只保留原 Studio 与对话内的任务卡。旧版 0.1.0/0.1.1 的稳定提交键、找回、回执、进度/预览、工作流资料、授权、恢复和安全升级能力接入同一插件。兼容已有共享数据；凭旧键授权后在原列表操作两版旧数据，不复制、不覆盖、不扫描他人工作室。修正了队列快照倒退、晚落盘的结果漏读、跨连接预览和错误任务卡等竞态。
