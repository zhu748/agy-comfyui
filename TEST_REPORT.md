# agy-comfyui 0.2.2 合入验收

以 `zhu748/agy-comfyui` 的 `9137d60` 为基准，在 Linux 运行仓库的完整 `npm run verify`。165 项测试中 155 项通过、10 项按原测试条件跳过、0 项失败。官方 `agy 1.5.27` 严格校验通过。

新增测试使用实际打包的 stdio MCP 入口、回环 ComfyUI 模拟服务和真实 Chromium 沙箱，覆盖外部任务接管与隔离、迟到的历史、64 位 Seed 实际 HTTP 请求体、选择输出、持久批次控制，以及拒绝提交后的任务 ID 和节点错误。原工作台的旧档恢复与结果浏览链路继续通过。一次原链路测试中，采样到 DOM 为 60 毫秒，完成到 DOM 为 53 毫秒。

Windows GPU、本机 Antigravity App 及真实 Agent 唤醒仍需在目标设备验收。[合并记录](docs/CONTROL-MERGE.md)

---

# agy-comfyui 0.2.1 验收

## 本轮验证了什么

两个真实旧版本的源码和安装包均核对 SHA-256；以旧 MCP 写入资料，再从 GitHub Studio 的普通入口读取、运行、搜索、导出和回退。0.2.0 的通过结果不计入 0.2.1。下方保留原 0.2.0 历史报告供比较。新功能对照与有意不移植项见 [行为矩阵](docs/PARITY-0.2.1.md)。

| 在 0.2.0 安装包观察到的异常 | 0.2.1 验收场景 |
|---|---|
| 两次同键重试实际入队两次 | 从一个已完成/失败任务重跑，在普通 MCP 与 UI 中重放同一键，返回同一 ID，Comfy 只收到一次新的 POST。 |
| 旧任务的第 12 个输出只能从任务详情找到，资产搜索查不到；两页相同 ID / total=1 | 从两个旧发行包各写入 3 个任务、12 个成品；指定查找、全局搜索、翻页各返回正确记录和总数。没有授权的库不参与计数。 |
| 16 份允许的用户参考再加 notes、parameters；导出会截断或漏中文 | 两套真实旧安装包 → 原生 Studio 导出、再导入；18 份完整，参考文本逐字一致。 |
| 老图 UUID 和 GitHub 标题 slug 撞号，访问原 ID 读到另一张图 | 一个旧图宽 128、一个普通图宽 211；单列表同时保留、各来源运行对应参数。歧义 ID 在任何 POST 前拒绝，结果也指回正确图。 |
| 已经撤销或从未为该作业授权的通知会在重新开启后补发 | 同一套 hook + Sidecar + 只写临时日志的 agentapi 替身，按开→关→重开顺序提交 A/B/C、然后均完成：只投递 C。 |
| 普通 sync/wait 将采样节点 100% 暂当全局进度；下一节点反而倒退 | SDK 收到同一 token 单调递增的事件序号且无虚构 total；真实阶段 4/4、1/9 仍在消息中。两条真实 WS 路径均验。 |
| 旧服务重分配 prompt_id 并丢回执、按单任务取消可能调用全局 interrupt、部分媒体输出被漏归档 | 两笔并发丢回执可用 client_id + 预留标记各自对账；关系证据不足保留待确认。只用目标取消协议，检查不同媒体类型和指定 Range。 |

生产 Studio HTML 用真实 Chromium 测，不直接访问 Comfy；测试宿主通过 MCP Apps 转发至真实 stdio 服务，Comfy 使用回环 HTTP/WS 替身。官方 CLI 用于包严格校验；隔离 profile 内用 PowerShell 脚本测试默认/可选 Sidecar 与受管安装升级回退。不是用户 Windows、真实模型 GPU 或登录后 Antigravity 会话。最终封包的具体结果、文件 SHA-256 及 Git tree 见随包单独交付的《0.2.1 复核与交付报告》；ZIP 内另有逐文件 SHA256SUMS。

## 如何复跑

1. 使用 Node.js ≥22.15 的干净目录 `npm ci && npm run typecheck && npm run build`，然后 `node scripts/package.mjs`。要重复旧包清单，提供两个原始安装/源码 ZIP 给 `scripts/verify/prior-releases.mjs`。
2. 对**安装 ZIP**运行 `agy plugin validate release/agy-comfyui-0.2.1.zip --strict --json`；解开此 ZIP，设置 `AGY_BUNDLE_DIR` 与 `AGY_TEST_PLUGIN_ROOT` 指向其根目录。测试 runner 在**源码目录**执行，部分底层单测使用本次构建的同版本测试模块。
3. 跨版本项：`AGY_RELEASE_010`、`AGY_RELEASE_011` 分别指向两套真实历史安装 ZIP 的解压目录；`AGY_PREVIOUS_BUNDLE` 指向 0.1.0。`AGY_TEST_PREVIOUS_ZIP`、`AGY_TEST_PREVIOUS_011_ZIP`、`AGY_TEST_PREVIOUS_020_ZIP` 与 `AGY_TEST_RELEASE_ZIP` 分别指向受验证的三个原安装 ZIP 和本次 ZIP。`AGY_TEST_UPSTREAM_DIR` 指向 95fe7f6 原仓库。
4. `AGY_TEST_CLI` / `AGY_CLI` 指向官方 agy，`AGY_REQUIRE_CLI=1`；`AGY_TEST_PWSH` 指向 PowerShell，`AGY_CHROMIUM` 指向可执行浏览器。在隔离 profile 设置 `AGY_COMFYUI_NO_POINTER=1`，运行 `node scripts/test.mjs`。若缺少外部原件或工具，一部分测试可显示跳过，不应当作整套通过。不要指向自己的生产资料。

---

# 0.2.0 实际测试记录

**结论**：在 Linux 上，使用官方 Antigravity CLI、真实的 Node 进程/MCP SDK、Chromium 和回环 HTTP/WebSocket ComfyUI 替身验证了 GitHub 原有的单一 Studio、统一工具与旧数据升级链。开发机没有用户的 Windows Desktop、模型、GPU 或登录状态；不把这些替身换算成真实出图、宿主唤醒或真实设备延迟。

## 已执行

| 项目 | 结果与方法 |
|---|---|
| 类型、依赖、发行 | npm 锁文件；TypeScript 检查、自包含 esbuild 构建、压缩包内逐文件 SHA-256；两个历史安装版的运行文件和其源码包内对应文件一致。 |
| 项目全量 | **129/129**，0 失败、0 跳过。包括原 GitHub 套件、移植的旧版回归及合并专属用例。使用 Node 24.22.3、归属脚本覆盖 105 个包/版本（含打包器），SDK stdio、WS、mock ComfyUI、Playwright Chromium 158、官方 agy 1.5.27 和 Linux PowerShell。 |
| 最低 Node 版本 | Node **22.15.0** 对合并入口、三方工作流迁移和隔离协议回归额外运行 **9/9**。 |
| 官方插件格式 | 分别对目录和安装 ZIP 运行 `agy plugin validate --strict`，无 findings；1 个 MCP、1 个 Sidecar 定义、1 组 Hook 组件文件、1 个 Skill、1 个规则组件。校验不等于启动，也不等于替用户安装。 |
| 单服务的整合 | SDK 读取发行配置启动唯一 MCP；实际 tools/list、resources/list 和入口元数据见 [MCP-INVENTORY.json](docs/MCP-INVENTORY.json)。全屏与侧栏均打开相同 studio.html，另只有 inline-card.html。普通 API 对同一幂等键只提交一次；恢复旧键后同一列表展示旧和新记录，不扫描其他人的库。 |
| 消息、界面和媒体 | 在真实 Chromium 的沙箱 iframe 中运行 GitHub Studio、监听实际 stdio 和 WebSocket。针对旧纪录恢复、同屏新旧列表、18/28 节点采样进度、固定预览、结果 PNG 解码、设备级确认/撤销、任务卡归属与未确认状态做回归。旧独立工作室页面已删除，没有把其历史浏览器测试计作本版实际通过项。 |
| 运行与权限 | 多进程写入/任务去重、断线恢复、重连前后乱序事件、早到终态与迟到历史、并发任务预览归属、错误/中断/待确认提交、跨域目录禁止、8 MiB 音频跨代理传输、主进程交接及正常关闭。 |
| 通知链路 | 在临时 profile 和测试 agentapi 上验原会话绑定/新会话选项、旧绑定及过期回执拒绝、撤销、完成前后崩溃与不重复投递。**未向真实用户或模型发通知**。 |
| 两个已交付版本 | 分别启动原 0.1.0 和 0.1.1 可执行包写入工作流、备注和未结束任务；新服务从原键和任务 ID 恢复，验终态/结果，POST 仍为 1。两个方向混用版本均拒绝操作；停止老协调进程后可以接管。 |
| 安装与升级 | 在新临时 profile 用官方 CLI、PowerShell 入口执行两条旧版本→新包→旧版本回退；校验已有插件、原数据、其他配置不被改写。不接管未受管的 GitHub 同名安装。默认/带 Sidecar 两种安装选项均验证；无用户机器持久化。 |

## 时延：不要把协议测试读成 GPU 基准

针对已封存的运行文件，全套并行回归的一次观察是 **WS 采样→DOM 17 ms、执行完成→DOM 32 ms**，采样→MCP 通知约 1.22 ms、完成→工具返回约 3.63 ms。三次串行 UI 复验分别是采样 26/23/20 ms、完成 40/36/17 ms。开发中曾在负载下看到 2.38 秒的采样显示延迟，修正切换后的旧订阅未撤销与请求退避后重新测量；不能外推到所有负载。空闲探针（已连接一个回环 mock，但没有作业）5 秒内进程 CPU 约 0.01 秒、RSS 约 75.5 MiB、对受监控 mock 的额外 HTTP 请求 0。这些是本机观察值，不是 SLA、Windows、电量或长期负载数据。实时进度来自 WS；与宿主交互、重连及状态对账可以使用 HTTP/事件等待。

## 独立复核所发现并关闭的缺陷

- 先取队列、后收到 7/10 的 WS 步数，最后到达的旧排队快照曾把状态写回排队。按作业版本防止倒退，其他未变化作业仍可恢复。
- 已结束但历史约 2.65 秒才落盘时，过去会一直显示运行。现代 success 与旧 executing(null) 两种信号现在均针对同一任务退避确认；没有历史证据不伪造完成。
- 仓库宿主配置存在但调用中缺少可归属身份时，之前可让相同意图产生两条不可找回的生成请求。现在调用在任何 POST 前拒绝；受信根会话/有效视图凭据下同键只提交一次，根会话缺失的面板也可显式保管恢复码。
- 普通新图最初绕过旧实现的云节点检查。现在以本机实时节点描述验证；已声明云节点不受自定义白名单豁免，拒绝时不上传输入、不提交。新本地媒体走已授权目录及设备返回的确切文件名。
- 旧工作室和新界面身份的确认分别验证；不因重开视图交出其他旧库。独立核对官方格式、真实早期包的旧库及统一界面，不把结果吹成“全系统零缺陷”。

## 如何复验

```bash
npm ci
npm run typecheck
npm run build
node scripts/test.mjs
npm run package
agy plugin validate release/agy-comfyui-0.2.0.zip --strict --json
```

要**重跑全部条件用例而不是跳过**，另提供本机可用的 Chromium 路径 `AGY_CHROMIUM`，官方 CLI 路径 `AGY_TEST_CLI` / `AGY_CLI`，PowerShell 可执行 `AGY_TEST_PWSH`，`AGY_TEST_UPSTREAM_DIR` 指向未改的上游基线；`AGY_TEST_PREVIOUS_ZIP` / `AGY_TEST_PREVIOUS_011_ZIP` 指向两份原安装 ZIP；`AGY_PREVIOUS_BUNDLE` / `AGY_RELEASE_010` 指向已解压 0.1.0，`AGY_RELEASE_011` 指向已解压 0.1.1；`AGY_TEST_RELEASE_ZIP` 为新 ZIP。对已解压的最终包，可设置 `AGY_BUNDLE_DIR`（stdio 回归）及 `AGY_TEST_PLUGIN_ROOT`（浏览器端到端）。包内自校验是完整性清单，不是签名。

## 仍需本机验收

在 Windows 的实际 Antigravity App 中：检查侧栏/全屏/内联卡；运行色卡后运行一个本机已有模型的任务；观察进度并取回真实输出；按需启用 Sidecar 并验证正确会话收件。必须区分“本地任务完成”“投递命令返回”“宿主接受消息”和“模型成功继续执行”。真实 Windows ACL/联接、各种自定义节点、特殊模型与硬件、长时断电/高压场景未完全覆盖。

## 第四轮：执行前证据

基于 `0fdc3a8` 上的第三轮审查改动继续，非官方发行。Node 24.22.3 + 无头 Chromium 158.0.8127.0，`npm run verify` 共 **309 项：299 通过、0 失败、10 条件跳过**。类型检查、结构校验、ZIP 打包和独立解包后 MCP 握手均通过。外部条件仍为旧正式包、清洁上游对照安装目录及官方 agy CLI；未连接 Windows/真实 GPU。完整重跑使用 `AGY_CHROMIUM=/你的/可执行文件 npm run verify`，再运行 `node scripts/verify/packages.mjs`。

本轮新增证据：stdio `tests/mcp-execution-plan.test.mjs` 断言验证不发 POST、裁剪计划可以和后续真实传给模拟 ComfyUI 的图核对；`tests/ui-validation-readback.test.mjs` 通过 Chromium 核对参数/分支与缺失目标；`tests/workflow-conditioning-review-r4.test.mjs` 覆盖三个核心条件变换；原生 `tests/native-client-review.test.mjs` 验证并发核对只合并一次强查询。`tests/scoped/review/submission-media-reliability.test.mjs` 覆盖兼容执行预留前、预留后/派发前、派发后中止的三种边界。不将模拟服务或宿主标为实机。

## 第五轮：提交后证据

承接第四轮同一基线。Node 24.22.3 + Chromium 158.0.8127.0：`npm run verify` 共 **318 项：308 通过、0 失败、10 条件跳过**。最低支持版本 Node 22 也运行整套测试（未指定 Chromium）：**318 项，281 通过、0 失败、37 条件跳过**。后者比前者多跳过 27 个浏览器用例。两种 ZIP 都通过清单/校验和、源码与运行文件一致性及各自独立解包后的 stdio 握手。

- **任务队列与恢复**：管理批次首项无媒体也能在清理→重启后留存终态；证据写入失败临时保留精简记录。覆盖工作流切换端点、WS 断开、已取号但未确认、暂停但只剩在途项等状态；只读查询不提交。
- **MCP 与 SDK**：本轮打包产物的真实 stdio 入口，通过模拟 ComfyUI HTTP/WS 验证多项提交按原序区分 accepted/rejected/unconfirmed/reservation_only，记录清理后不捏造证据；不会再次 POST。兼容项目单节点 4/4 时整个任务不报 100%，随后发生 SaveImage 错误也能读到失败状态。
- **Studio**：Chromium 检查九种批次状态的文案和可用操作，包括阻塞项的精确回读和证据不足时不提供重试；完整浏览器→stdio→模拟 ComfyUI 流程确认 18/28 只是节点步数而非全图 64%。
- **本轮没有验证**：Windows Antigravity 实际宿主、官方 agy CLI、旧正式包与上游安装实物、真实 GPU/自定义模型推理。模拟 HTTP/WS 并不等于可在任意 ComfyUI 安装上执行。

## 第六轮：整批预演与控制回执

在快照 `b6fc61e` 上继续。Node 24.22.3、Chromium 158.0.8127.0：类型检查、构建通过，`AGY_CHROMIUM=/实际路径 node scripts/test.mjs` 共 **342 项，332 通过、0 失败、10 条件跳过**。Node 22.15.0 单独重跑本轮 20 项非浏览器核心用例：**20/20**。两种 ZIP 使用 `node scripts/verify/packages.mjs` 核对文件哈希、运行时一致及独立解包握手。

- `tests/mcp-batch-plan-r6.test.mjs`：通过打包后的 stdio 和 HTTP 替身验证后项选错时零预留、零上传、零入队；选对时实际入队图与预演语义一致；设备重命名的上传文件会用于每项。
- `tests/workflow-r6-seed-ranges.test.mjs`、`tests/ui-plan-r6.test.mjs`：精确的大 Seed 上限、窄范围、零值、离线未验证；真实 Chromium 的预演、运行与逐项证据一致。Studio/内联卡不将错误或设备写入确认当成取消成功。
- `tests/jobs-receipt-r6.test.mjs` 和 `tests/integration-control-merge.test.mjs`：确认写入后回读失败、传输结果不明、定向取消、避免旧状态覆盖新终态；清队列或取消不因回执不明而重发。
- `tests/scoped/review/r6-notice-handoff.test.mjs`：真实回环 Broker 中止尚未交付的认领，无第二次生成。官方 CLI、旧安装包、原生 Windows 宿主和 GPU 的实物验证仍未替代。

## 第七轮：已审核版本与参数发现

同一双轮包的基线是 `b6fc61e`，第六轮留有独立验收截点。Node 24.22.3 + Chromium 158.0.8127.0 整套 **364 项：354 通过、0 失败、10 条件跳过**。最低支持版本 Node 22.15.0 未提供浏览器路径，另整套 **364 项：320 通过、0 失败、44 条件跳过**。检查内容包括 `npm run typecheck`、`npm run build`、`node scripts/test.mjs`、`npm run package`、独立解包校验和及 stdio 握手。

- `tests/mcp-revision-r7.test.mjs`：两个 MCP 进程共享临时资料。一个验图，另一个先更新版本时，第一个不会发出首个 `/prompt`。已派发的旧键在模板编辑/删除后仍找回同一记录；首项已派发时，后续各项使用原来冻结的图。上传期间改版时，保留预留与条件上传标志，不将已有媒体副作用说成「什么都没发生」。
- `tests/store-revision-r7.test.mjs`：同毫秒、回拨和删除后再建均不能让旧版本误匹配。托管批次首次保存时在实际锁内做最后检查，已有批次重放不用新模板覆盖旧计划。
- `tests/workflow-r7-parameter-page.test.mjs`、`tests/integration-control-merge.test.mjs`：600 个选择项只读取请求的窗口；stdio 读取含 610 项的设备目录时，能准确分页拿到第 504、505 个。未请求选项时不查设备节点目录，结果不含原图、当前值和作者备注。
- `tests/ui-revision-r7.test.mjs`、`tests/scoped/review/r7-legacy-metadata.test.mjs`：Chromium 验证过期、缺少匹配回显、确认阶段改版均不自动运行新版，已有键还能只读找回；真实 MCP stdio 的旧工作区拒绝不支持的版本条件/参数页，而原有显式旧流程仍可运行。

以上浏览器连接真实插件页面，ComfyUI 和宿主调用仍用本地协议替身；十个外部条件跳过依旧是官方 agy CLI、上游安装目录和历史正式安装产物。没有将其记作真实 Windows、硬件、节点包或已发布版本上的推理测试。
