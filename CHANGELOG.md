# 变更记录

## 0.0.2（正式版，2026-12-10）

- 按实际参数和输出分支核验模型；只查询所需目录，并区分目录证据不完整与模型缺失。
- 执行计划固定节点声明。托管批次恢复、派发和重试时重新核对声明，发生变化则暂停并说明未派发原因。
- 完善原生终态媒体清单校验；设备已报告成功但产物仍不完整时，提示查询原任务。
- 定向取消回执绑定目标任务；回执不确定时读取该任务的精确历史，不重复发送取消请求。

## 0.0.1（正式版）

- 统一 **ComfyUI Studio** 可视化面板（亮/暗双主题、多 GPU 与内存监控、实时队列/接管、非对称双列工作流参数编辑、暗房预览灯箱与窄侧栏响应式适配）与对话内联任务卡。
- 完整的本机 ComfyUI 控制与 MCP 工具集（45 个工具）：
  - 支持 v0.4 / v1 画布工作流与 `definitions.subgraphs` 嵌套子图展开、多槽位 Bypass、V3 DynamicCombo、正负向条件连线追踪，以及与 ComfyUI `userdata` 双向同步。
  - 支持精确 64 位整数/字符串 Seed、`seedKey: "__ALL__"` 多采样器联动、指定输出节点（`outputNodes`）、`front: true` 队列插队、`paramOverrides` 参数扫描与可暂停/跳过/重跑失败项的托管批次。
  - 提供 `comfyui_get_queue`、`comfyui_attach_job` 接管外部任务、`comfyui_control`（显存/模型卸载、队列清理、历史清理、工作流推回）与本机自定义节点显式授权（`--trust-device-node`）。
  - 流式媒体归档与断线离线读取（单文件上限 256 MiB / 单作业归档上限 768 MiB）、幂等提交防重与恢复、原子更新事务（`.agy-comfyui-bundle-transaction-v1`）与受管升级备份回退。
- 新增 GitHub `main` 分支检测更新与自更新能力：支持 Studio 设置面板、MCP 工具（`comfyui_check_update` / `comfyui_update_plugin`）及 CLI（`node dist/scoped/configure.mjs --check-update` / `--update`）。
- 详细安装与使用说明请参阅 [README.md](README.md) 与 [Windows 安装指南](docs/host/WINDOWS.md)。
