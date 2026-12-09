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
