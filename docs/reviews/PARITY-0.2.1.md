# 两个旧版本到底合进来了吗？0.2.1 行为审查

**对 0.2.0 的回答是：没有全部合好。** 两个旧包的数据能恢复，唯一 Studio 和实时 WS 也确实可用，但“能列出工具”不等于从普通入口能执行它原先承诺的行为。比如一个接口能返回任务的 12 张图片，资产搜索却只能找到前 10 张；这些不是文档措辞问题。本次以 GitHub 的单界面为基底逐项修复，不重新引入第二套 Studio。本报告对已实现、已测试的边界负责，不声称软件绝无缺陷。

## 输入与证据

- 原 GitHub 快照：`95fe7f6e06693feae1b05b93b20c2e186902a4a0`；上次交付 0.2.0：`c05b6e3ae348c27748551d05d354d49245a55df2`。比较的是这些固定版本，不把可能变化的远端 HEAD 当作证据。
- 以两次交付的实际源码和安装 ZIP 为准。分别验证归档 SHA-256、源码包内的运行文件和发布包字节一致，并实际启动旧 MCP。0.1.0：77 个源码归档条目、32 个安装条目、33 个对外工具。0.1.1：90、34、34；新增的对外工具是 `find_submission`，没有删除 0.1.0 的工具。源码包之间：13 个新增文件、42 个修改、0 个删除。
- [旧版握手清单](../PRIOR-INVENTORY.json)含四份原始哈希。拿到四个原件后可用 `node scripts/verify/prior-releases.mjs <旧ZIP所在目录>` 独立重建。具体测试从两份**旧包各自写入的数据**起步，不是仅用新版伪造兼容数据。[本版实际 MCP 清单](../MCP-INVENTORY.json)来自打包入口的 SDK 调用。
- 下表中的工具名省略共同前缀 `comfyui_`。0.1.1 包含 0.1.0 的主要行为；“补齐”也包括原语义在新旧统一入口不对齐的情况。

## 用户可达行为与取舍

| 旧版能力或工具 | 0.2.1 的同一入口与验证 | 状态 |
|---|---|---|
| `open_session / open_panel / side_panel / studio / snapshot` | 全局与侧栏都调用 GitHub 的 `open_panel` 并加载同一资源；保留原对话任务卡。恢复早期工作区要出示**已有**密钥并确认。通过普通列表、查图、按原 ID 运行，无需复制。 | 合并入口；不复刻旧面板和新建旧工作室按钮 |
| `connect / system_info / list_nodes / list_models` | 回环 HTTP/WS、端口发现、硬件状态与真实节点/模型枚举；本地查找和分页，返回可用于后续选择的真实索引。 | 保留；修复普通入口翻页 |
| `list_workflows / get_workflow` | 同表列举原生与显式挂接的旧图。普通 ID 不变。如两边恰有**同一个 ID**，分别给出 `native:wf_…`、`legacy:wf_…`；原始文件不改名。带来源才可查询或提交，歧义的无前缀调用不选图、不入队；结果仍链接各自的图。 | 修正误选另一张图 |
| `import_workflow / workflow_skill` | 元数据、分类/标签/备注和最多 16 份用户参考，经普通服务保存、按需读取。两个旧包的 16 份参考 + notes.md + parameters.md 共 **18/18**，中英文、空格和非首位文件名均可经 Studio 导出、再导入。无效预设拒绝前不先创建幽灵工作流。 | 补齐无损往返 |
| `validate_workflow / run_workflow` | 对保存的图和一次性 API 图均先校验有效覆盖；未知参数拒绝，不静默使用默认值。保留 GitHub 的画布转换、动态组件、Load Area、预设 ZIP、批量 1–8 和可写原生 Skill。旧资料继续用原保存的政策、原图 ID。 | 补齐语义参数 / 校验路径 |
| `run_workflow / find_submission / retry_job` | 意图键绑定到发起上下文，一次提交在重试、UI 及找回中一致处理；失去回执不自动再生成。0.2.0 同一重试键两次实际 POST；回归验证现在只 POST 一次、返回同一作业。 | 修复重复 GPU 工作 |
| `get_job / watch_job / wait_job / list_jobs` | WS 为主要事件源；节点切换时保留实际采样数字，MCP 的进度序号严格递增、不将节点百分比谎报为全图 `total=100`。等待超时保留原作业；按状态、权限、offset 过滤后分页并给出真实总数。 | 修正等待、进度与历史漏项 |
| 错过回执和断线恢复 | 旧 Comfy 若重新分配了 prompt_id，按原端点、client_id、预留标记和可证明的队列/历史核对。两个任务在 HTTP 应答丢失前已完成的场景各归其主；无证据仍记待确认，不试发第二次。 | 补齐旧版恢复语义 |
| `cancel_job` | 单作业正在运行时仅尝试定向取消；旧服务不支持时不退回会影响他人的全局中断。设备级中断/清队列仍是另一项明确确认的原 GitHub 功能。 | 修正运行中取消 |
| `get_outputs / get_media / get_preview / upload_media / output_path / forget_asset` | 搜索整个**获授权**的资产档案，而非 dashboard 截短的前 10 个输出；分片/帧固定、受控上传按原服务回执命名；自定义本地输出字段的已知媒体类型可归档。历史/归档实际受所属任务约束。移除索引需要确认，不删除 Comfy 的源文件。 | 补齐后段资产、媒体恢复与显示 |
| 面板任务详情、资产操作 | 同一个 Studio 能以宿主指定的 jobId 聚焦、阅览实时详情和结果、准确选择第 13 张而非默认第一张，经用户操作再附图/复制获准的路径。工作流回用参数不被初始表单覆盖。 | 补齐旧日常入口，不增 Studio |
| `bind_chat / create_receipt / read_completion`，Hook/Sidecar | 使用操作人授权 + 宿主真实绑定、单任务只读回执。原生任务在**提交时**记录授权代次，并在投递前复核；关后重开不补发，改绑不转投。终态取消也走同样规则；可区分已接受/未发送/未知，不把失败猜成成功。 | 修复回溯通知并补齐结果状态 |
| `get_settings / update_settings / debug_log`、配置工具 | 同一设置页和结构化设置/诊断。本地配置程序可分别授权和撤销模型、工作流、输出目录。显式查看模型时只列文件名，不读取模型字节，不把目录变成通用上传源；工作流只导入指定 JSON。目录、节点和通知的权限不能由模型给自己扩大。启用新对话仍需本机独立授权；日志/状态不作为其他会话的资料入口。 | 保留权限边界 |
| 安装、退出、升级、回滚 | 官方 manifest/CLI、Windows PowerShell 入口、预编译文件、内容校验、原安装收据与卸载保护，默认不安装持久 Sidecar。分别检查 0.1.0、0.1.1 和上次合并的 0.2.0。 | 保留；扩充 0.2.0 数据升级回归 |

### 明确不做一比一照搬的部分

1. 旧版本的第二套面板、模型可发现的开工作区入口、手工跨工作区复制工作流均不发布。旧客户端的显式密钥调用仅是兼容层。一个 MCP 服务、一个 Studio（全屏/侧栏共用），另保留一张单任务卡；不同宿主是否展示 UI 不改变工具 API。
2. 旧不可变模板不允许在原位置写回。用户主动导出、再导入独立预设可以形成新原生副本，但日常查看和运行旧图不需要这么做。原仓库已共享的旧数据不追溯改成“私有”。工作流 ID 有歧义时必须选来源，不能用便利性换错误执行。
3. UI 不是通用播放器或无上限文件浏览器。归档、分片读取、浏览器能否解码是三件事；大文件、浏览器不支持的编码请在获准本机目录查看。没有下载模型或改变 ComfyUI 安装。
4. 不直接写宿主数据库、注入对话或绕过权限。收到封包测试替身的 `agentapi` 成功退出不等于真实 Agent 已恢复对话；没有 Sidecar 或运行中的 MCP 客户端时，不能保证即刻收到 WS。无法确认的任务或投递保留“待确认/未知”，不会自动重发。
5. 统一最低 Node.js 22.15；保留局部测试替身的版本兼容证据，不能从 Linux、Chromium 或回环 WebSocket 外推到用户 Windows 显卡、桌面安装、声音/视频解码或登录后的 Antigravity。

高并发的浏览器复验还抓到一处表单竞态：旧模板详情未到达时，资产复用的一键运行曾提前启用。现在详情与归档参数同时到齐才启用按钮；原包负对照与四个并行 Chromium 复验分别验证了旧问题和修复。共享正负输入的单 CLIP 文本节点，兼容别名仅在实际同一物理输入时生效；冲突值拒绝。

## 复验入口

- 原版写入/当前恢复：`tests/integration-versions.test.mjs`、`integration-preset-references.test.mjs`、`integration-workflow-identity.test.mjs`。
- 普通 MCP 路径和分页：`integration-mcp-bridge`、`integration-mcp-parity`、`integration-mcp-progress`、`integration-catalog-page`。
- WS、取消、历史与媒体：`integration-runtime-021`、`integration-runtime`、`integration-receipts` 和 `tests/scoped/engine/`。
- 宿主消息、UI：`integration-ui-pipeline`、`integration-ui-surface`、`integration-notifications`。升级回退：`tests/scoped/host/lifecycle.test.mjs`。实测数据与未测项见 [TEST_REPORT](TEST_REPORT.md)。
