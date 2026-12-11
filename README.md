# ComfyUI Studio · agy-comfyui (v0.0.2)

用于 Google Antigravity（App / IDE / CLI）及通用 MCP 客户端的本机 ComfyUI 集成插件。通过内置 MCP 服务、WebSocket 实时监听、后台托管任务与可视化 **ComfyUI Studio** 面板，让 AI 代理直接驱动你本机的 ComfyUI（Desktop / 本地版）完成生图、视频、音频生成与工作流调度。

---

## 核心功能

### 1. 可视化工作台与对话任务卡
- **统一 ComfyUI Studio 面板**：在 Antigravity 侧栏/全屏挂载单页面控制台，支持亮/暗双主题切换、多 GPU 与显存/内存实时监控、顶部实时队列与一键接管。
- **对话内联任务卡**：在聊天回复中实时呈现当前任务的节点进度（如采样器步数与百分比）、状态变化与结果预览（支持图片灯箱、视频与音频播放、节点文本输出展示）。
- **零命令行轮询**：通过持久 WebSocket 事件驱动实时进度与后台等待工具（`comfyui_wait_job`），无需代理写循环命令定时查询。

### 2. 工作流智能转换、验证与双向同步
- **多格式导入与子图展开**：支持 ComfyUI UI 画布 JSON（v0.4 / v1 对象连线、`definitions.subgraphs` 嵌套子图、`Reroute`、`Set/Get`、`PrimitiveNode`、V3 DynamicCombo）与 API JSON 导入，并保留原始画布以供复用。
- **智能参数与提示词识别**：自动提取正/负向提示词、采样参数、Load Area 图像槽位，支持 `nodeId.inputName` 节点直覆，可查询节点拓扑（`includeTopology`）与目标 ComfyUI 的实时模型/采样器选项（`liveChoices`）。
- **ComfyUI `userdata` 同步**：支持拉取 Desktop `userdata` 工作流目录，或将编辑后的工作流推回本机 ComfyUI，同时支持工作流专属 Skill 笔记与预设 ZIP 导入导出。
- **执行前校验与节点授权**：提交前自动校验缺失节点、缺失模型与未连接槽位；遇到未信任的自定义节点时结构化阻断，并交由本机操作人显式授权。

### 3. 精细任务控制、托管批次与参数扫描
- **精准 Seed 与输出分支控制**：支持 64 位精确大 Seed（推荐传十进制字符串）、多采样器统一随机/联动（`seedKey: "__ALL__"`），以及勾选特定输出节点（`outputNodes`）。
- **按节点读生成文字**：对 OCR、字幕或描述节点，先用 `comfyui_get_job({jobId,textView:{kind:"catalog"}})` 查已留存节点，再按版本分片读取。不会因此重跑，且会区分留存完整、截断和旧记录未知。
- **按节点查真实选项**：`comfyui_list_nodes({nodeType,choicePage:{path:["format","mp4","codec"],search:"264"}})` 只返回所选分支的可用值；翻页时将上一页的 `choicePage.revision` 传为 `expectedRevision`，以免混用不同设备、分支或变动后的选项。不需要先保存工作流，也不会发起生成。
- **大型模板按需编辑**：Studio 先显示一页参数；需要时再查看某个键的当前值、实时选项或输出分支，不因打开模板就发送生成请求。
- **按审核版本运行**：原生模板可用 `get_workflow.parameterView` 分页找参数和候选值；运行时回传模板的 `expectedWorkflowUpdatedAt`，模板已改就先重新审核，不会静默改用新图。
- **固定已核对的设备**：将 `executionPlan.comfyUrl` 原样传为 `expectedComfyUrl`，使运行只使用本次校验的地址。设备控制也接受同一约束。新地址连接失败时，`comfyui_connect` 会返回 `attemptedUrl`，并在 `url` 保留当前设备。
- **整批只读预演**：将实际参数、Load Area、Seed 策略、输出分支和批次设置与 `includePlan:true` 一起传给 `comfyui_validate_workflow`。原生实时校验通过后，把 `executionPlan.planRevision` 传给运行工具的 `expectedPlanRevision`。运行前会重新核对计划。计划中的 `uploadsRequired` 是所需上传的不同本地文件数。
- **托管批次与扫参**：单次或批量运行支持固定、递增、随机 Seed 与多组参数覆盖（`paramOverrides`）；支持优先插队（`front: true`）、接管 ComfyUI 外部已有任务（`comfyui_attach_job`）、暂停待提交队列、跳过单条待执行项、恢复运行与单独/整批重跑失败项。
- **显存与队列管理**：提供设备级显存释放（`free_memory_only` / `free_vram` / `unload_models`）、历史清理、队列清空、中断当前任务与重连 WebSocket（破坏性操作需 `confirm: true`）。

### 4. 可靠性、流式媒体归档与安全边界
- **幂等防重发与断线恢复**：支持稳定 `idempotencyKey` 防重提交；超时或状态不明时可通过 `comfyui_find_submission` 或 `comfyui_get_job({ jobId, reconcile: true })` 核对原任务，不盲目重跑。
- **流式归档与离线读取**：媒体结果按流式写入独占临时文件并校验字节（单文件上限 256 MiB，单作业归档上限 768 MiB），断线或重启后端后仍可按任务/资产 ID 分块读取已归档输出。
- **回环访问与局部权限隔离**：默认仅允许连接 `127.0.0.1` / `localhost` 本机 ComfyUI（自动发现桌面版 `port-locks` 端口或 `8188`）；本机模型/工作流/输出目录与自定义节点均需操作人在本机 CLI 显式授权，默认不开启常驻后台 Sidecar。

### 5. 正式版与实验版本更新
- 在 **Studio 设置 → 版本与更新** 选择官方仓库分支，默认 `main`。`release-commits.json` 记录版本号对应的正式提交。来源提交与记录一致的干净构建显示「正式版」，其他已知提交显示「实验版」。新版 ZIP 和更新后的安装会保存来源提交，旧包缺少来源时显示「来源未记录」。
- 版本号相同也可更新到另一提交。目标属于实验版时，Studio 显示「实验版本更新」。确认时会核对检测到的完整提交，分支在确认期间移动时需重新检测。
- AGY 可用 `comfyui_check_update({branch:"main"})` 检测，再将返回的 `remoteCommitSha` 和分支传给 `comfyui_update_plugin({branch:"main",expectedCommitSha,confirm:true})`。干净的 Git 检出可以切换到明确选择的分支。受管安装使用备份重装，普通解包安装使用目录事务替换。

---

## 环境要求

- **Node.js**：`>= 22.15.0`
- **本机 ComfyUI**：已安装并启动本机 ComfyUI / ComfyUI Desktop（默认 `http://127.0.0.1:8188` 或自动读取桌面端端口锁）
- **宿主客户端**：Google Antigravity（App / IDE / `agy` CLI）或任意支持标准 stdio MCP 的客户端

> 仓库已包含预编译运行产物（`dist/`），安装插件无需重新运行 `npm install` 或构建，也不会改动你本机的 Python、CUDA 或模型目录。

---

## 安装指南

### 方式一：让 Antigravity (`agy`) 自己安装（推荐）

打开 Antigravity（Desktop App / IDE / `agy` CLI），把仓库地址和下面这段指令发给它即可自动完成克隆、校验与安装：

```text
请从 https://github.com/zhu748/agy-comfyui 克隆最新版本（0.0.2）并帮我安装为 Antigravity 插件：
1. 检查本机 Node.js 版本（需 >= 22.15.0）；
2. 根据环境自动完成插件校验与安装（有 agy CLI 时运行受管安装 scripts/windows/manage.mjs install 或 agy plugin install，否则安装到 Antigravity 插件目录 ~/.gemini/config/plugins/agy-comfyui）；
3. 安装完成后提醒我重载插件，并连接本机 ComfyUI（可用 examples/01-local-smoke.api.json 验证连通性）。
```

**供 Antigravity / AI Agent 自动执行的标准步骤：**
1. **检查运行环境**：确认 `node -v` 达到 `22.15.0` 以上，并检查是否存在 `agy`（`agy --version` / Windows `agy.exe --version`）。
2. **获取仓库文件**：执行 `git clone https://github.com/zhu748/agy-comfyui.git`（或解压发布包 `agy-comfyui-0.0.2.zip`）。
3. **执行校验并安装**：
   - 若环境已配置官方 `agy` CLI（推荐）：在仓库根目录运行
     ```bash
     node scripts/windows/manage.mjs install
     ```
     （如需启用后台 Sidecar 唤醒定义，可追加 `--with-sidecar`；若仅先做校验检查，可先跑 `node scripts/windows/manage.mjs validate`）。
     也可以直接使用官方 CLI：`agy plugin validate --strict . && agy plugin install .`。
   - 若为无 CLI 的独立 IDE / 桌面宿主：确认目标插件目录不存在同名冲突后，将仓库完整复制到全局目录 `~/.gemini/config/plugins/agy-comfyui`（或项目级 `.agents/plugins/agy-comfyui`）。
4. **重载并验收**：提示用户重载 Antigravity（或新开会话），随后调用 `comfyui_connect`、`comfyui_open_panel` 及导入 `examples/01-local-smoke.api.json` 验证闭环。

---

### 方式二：手动安装

#### A. Windows PowerShell 受管安装（推荐 Windows 用户）

从 [GitHub Releases](https://github.com/zhu748/agy-comfyui/releases) 下载 `agy-comfyui-0.0.2.zip` 并解压到空目录（或直接克隆本仓库），在根目录打开 PowerShell：

```powershell
# 1. 预先检查环境并校验插件清单与预编译产物（不写入配置）
.\Install.ps1 -CheckOnly

# 2. 正式安装到当前 Antigravity 配置（不安装 Sidecar，不修改 ComfyUI）
.\Install.ps1

# 可选：若需要持久化 Sidecar 监听与跨对话完成通知定义
.\Install.ps1 -WithSidecar

# 可选：核对当前受管安装版本与文件完整性
.\Install.ps1 -InspectInstalled
```

卸载受管安装（仅删除未修改的插件文件，保留你的工作流与生成数据）：

```powershell
.\Uninstall.ps1 -CheckOnly
.\Uninstall.ps1
```

更多 Windows 路径说明、多开/目录权限与排障细节见 [Windows 安装与本机验收指南](docs/host/WINDOWS.md)。

#### B. macOS / Linux 安装（Antigravity CLI）

```bash
# 从解压后的安装包目录执行
agy plugin validate --strict .
agy plugin install .
```

从开发检出安装时，可以先用 `npm run package` 生成安装包。Git 检出中的发行输入目录若含未跟踪的文件，打包会停止；只暂存确实需要发布的文件，把草稿移到发行目录之外。无 Git 的源码目录请使用干净的解压副本。官方 CLI 安装目录时会复制目录内的文件，因此应将解压后的安装包目录作为安装目标，避免把 `.git`、测试产物和开发依赖带入插件目录。

#### C. 通用 MCP 客户端接入（stdio）

如果不使用 Antigravity 插件机制，可在任意支持 MCP stdio 的客户端配置直接指向 `dist/mcp-server.mjs`（请勿在非 Antigravity 宿主设置 `AGY_COMFYUI_NATIVE_HOST=1`）：

```json
{
  "mcpServers": {
    "comfyui": {
      "command": "node",
      "args": ["/绝对路径/agy-comfyui/dist/mcp-server.mjs"]
    }
  }
}
```

---

## 快速上手

1. **启动本机 ComfyUI**：打开 ComfyUI Desktop 或本地 `main.py` 服务。
2. **连接与打开面板**：在 Antigravity 中直接说“**打开 ComfyUI Studio，连接本机 ComfyUI**”（或调用 `comfyui_open_panel` / `comfyui_connect`）。
3. **运行内置冒烟工作流**：仓库 [examples/](examples/README.zh-CN.md) 提供了 5 个即用示例：
   - `01-local-smoke.api.json`：无模型色卡出图，几秒内验证连通性与资产归档
   - `02-local-checkpoint.api.json`：标准单 Checkpoint 文生图
   - `03-local-variation.api.json`：基于输入图的图生图局部微调
   - `04-local-video-check.api.json`：无模型 VP9 WebM 视频输出通路自检
   - `05-local-audio-check.api.json`：无模型 FLAC 音频输出通路自检
   - `06-local-region-repair.api.json`：裁切、768×768 局部重绘、椭圆羽化合成。随包附带灰度遮罩。 [示例参数说明](examples/README.zh-CN.md)

---

## 对话卡片实时进度与排障

- Antigravity App 的对话卡需要 v2.34.0+ 和 MCP Apps 支持。CLI、IDE 等客户端通过 MCP 工具接收文本结果。 [Antigravity MCP Apps 文档](https://antigravity.google/docs/mcp-apps/)
- 在 Antigravity 对话中，单张图也默认异步生成（`comfyui_run_workflow` 的 `mode: "async"`）。提交卡随 WebSocket 刷新；即时批次在同一卡片显示每一项的采样步数和阶段。已有任务可用 `comfyui_watch_job({jobIds,waitMs:0})` 重新打开批量实时卡。再用 `comfyui_wait_job` 等待终态。显式使用 `mode: "sync"` 时，提交卡在调用返回后显示。
- 如果宿主丢失界面元数据和回调会话身份，卡片仍可凭原结果里的限时 `progressView` 读取对应任务的状态和计数。该字段仅供卡片使用，保持在原对话。媒体、任务控制和 Studio 恢复沿用原会话权限。
- 如果卡片提示 `MCP_SERVER_STATUS_ERROR` / `not ready`，表示 Antigravity 未能把刷新请求交给插件，并不代表出图失败。卡片会有限速地重试同一任务；看到已完成就不要重提。若一直未恢复，检查 Antigravity 的 MCP 服务启动日志，并在没有其他生成任务需要照看时重载插件。可从原对话或 ComfyUI 历史核对原任务。
- 如果对话历史只显示终端命令，终端提交或轮询不会创建插件卡片。对插件已有的任务可用原 ID 调用 `comfyui_watch_job` 查看。若提交返回 `JOB_OWNER_REQUIRED`，可打开 Studio 从面板内运行。
- 原生即时批次可用一次 `comfyui_wait_job({jobIds:[...]})` 等待最多八个已记录的任务。返回的 `jobs` 按请求顺序排列，共用一个等待超时。以各项状态和 `allCompleted` 判断成败，`allTerminal` 也包括失败和取消。托管批次仍可用 `comfyui_batch_control` 读取未派发项目。
- 如果提交期间收到 `EOF`，重启 AGY 的 ComfyUI MCP 服务后先用原 `idempotencyKey` 调 `comfyui_find_submission`。找到原任务就继续等待，避免把传输中断误报为任务未提交。
- 若运行回执给出 `pendingConfirmation:true` 和 `job.id`，保留该 ID 等待或用 `comfyui_get_job` 核对。提交后的本机写入错误可能暂时延迟设备确认。
- 即时批次若明确在某项停止，原提交键的回查会保留后续未派发项的 `not_attempted` 状态。出现 `reservation_only` 或 `unconfirmed` 时仍要核对原设备。
- 临时 `workflowJson` 也可直接传入本机媒体。先用 `comfyui_validate_workflow({includePlan:true})` 查看 `executionPlan.mediaSlots`，再在 `loadArea` 用 `1.image` 这类精确输入键填入已授权的本机绝对路径。宿主从其他目录启动时，可使用插件归档路径、只填 ComfyUI `input` 中的文件名，或从 Studio 选择文件上传。校验只检查路径和槽位，提交时才上传待上传文件。同一个本机文件可以供多个槽位复用；不同来源收到相同设备引用时，流程会停止在上传阶段。
- 要把产物直接写入 ComfyUI 输出目录的指定子目录，在 `SaveImage.filename_prefix` 使用 `project/final/piece` 这样的相对前缀。可按原 `jobId` 和 `outputId` 调用 `comfyui_output_path` 定位产物。直接定位设备路径需要本机已授权 ComfyUI 输出目录。

---

## 常用本机管理命令（`configure.mjs`）

在插件目录终端运行，可按需配置受限的本机权限或检查更新（无需重启代码构建）：

```bash
# 1. 先检查所选分支；确认更新后，用刚读到的完整 remoteCommitSha 替换下面的占位文字。
node dist/scoped/configure.mjs --check-update --branch main
node dist/scoped/configure.mjs --update --branch main --expected-commit "刚核对的完整提交号"

# 2. 查看并显式信任本机自定义节点（避免未知自定义节点被拦截）
node dist/scoped/configure.mjs --list-device-nodes --device-url http://127.0.0.1:8188
node dist/scoped/configure.mjs --trust-device-node MyCustomNode --device-url http://127.0.0.1:8188

# 3. 按需授权本机模型 / 工作流 / 输出目录（传 --revoke-*-dir 可撤销）
node dist/scoped/configure.mjs \
  --models-dir "D:\ComfyUI\models" \
  --workflows-dir "D:\ComfyUI\user\default\workflows" \
  --output-dir "D:\ComfyUI\output"

# 4. 绑定当前对话或新对话接收后台完成通知（需配合 Sidecar）
node dist/scoped/configure.mjs --bind-current
node dist/scoped/configure.mjs --disable-notifications

# 5. 只保留 ComfyUI 落盘的输出文件，插件仍保留任务与产物索引
node dist/scoped/configure.mjs --archive-outputs device
# 恢复默认的本机插件归档副本
node dist/scoped/configure.mjs --archive-outputs copy
```

仅设备模式下，在线预览或按 ID 下载依赖原 ComfyUI 设备和对应历史，已有归档文件仍可读取。需要在对话读取小图时，可用 `comfyui_get_outputs({jobId,includeImageBlocks:true})` 显式读取指定任务。如果返回 `inlineImageUnavailable`，仍可用输出 ID 调用 `comfyui_get_media`。切换模式作用于之后开始归档的任务。

---

## 常用 MCP 工具速览（共 45 个）

完整清单与入口说明见 [docs/MCP-INVENTORY.json](docs/MCP-INVENTORY.json)。

| 类别 | 核心工具 |
| --- | --- |
| 连接与设备 | `comfyui_connect`、`comfyui_system_info`、`comfyui_list_models`、`comfyui_list_nodes`、`comfyui_get_queue`、`comfyui_control` |
| 工作流与校验 | `comfyui_list_workflows`、`comfyui_get_workflow`、`comfyui_import_workflow`、`comfyui_update_workflow`、`comfyui_delete_workflow`、`comfyui_validate_workflow`、`comfyui_workflow_skill` |
| 运行与任务管理 | `comfyui_run_workflow`、`comfyui_wait_job`、`comfyui_watch_job`、`comfyui_batch_control`、`comfyui_attach_job`、`comfyui_cancel_job`、`comfyui_retry_job`、`comfyui_get_job`、`comfyui_list_jobs`、`comfyui_find_submission` |
| 媒体与面板 | `comfyui_upload_media`、`comfyui_get_outputs`、`comfyui_get_media`、`comfyui_get_preview`、`comfyui_output_path`、`comfyui_open_panel` |
| 设置与更新 | `comfyui_get_settings`、`comfyui_update_settings`、`comfyui_check_update`、`comfyui_update_plugin`、`comfyui_bind_chat` |

### 恢复中途中断的批次

`BATCH_DISPATCH_INTERRUPTED` 会返回已记录的 `jobs`、从 0 开始的 `failedBatchIndex`，以及逐项 `entries`。本次调用中明确未尝试的条目标为 `not_attempted`。提交回执不完整时停止余下派发。带幂等键的运行还会返回全部预留 `jobIds`。之后用原键调用 `comfyui_find_submission` 时，`reservation_only` 只表示本地预留。先核对原任务，再单独决定是否运行剩余项。

重试成功创建的任务可用 `requeuedFromJobId` 追溯原任务。收到 `RETRY_DISPATCH_INTERRUPTED` 时，保留原幂等键和返回的任务 ID，先用 `comfyui_find_submission` 查证。

批次取消会停止提交剩余条目。对已经提交的条目，`results` 会附上可取得的单任务取消回执，`unfinishedCount` 表示仍待核对的原任务数。若待执行任务在取消期间已开始运行，插件会按同一个任务 ID 请求取消。`interrupt_current` 也会返回请求和回读状态，查到终态时以 `targetStatus` 为准。

如果失败项重跑返回 `BATCH_RETRY_INTERRUPTED`，使用原幂等键查找预留批次和任务 ID。查询时以实际批次记录及逐项状态为准。

删除原生模板前，用列表或详情中的精确 ID 和 `updatedAt` 调用 `comfyui_delete_workflow({workflowId, expectedWorkflowUpdatedAt: updatedAt, confirm: true})`。版本不符时重新查看模板，不要为了让删除成功而移除版本条件。同名模板和已经删除的模板不代替原目标。

使用 `comfyui_get_media` 读取原生作业时，续读必须带上首块返回的 `mediaRevision` 和 `nextOffset`。版本变化时丢弃旧片段，从头读取。设备没有强版本标记，或正在通过统一工具查看已关联旧工作室的输出时，只能从偏移量 0 一次读取完整的小文件。若文件超过单次上限，请在原设备查看文件，不要按文件名或等长字节拼接。

### 让 AGY 按核对过的计划提交

1. 先选设备和工作流。在 `comfyui_validate_workflow` 中传入 `includePlan:true`、实际覆盖、媒体槽位、输出分支及调度选项（如 `front`、`managedBatch`、`startPaused`）。
2. 确认 `valid:true` 和 `liveValidated:true`。调用 `comfyui_run_workflow` 时复用同一组设置，将计划中的 `planRevision`、`comfyUrl`、已保存工作流的 `workflowUpdatedAt` 分别传为 `expectedPlanRevision`、`expectedComfyUrl`、`expectedWorkflowUpdatedAt`，并提供稳定的 `idempotencyKey`。
3. 收到 `WORKFLOW_PLAN_CHANGED` 时重新读取和校验。若响应已有任务 ID 或表明已预留、尝试上传，先查原键。收到异步任务 ID 后，用 `comfyui_wait_job` 等待该任务。

原生计划凭据绑定当前视图和设备选择，切换设备或重启 MCP 后需要重新取得。随机 Seed 会在执行时按各项的有效范围生成。使用凭据创建的托管批次会保存每项所用节点声明的摘要。派发时声明变化会暂停批次，并在 `comfyui_batch_control({action:"get",batchId})` 的 `entries[].problem` 记录原因。重新校验该工作流后再安排未执行的条目。Load Area 使用所选分支内的媒体槽位，其他标量覆盖使用 `params`。

模型校验按每项的实际参数和输出分支进行。优先使用节点公开的选择列表，只有无法从那里核对时才查询相关模型目录。`MODEL_INVENTORY_UNAVAILABLE` 表示目录证据不足，恢复读取后再校验。`MISSING_MODEL` 表示当前设备的选择列表或完整目录中没有该名称。

### 把保存后的参数同步到 ComfyUI

调用 `comfyui_control` 的 `save_userdata_workflow`，传入 `workflowId`、`expectedComfyUrl`、`expectedWorkflowUpdatedAt`、`format:"api"` 和 `confirm:true`，可将含当前默认参数的执行图保存为 `*-api.json`。覆盖同名 API 文件需传 `overwrite:true`。默认的 `format:"original"` 导出导入时的原始 JSON，保留画布布局与原始参数。如果返回 `USERDATA_SAVE_UNCONFIRMED`，先按回执中的设备和 `targetPath` 核对文件。`sync_userdata_workflows` 会列出已导入、因同名跳过以及读取失败的文件。

---

## 查看保存图怎么接线（只读）

要知道某个输入现在接在哪里，不必把整图和提示词交给 AI。用精确的原生模板 ID 调 `comfyui_get_workflow({workflowId:"my-workflow",connectionView:{targetNodeId:"12"}})` 看目标的输入名和当前连线，再把 `inputName:"images"` 加入 `connectionView`，列出这张图中类型可核对的来源节点与输出槽。把结果中的 `revision` 作为后续页的 `expectedRevision`，与 `nextOffset` 一同传入。`candidateCoverage:"partial"` 表示仍有无法判断的来源；不显示自定义类或动态插口，并不意味着它们实际上不能相连。此工具不会改线或执行。

**预演与保存是两件事。** 对同一输入携带保存记录的 `expectedWorkflowUpdatedAt`、来源页的 `expectedRevision` 和 `proposedSource:{nodeId,slot}`，只在副本上预演一条线。只有你明确要保留新草稿，且 `edgePreview.saveAsNew.status` 为 `eligible`，才将原样 `proof`、两项版本、原图/目标/来源标识、明确的新 `destinationWorkflowId` 和 `destinationName` 放入 `comfyui_import_workflow` 的 `edgeVariant` 参数，并设 `confirm:true`。输入图不会被覆盖，目标已存在不会自动另取名；成功仅表示一个新的**未验证 API 模板**已保存，不代表生成已开始。新模板保留可执行图中的必要值，不复制画布布局、原图备注、Skill Pack 或授权。凭据仅在原视图与进程内短时有效，过期后须重新预演。

## 查缺失节点来自哪个包（可选，只读）

在原生保存模板或 API 工作流的 `comfyui_validate_workflow` 参数中加 `"includeNodeCandidates": true`。插件先以当前设备的 `/object_info` 确认缺少的类，再用**操作人预先放置的本机快照**做精确匹配。不请求 Manager 接口或在线注册表，不扫描磁盘，也不安装、授权、启停节点。没放快照仍可正常验证；旧工作室或离线验证不会返回伪造候选。

如需该能力，在本机私有数据目录 `AGY_COMFY_HOME`（Windows 默认 `%LOCALAPPDATA%/agy-comfyui`；Linux 默认 `$XDG_DATA_HOME/agy-comfyui` 或 `~/.local/share/agy-comfyui`）中准备 `operator/manager-node-maps/<端点哈希>.json`。哈希是**完整规范端点** UTF-8 字节的 SHA‑256 小写十六进制，不含结尾斜杠。例如 `http://127.0.0.1:8188` 对应 `449a6c5602aa434d1962a64249fdf0a0d1ec967d8b58076a192946dac7ef140d.json`；`localhost` 是另一个端点。仅支持明确匹配的回环端点。保存为普通 UTF‑8 JSON 文件，最多 4 MiB，不使用符号链接。

```json
{"version":1,"endpoint":"http://127.0.0.1:8188","mapping":{"example-pack":[["ExampleNode"],{}]}}
```

示例不是实际归属。将 `mapping` 替换为你已经审核的本机 Manager `extension-node-map.json` 的 JSON 对象；可另加 UTC ISO 格式的 `capturedAt`（如 `2026-01-02T03:04:05.000Z`），只表示操作者记录的采样时间。候选 ID 或仓库所有者/名称仅供核对，不是链接、安装建议或运行许可；没命中不能证明类不存在，目录也不能说明节点包已禁用、导入失败或已安装。映射格式参见 [ComfyUI-Manager 的本地数据库说明](https://github.com/Comfy-Org/ComfyUI-Manager/blob/main/node_db/README.md)。

## 开发与构建验证

```bash
npm ci
npm run typecheck    # TypeScript 类型检查
npm test             # 编译产物并运行自动化测试
npm run validate     # 插件目录与清单结构校验
npm run package      # 生成 release/agy-comfyui-0.0.2.zip 与源码包及 SHA256SUMS.txt
npm run verify       # 类型检查、测试、打包；分别解开安装包与源码包，核对哈希及 MCP 握手
```

浏览器 UI 自动化测试可通过环境变量 `AGY_CHROMIUM` 指定本地 Chromium/Chrome 可执行文件路径后执行。

---

## 相关文档与协议

- [审查、验收与调研报告索引](docs/reviews/README.md)

- [Windows 安装、授权与验收说明](docs/host/WINDOWS.md) · [Studio 面板与交互说明](docs/MERGED-UI.md) · [示例工作流指南](examples/README.zh-CN.md)
- [MCP 工具与入口清单](docs/MCP-INVENTORY.json) · [变更记录](CHANGELOG.md)
- [MIT 许可证](LICENSE) · [仓库归属说明](NOTICE) · [第三方依赖许可证](THIRD_PARTY_NOTICES.md)
