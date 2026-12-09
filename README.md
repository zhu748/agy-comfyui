# ComfyUI Studio · agy-comfyui 0.0.1（正式版）

用 Google Antigravity 驱动已安装的本机 ComfyUI Desktop。保留 GitHub 项目原来的**一个 ComfyUI Studio**、一套常用工具和一个任务队列。它主要监听 ComfyUI 的 WebSocket，不需要 Agent 写命令每 90 秒查一次。生成仍由你的模型和 GPU 完成。

0.2.1 对之前两个交付版本重新做了行为审查：修复重试重复入队、历史结果找不全、同 ID 工作流误选、中文参考资料丢失和通知关后补发等问题。[逐项对照、取舍与证据](docs/PARITY-0.2.1.md)

## 正式版功能与任务控制

- **检测与从 `main` 分支更新。** 可在 **Studio 设置 → 版本与更新 (main 分支)**、Antigravity 对话工具（`comfyui_check_update` / `comfyui_update_plugin({confirm:true})`）或本机 CLI（`node dist/scoped/configure.mjs --check-update` / `--update`）中，以 GitHub `main` 分支的 `plugin.json` 与最新提交为基准检测并更新插件，完成后重载 Antigravity 即可生效。

- **接管已有任务。** 在任务队列填入当前 ComfyUI 设备的 `prompt_id`，或使用 `comfyui_attach_job`。Studio 归档该会话可访问的输出。取消外部任务需要明确确认，逐步进度和预览取决于原客户端的事件路由。
- **精确 Seed 和选定输出。** 导入原始 Workflow JSON 或以十进制字符串传大 Seed。可在「选择输出节点」勾选需要的分支，或先使用 `comfyui_get_workflow({workflowId, includeOutputNodes:true})` 查询可用输出，再传 `outputNodes`。
- **托管批次与参数扫描。** 在同一工作台选多项生成时，可固定、递增或随机 Seed（含 `seedKey: "__ALL__"` 同步全部采样器），支持 `paramOverrides` 多组参数扫描、`front: true` 优先插队，以及跳过单条待执行项（`comfyui_batch_control({ action: "skip_entry", ... })`）。暂停作用于仍在 Studio 中的待提交项，取消会停掉余项并按 ID 请求取消已提交项。Agent 可给 `comfyui_run_workflow` 传 `managedBatch:true`，用 `comfyui_batch_control` 暂停、恢复、跳过、确认取消或按条/按批重跑失败项。
- **实时队列、工作流双向维护与节点拓扑。** 可通过 `comfyui_get_queue` 或面板顶部队列区查看 running/pending 并一键接管（`attach`）；`comfyui_get_workflow` 支持 `liveChoices: true` 与 `includeTopology: true`；支持用 `comfyui_update_workflow`、`comfyui_delete_workflow` 或 `comfyui_control({ action: "save_userdata_workflow", confirm: true })` 编辑、删除及将工作流推回 ComfyUI `userdata`（含子图展开、`forceInput` 与多槽 Bypass 解析）。
- **显存/历史清理与自定义节点授权。** `comfyui_control` 新增 `free_memory_only` 与 `clear_history`（需 `confirm: true`）；`comfyui_system_info` 可附带日志、Embeddings、扩展及完整队列详情；`comfyui_validate_workflow` 对已安装未信任自定义节点返回结构化 `untrustedNodes`，由本机操作人通过 `node dist/scoped/configure.mjs --list-device-nodes` / `--trust-device-node <Class...>` 显式授权。
- **明确提交结果。** 已接受、已拒绝和待确认分别返回。失败记录带原任务 ID 和节点问题，同时采集运行中逐节点进度、文本节点输出与视频/音频媒体。核对时使用 `comfyui_get_job({jobId,reconcile:true})` 或按原幂等键查找。

[合并记录与兼容范围](docs/CONTROL-MERGE.md)

## Windows 安装（不改 ComfyUI）

**从旧测试版迁移：** 正式版从 `0.0.1` 编号。SemVer 会把 `0.2.x` 判为更高版本，内置更新器不会自动覆盖。请先备份数据并按原安装包的受管卸载步骤卸载，再用 `0.0.1` 安装包安装；不要覆盖已有插件目录。

1. 安装或确认已有 Node.js **22.15 或以上**和可用的官方 `agy` CLI。下载本次 **安装 ZIP** 到本机，核对发布方提供的 SHA-256，解压到新的空目录；不要覆盖旧插件。
2. 在解压目录打开 PowerShell：
   ```powershell
   .\Install.ps1 -CheckOnly
   .\Install.ps1
   ```
   预编译 `dist/` 已包含在内，不用 npm，也不安装 Python、CUDA、模型或系统服务。默认不安装可持续驻留的 Sidecar。脚本使用官方插件管理命令，不替你修改全局配置。运行策略阻止本地脚本时，请遵守组织策略并检查脚本来源。
3. 重新载入插件/MCP。先启动 ComfyUI Desktop，让 Agent “打开 ComfyUI Studio，连接本机 ComfyUI”。优先尝试动态端口发现，或明确提供 Desktop 显示的回环地址；不要把局域网或公网服务当作本机。
4. 已有同名安装？先备份，不要覆盖、不要用两个同名版本并行访问旧工作室。见[升级、授权、回退和卸载](docs/host/WINDOWS.md)。

可直接在**此整合版本源码**目录运行 `agy plugin validate . --strict` 或按相同方式安装；仓库保留零构建发布形式。建议从 [GitHub Releases](https://github.com/zhu748/agy-comfyui/releases) 下载对应版本的安装 ZIP。

## 日常用法：只打开 ComfyUI Studio

让 Agent 调用 `comfyui_open_panel`，或者从 Antigravity 左侧/侧栏打开 **同一个** Studio；对话里的小任务卡也是这个 Studio 的一个任务，不是另一套工作台。原有 GPU/显存、外部队列、Desktop 工作流同步、编辑器 JSON 转换、预设 ZIP、可写 Skill、Load Area 和批量生成继续使用原来的按钮与 `comfyui_*` 工具。

1. **选择工作流。** 在「工作流」页选择现有图、同步 Desktop 工作流或导入文件。可从 [本地色卡](examples/01-local-smoke.api.json) 开始，不用下载模型。其他[本地示例](examples/README.zh-CN.md)覆盖已有 checkpoint、图片变体和视频/音频通路自检。
2. **运行一次。** 短任务同步运行；长任务异步提交，按 ID 等待或查看面板。节点例：`KSampler 18/28 · 64%` 指**这个采样阶段**，不是整图进度。Agent 不应反复执行终端命令。给重要提交传稳定的 `idempotencyKey`；答复不明时用 `comfyui_find_submission` 查原单，不要重复生成。
3. **拿结果。** 同一「任务」和「资产」页显示属于当前访问范围的结果。普通 MCP 客户端没有界面也能使用同一工具。设备级清队列/中断影响整台 ComfyUI（包括其他客户端），要和取消某一个任务区分。
4. **只有已用过早期独立交付包才需恢复**：在 Studio 设置中明确关联自己的旧工作室键，或使用 `comfyui_restore_legacy`。随后旧工作流、任务和资产都出现在**原来的列表**，直接按原 ID 使用；不需要复制工作流、手动切换模式或再开一个页面。不会扫描其他旧工作室。若宿主连接重建，可能需要重新关联。请勿分享旧键或把它当普通任务 ID。

正常监听和一次后台等待不等于自动向原对话写消息。Sidecar 和通知需要本机明确授权，默认不启动新对话；真实 Windows 宿主收件、模型续接和 GPU 出图仍须本机验收。

### 通用 MCP 客户端与无宿主会话标识

普通 stdio 客户端使用 `node "<插件绝对路径>/dist/mcp-server.mjs"` 即可；不要给非 Antigravity 宿主手动设置 `AGY_COMFYUI_NATIVE_HOST=1`。通用客户端默认按自己的 MCP 连接隔离；需要跨重启找回私有任务时，请按[界面与作用域说明](docs/MERGED-UI.md)保存自己的恢复凭据。原生宿主若漏传会话/视图标识，插件不会在以后找不回任务的情况下静默提交。旧工作室恢复键和当前视图的恢复码不是同一种凭据。

## 开发、复验与文档

```bash
npm ci
npm run typecheck
npm test
npm run package
```

生成 `release/agy-comfyui-<版本>.zip` 和 `release/agy-comfyui-<版本>-source.zip`（版本取自 `plugin.json`，包根含 `plugin.json` 与 SHA256SUMS.txt）。源码包包含对应可直接启动的产物和 CI。正式验证设置 `AGY_REQUIRE_CLI=1` 并提供 `agy`，否则本地脚本会说明只做了结构检查。安装脚本、安全升级与卸载：[Windows](docs/host/WINDOWS.md)。

- [三方功能对照与迁移决定](docs/INTEGRATION.md) · [统一工具名与权限边界](docs/INTEGRATED-TOOLS.md) · [面板与权限](docs/MERGED-UI.md) · [实际发布入口清单](docs/MCP-INVENTORY.json)
- [本次源码审查、修复和未测项](docs/AUDIT.md) · [架构](ARCHITECTURE.md) · [宿主能力与协议来源](RESEARCH.md) · [测试、指标与未测项](TEST_REPORT.md)
- [MIT](LICENSE) · [仓库原有归属](NOTICE) · [实际依赖许可证全文](THIRD_PARTY_NOTICES.md)
