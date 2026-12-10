# 第四十四轮：从任务目录的过期页到真实媒体和宿主安装

系列第 30 轮从干净提交 `081afc3c2edec4f70d0a4f0e46c8d3946a8bc879` 开始。按 Git 跟踪路径盘点 510 项：112 项 src、315 项 tests（267 个自动测试文件，36 个 real 程序或配套文件）、25 项 scripts、7 项 dist、19 项 docs、6 项 examples 和 26 项其余清单、入口与工程文件。按实际控制流分为五个独立代码工作区，另查配置/安装/更新/发布；数字只是清点范围，不表示逐行、每个设备或每个旧版组合都已验证。

| 入口/对应源码 | 本轮如何验证以及证据边界 |
| --- | --- |
| MCP stdio：`src/mcp/{server,tools,scoped-registry,scoped-calls,call-scope,catalog-page,submission-readback,ui-bridge}`、`src/merged/{context,projection,submissions,receipts}` 与 `src/store/store.ts` | 基线第一页后，另一个任务变成 completed，再按相同 offset 读会重复第一页的 ID。新测试检查当前会话/状态范围、已关联旧库/直接旧协议、插入/状态移动、隐藏作业的某个输出、外部索引不可读再恢复。只有可核对的成员与排序才签发续页标记；读取本身不提交。真实 CPU 连续生成三个 PNG；第二项之后可以固定续读第一项，第三次完成后旧标记不再返回任何任务行。 |
| 工作流/图：`src/workflows/{graph,convert,analyze,conditioning,connection-view,input-schema,outputs,params,parameter-page,saved-defaults,seed,node-dependencies,edge-draft,transfer,skillpack,reference-name}`、`src/scoped/library/{graph,index}`、MCP 导入/验证/运行及 examples | 从 stock Frontend 1.61.13 的 Chromium 实际导出缩减样本，而非仅靠猜测控件个数：SaveVideo 在嵌套 H.264/re-encode/CRF 后还有独立旧 codec，SaveAudioAdvanced 有 format.quality。基线离线转换回归三例均失败。用相同画布分别离线和已连接导入后，保存的 API 图一致；连接后做锁定版本和设备的预检，没有新增历史。仅在两个显式 run 后从设备历史核对 CRF 22、根 codec:auto、MP3 320k，/view 回读 MP4/MP3 签名。另运行示例 01、04、05 的 PNG、WebM、FLAC；02/03 无模型/所需输入时正确拒绝，未测试扩散或第三方节点。 |
| 原生队列/任务：`src/comfyui/{client,ws-monitor,queue-evidence,queue-readback}`、`src/jobs/{job-manager,managed-batches,batch-terminal}`、`src/shared/terminal-evidence.ts`；对照 `src/scoped/engine/{index,store,transport}` | 真实 CPU 的 start/当前节点后，回环代理遮住终止帧和一次精确历史读取、送旧 pending 行：旧包误报该行是“观察到排队”；新包保留正在运行的节点，恢复历史后归档 47×51 PNG，仅有一次 POST /prompt。全量回归还暴露出一个并发分支：读取等待期间另一进程把进度更新到 67%，拒绝旧 pending 行也要刷新本地记录，否则响应仍会丢掉 67%。现同时核对任务修订，分别给出已被新快照取代与重复旧 pending 两种原因。取消与清队列的遗留记录分支另用定向协议替身验证，没有把读不到终态变成“已取消”。另回归 batch 派发、撤回、恢复及确认丢失，不宣称 CPU 小图证明 GPU 中断。 |
| Sidecar 和兼容：`src/sidecar/main.ts`、`sidecars/comfyui-watcher/sidecar.json`、`src/hooks/main.ts`、`src/scoped/{configure,hook,service/{broker,gate,watcher,agent-api,runtime,operator,classic-route}}` | 两个原版反例让 /queue 或 /history/ID 只送半个响应：停止监视后连接仍挂着。新包停止后释放读取；同端点重启仍能找回同一任务和正确 PNG，不重投。独立 stock CPU 在同一 WS 上生成两张 64×64 PNG，代理丢掉第一个任务的两个结束信号，原任务经精确历史找回，归档与设备文件逐字节一致。跟踪的是 Node Sidecar；Python 在这里是真实 ComfyUI 后端。通知关闭；通知协议、旧协调器接管/取消用测试替身，不是宿主投递。 |
| Studio/内联卡：`src/ui/{studio,rpc,inline-card,studio-modal,media,device-queue,job-readback,submission-recovery,workflow-editor}`、两个发布 HTML、`comfyui_ui_settings_action` | Chromium 的受控 MCP Apps iframe 堵住 RPC 后做 Settings→其他页→Settings：旧版发了两次未固定端点的重连；新版只发这次访问的点击。另构造可信回执但后续设置快照矛盾的情形，旧版声称保存并清稿，新版提示未核实。真实 CPU + 打包 stdio + Chromium 中重连原 URL、保存超时 124 并读回，两个作业最终只送出与所选设备 PNG 相同的字节到测试宿主。不是 AGY 聊天服务已收消息。 |
| 配置、安装、发行及文档：`src/config/{updater,paths,bundle-update,bundle-checksums,managed-backup}`；`Install.ps1`/`Uninstall.ps1`、`scripts/{install,uninstall}.*`、`scripts/windows/{manage,verify-runtime,host-proof,smoke,release-paths}`、`scripts/{git-checkout-env,package-snapshot,build,test,package,validate-plugin}`、`scripts/verify/*`、CI、plugin/mcp/hooks 清单、rules/skills、examples 和 docs | 真实独立 Git 仓库中先 `git bisect start`（工作树干净），旧 configure 的已固定升级实际快进了 HEAD。修复后在远端查询或 fetch 之前拒绝，保留原 HEAD；手工结束二分后同一升级正常成功。另用真实打包 stdio 回传 bisect 状态给 Chromium 设置页，能看到阻断原因而没有可点击的升级授权，测试端仅收到两次只读元数据查询。另一个 linked worktree 不受影响；无文件差异的待提交 merge 同样被识别并保留 MERGE_HEAD。Windows 工作流增加此专项，但本地路径测试仍是 Linux；上一轮 Windows 短名/目录身份修复也只在发布后以实际 Windows 作业作证。核对严格安装、独立包、回退及程序入口，不把正式 CLI 的发现当作一次已登录宿主工具调用。 |


**正式 CLI 与独立的执行证明分开。** 解开安装 ZIP，在全新的 Linux 用户目录用随包管理器作默认安装；AGY 1.5.28 的 `plugin list --json` 列出启用的插件、唯一 `comfyui` MCP、`AGENTS.md`、`comfyui-studio` 和 `comfyui-events`，安装收据完整。核对所装七个发布文件与 ZIP 相同。从这个安装目录**直接**启动 stdio，驱动隔离的 stock ComfyUI 0.48.0 CPU，而不是从 AGY 调工具。默认卸载后再次检查没有该项；另按 opt-in 安装 Sidecar 定义并读回、卸载，不推断宿主已启用监视。没有登录或发起 AGY 回合；没有 Windows Desktop、GPU 或真实通知送达的验证。

**双 Node 与交付。** 两个独立检出分别用 Node 22.15.0、24.22.3 执行完整 `npm run verify`；每条线 1116 个测试，1107 通过，0 失败、0 取消，9 个按条件跳过。含 Chromium、正式 AGY CLI 和隔离 CPU；跳过为 Windows 专用短名 API（1 项）及缺少经核对的原版旧发行包/旧协调器（8 项），未拿同名资源充数。修正一个旧浏览器用例：重连失败的替身现在提供目标 URL 并检查请求固定了它；只有 connected 标志而无地址时，单独验证按钮不可用且不发请求。通过类型/构建、官方严格校验、两种 ZIP 各自解包握手与清单校验，源码 ZIP 用两条 Node 线重建、逐字节比对全部 7 个发布文件；仍为 45 个 MCP 工具、2 项 UI 资源。本轮是本地提交，不推送、不打标签、不创建 Release。

# 第四十三轮：从跨页输出到端点确认

系列第 29 轮从干净基线 `1e5363c9298353be7ecbf698164a1e4476587c58` 出发。Git 跟踪 501 项：`src/` 110、`tests/` 308（262 个自动测试文件、34 个实机程序或配套夹具）、`scripts/` 25、`dist/` 7、`docs/` 19、`examples/` 6、其他 26。按入口分区独立复审与合并；下列是实际走过的场景，不把盘点数或整套通过当作逐行覆盖率。

| 路径与入口 | 基线问题、复核证据及范围 |
| --- | --- |
| **MCP / AI 控制**：`src/mcp/{server,tools,scoped-registry,scoped-calls,catalog-page,call-scope,submission-readback,retry-source,ui-bridge}`、工作流/设备目录、`src/merged/{context,projection,receipts,submissions,legacy-media}`、`scoped/service/runtime.ts` | 基线干净启动后按 offset 跨页，若首项被确认隐藏，下一页会跳过原第二项。新 `outputRevision` 核对同一已授权视图、筛选、已链接工作室及两端索引的可见成员/顺序；同筛选真续页可跨原生/旧记录，新插入、隐藏、换视图、换查询或新服务进程不能悄悄接续。过期不返回行或内联图片。直接指定旧会话键不冒充统一游标。无游标的旧调用仍可只读；该版本不是文件内容哈希或新的授权。 |
| **工作流、参数和图**：`src/workflows/{graph,convert,analyze,conditioning,outputs,connection-view,edge-draft,node-dependencies,input-schema,parameter-page,params,saved-defaults,seed,skillpack,transfer,reference-name}`、`src/scoped/library/{graph,index}`，示例及配套 tests | 基线对通配 Reroute 只按物理线缓存，EmptyImage 宽错接另一条 STRING 线。现在透传消费插口的类型，以线和需求共同区分路由；检查真虚拟环、嵌套默认值、端口归属、分支条件、输出闭包、节点/范围、精确种子与 preset 引用。工作量有上界，越界拒绝，不臆造路径。真实设备执行的节点全为 stock；画布中的旁路节点为测试形状，不代表已逐个验证第三方节点包。 |
| **原生传输、队列与后台任务**：`src/comfyui/{client,discovery,queue-readback,ws-monitor,system-stats}`、`src/jobs/*`、`src/{store,shared}`、`src/scoped/engine/{index,transport,store}` | 增加 17 个原生与 Broker HTTP 场景，基线 11 个失败。目标取消须完整最终 200 回复，兼容删除须 200/204 且为空或空对象；非最终、部分或 HTML 队列/历史不再证明消失。排队任务和已运行任务不相互代替。不加全局中断或轮询。另验 WS 所有者、异步队列清空后的精确历史、暂停/恢复的批次、归档中断与重连；协议夹具覆盖代理异常，不等于真实设备会正常返回这些异常。 |
| **Sidecar、Hook 与旧工作室**：`src/{sidecar,hooks}/main.ts`、`src/scoped/{contracts,configure,hook,service/{broker,watcher,runtime,agent-api,gate,operator,classic-route,common}}`、两项启动清单 | 有另一进程保持写锁时，基线请求撤回超过 600ms 仍等待；改为撤回单个调用，保留共享选举，关闭 broker 则中止其探测。核对阻塞的 ping 正文、剩余调用方可继续、描述文件及其他进程锁不变。打包的 Sidecar 独立连上 stock CPU 的 WS，持锁期间 SIGTERM 正常退出，心跳标记停止、设备历史仍为空；不等于 AGY 打开了后台偏好或通知已送达。 |
| **Studio 和任务卡**：`src/ui/{studio,studio-modal,inline-card,rpc,job-tools,job-readback,media,archive-thumbnails,workflow-editor,workflow-skill-editor,batch-readback,workflow-readback,file-picker,device-queue,submission-recovery}`，两项发布 HTML | 受控 Chromium 宿主在附件回执未返回前切到第二个作业：基线还会发送第一个作业的图像。修后预览、待取字节及待发动作绑定具体详情/归档视图，重新打开新图才可添加。另测导入、队列/批次操作确认、工作流版本、缩略图与资源预算。真实原生 CPU 的两个独立作业返回不同 PNG；经生产 stdio 读到 Studio，由测试宿主切换，新图只附加一次且与第二份落盘文件逐字节相符。 |
| **配置、安装与发行**：`src/config/{updater,paths,bundle-update,bundle-checksums,managed-backup}`、PS/CMD 启动器、`scripts/windows/{manage,verify-runtime,host-proof,smoke,release-paths}`、`scripts/{git-checkout-env,build,test,package,package-snapshot,validate-plugin}`、`scripts/verify/*`、CI、README、Windows 指南、规则与技能 | 在独立普通仓库给 README 标记 assume-unchanged 并写入测试注记：基线真实打包把新字节纳入安装 ZIP，却仍写同一 SHA / dirty:false。修后两种索引标志均拒绝这种来源，不改索引、不替换上次两份 ZIP；取消标志后可正常检出实际改动。CLI 检查给出“工作区不可确证”，更新拒绝且零网络请求。另验外层 Git 环境、linked worktree、PowerShell/Node 管理入口、包清单和运行文件回读。Windows 文档给出的 PowerShell 5.1、NTFS 及 Desktop 图形流程仍需 Windows 复验。 |

**Windows CI 回归。** [前次推送的 Windows 任务](https://github.com/zhu748/agy-comfyui/actions/runs/48565839954/job/149220218975) 的五个失败测试落在包内容、来源与 Git 升级预检，均报 `Cannot confirm Git checkout root`。日志没有那两条被比较的路径，不能断言 runner 上一定用了某个短名。独立本地对照保留同一真实目录的两种拼写，基线因只比路径字符串而拒绝；现在卷号和文件号均可用时以两者（BigInt）为准，不同物理目录仍拒绝。缺身份时退回操作系统原生解析出的完全相同路径，不自行忽略大小写。复跑五个受影响的测试文件及额外身份用例：两条 Linux Node 线均 14 通过；保留了真正的 Windows `cmd.exe` 短名入口测试，等待 Windows CI。两者不可混作 Windows 复跑已通过。

**上传与导入的字节边界。** 原来 Studio 媒体选择器放行 24 MiB，原生工具先解码再判断 48 MiB，但 stdio 的整条 JSON 请求只有 16 MiB，兼容上传最多 8 MiB 原文件。现在先按实际目标判断：原生 11 MiB、旧工作室 8 MiB；跨越边界的最后一个字节即使带来相同 base64 长度，也会被准确拒绝。两条线通过浏览器 File 与 stdio 到本地设备替身验证：正好到边界各发一条 POST，大一字节均未发送。不是在正式 AGY 聊天内上传，也不限制另一个已授权本地文件路径入口。另测工作流导入：12 MiB ZIP 不读取文件就可判明编码后过大，8 MiB 的换行加有效 JSON 因外层 JSON 转义也超限；两者都不送入桥，随后选取正常 JSON 仍能保存。插件为宿主元数据保留余量；不能保证任意宿主有同样上限。

**真实服务与安装分开取证。** 在隔离 HOME 从安装 ZIP 调正式 Linux AGY CLI 1.5.28 的 install/list/inspect/uninstall；确认唯一启用项、`comfyui` MCP、`comfyui-events` Hook、`AGENTS.md` 规则、`comfyui-studio` 技能，文件收据 verified，宿主登记 recognized。默认不带 Sidecar 定义，单独用 `--with-sidecar` 安装也核对定义；卸载后两次查列表均无插件。全程未登录或让 AGY 调用工具。设备半程从**实际安装目录**独立启动 stdio，对 stock ComfyUI 0.48.0 CPU（禁用自定义节点、API 节点）核对：

- 单条 prompt → 三张 64×48 PNG。固定游标续页，隐藏第一项后旧游标无元数据/图片，重新列出两项；原设备的 PNG 未删除，历史只有一次提交，队列为空。
- 共享通配旁路只提交一次，设备历史保留两条正确的类型化连线，48×20 PNG 与 `r29/typed` 文本均相符。独立运行五个示例：01、04、05 分别返回 PNG/WebM/FLAC；02、03 在设备缺 checkpoint 时于发送前拒绝，不能算推理成功。
- 两次定向取消分别经 stock /api/jobs 与同一设备的旧 /queue，均只取消一项排队任务；旧模式只模拟了目标取消接口 404，未用全局中断，未在真机上中断一个运行中的重任务。另验原生异步任务一个 WS、一次提交、两次定向历史查找，归档 57×43 PNG。
- 从已装插件继续验嵌套图、先产生 PNG 后失败、图库/设备目录读取、只读 preflight 与真正执行的区别。上述数据不证明 Windows Desktop、GPU/模型推理、正式聊天消息或通知投递。

**支持环境和发行。** 两个隔离检出分别在 Node 22.15.0、24.22.3 上运行 `npm run verify`（真实回环 CPU、Chromium 158.0.8127.0、正式 Linux CLI）。每条线 1102 项，1093 通过、0 失败、0 取消、9 项按条件跳过（1 项仅在 Windows 上调用短名 API，其余 8 项缺少可核验的原版 0.1.0/0.1.1/0.2.0 发行包或对应旧协调器），没有拿同号的其他文件代替。通过类型、构建、双 ZIP 成员/校验和/来源、两个解压产品各自的 MCP 握手，以及从源码 ZIP 在两条 Node 线上重建、逐字节对比 7 个发布文件。工具清单仍为 45 项、2 项 UI 资源。仅本地提交，无推送、标签或 Release。

# 第四十二轮：从最后一项的回执到独立设备的文本输出

本系列第 28 轮，从干净检出 `0f0d4805e0de16a6d51b6a3f74add00361e2aafe` 开始。以 Git 跟踪清单划分 496 项：`src/` 110、`tests/` 305（260 个自动测试文件、33 个实机程序或配套夹具）、`scripts/` 23、生成的 `dist/` 7、`docs/` 19、`examples/` 6、其他 26。按以下入口划分独立工作区，拿基线与修复后的行为对照；清单不是行覆盖率，整套通过也不代替下面的场景证据。

| 分区及检查路径 | 对照、结果与限制 |
| --- | --- |
| **MCP/代理控制。** `src/mcp/{server,tools,scoped-registry,scoped-calls,submission-readback,retry-source,queue-attach-receipt,call-scope}`、工作流/节点/模型目录和 UI bridge；`src/merged/{context,guarded-ui,projection,receipts,submissions}` | 基线在最后一项拒绝或丢确认时没有中断回执；另一反例中，原生与兼容入口同键交错，双方均先读到“未提交”，两台协议夹具各收一条 POST。修复后首/中/末失败逐项保留结果；同进程及两个独立 stdio 进程在已关联同一视图时，竞争请求返回未发送，原提交仍可找回。另测旧批次派生键、不同键和无键的独立操作、已完成重试的精确拒绝，以及原生重放。租约只覆盖共享数据根上的相关键：不承诺跨机器、跨用户或绕过统一入口的旧调用有全局幂等性，也不能撤回一个已发出的 POST。见 `fresh21-mcp-batch-admission`、`fresh17-mcp-lookup-and-legacy-retry`。 |
| **图与工作流。** `src/workflows/{graph,convert,analyze,input-schema,conditioning,params,outputs,connection-view,saved-defaults,seed,edge-draft,transfer,skillpack}`、`src/scoped/library` 及两条节点准入路径、参数分页与五张示例 | 基线拒绝内置 PreviewAny 在画布留下的三个空显示值。现在只接受已知空占位，不遗漏非空配置；正向证明还要求设备声明的确切内置模块。检查命名连线、输出裁剪、子图插口、条件分支、节点许可、动态编码器范围与文本保留。以同一设备节点目录试转环境内 116 张蓝图，由 68 到 72 张通过**转换**；这不是 72 张运行成功。Stable Audio 蓝图后续的前端 CustomCombo 仍未支持，不推测其配置。 |
| **原生传输、队列、任务和存储。** `src/comfyui/{client,discovery,queue-readback,ws-monitor,system-stats}`、`src/jobs/*`、`src/store/store.ts`、`src/shared/*` | stdio 对照故意令 /queue 回读晚于新终态：基线在同一答复里给“作业失败”和“设备排队”的当前证据。修后，无需更改的快照也验记录修订号；需要更新的快照若条件写失败，回执标为不确定，未取消或补发。另验独立的真机忙→空恢复：Sidecar 与 stock CPU 保持一个 WS、发一条 prompt、定向读取两次历史，未轮询 /queue，归档 57×43 PNG。前者是受控竞态，不是未经控制的实机网络。 |
| **Sidecar、旧工作室及 Hook。** `src/{hooks,sidecar}/main.ts`、`src/scoped/{contracts,configure,hook,engine/*,service/*}`、`hooks.json` 和 Sidecar 清单 | 基线在首个同端点握手中撤回唯一调用后，空闲工作室仍保有待接纳的连接。现按调用者记录参与者，最后一个撤回时关闭未获欢迎的握手；保留并行等待者与已有作业恢复。测试含双客户端 stdio、协调器移交、端点撤回、真实 Sidecar 在 POST 前停机和重启后两项独立派发、原包字节与两个 64×64 归档匹配。核对通知许可、队列和本地桩，不把它当作实际宿主送达。 |
| **Studio、任务卡。** `src/ui/{studio,inline-card,studio-modal,rpc,job-tools,device-queue,media,archive-thumbnails,workflow-editor,workflow-skill-editor,submission-recovery}` 及各类回读、语言、样式 | Chromium 撑满 3 个 RPC 名额，分别先点保存再离页、先确认推送再切模板 A→B→A：基线把两次旧写入都发给宿主代理，修后均未派发，新确认仍可用且推送在途不能重复。另用真实打包 Studio HTML、测试宿主中继和独立 MCP 连接 stock CPU：显式推送只写一次 `R28_CPU_Studio.json`（设备 UserData 列表与磁盘核实），一次校验、一次执行，界面完成且 PNG 落盘。不是 AGY 桌面渲染。 |
| **安装、升级、发行与说明。** `src/config/{paths,updater,bundle-update,bundle-checksums,managed-backup}`、PS/CMD 安装/卸载、`scripts/{windows,verify}/*`、build/package/snapshot/test/validate、仓库 CI、manifest、规则、技能与文档 | 基线在外层 Git 提供另一组仓库环境时，把别的 HEAD 报给配置 CLI；关联工作树打包也因此不能核实来源。修后只使用指定检出，普通和关联工作树均核对；被 `status.showUntrackedFiles=no` 隐藏的未忽略文件仍使更新停止，两个仓库 HEAD、用户文件不变，也未 fetch。另测配置实际指向其他工作树时预先拒绝；升级收据/恢复、模型及目录设置、来源戳/清单一致性、安装和卸载另走现有门禁。没有修改 CI 的平台支持声明。 |

**独立 CPU 与正式宿主。** 在隔离 profile 用官方 Linux AGY CLI 1.5.28 从解压的安装 ZIP 安装；`plugin list --json`、`manage.mjs inspect` 及运行文件比对确认唯一启用项、MCP `comfyui`、Hook `comfyui-events`、规则 `AGENTS.md`、技能 `comfyui-studio`、收据完整且已识别；默认未安装 Sidecar 定义。安装不是设备执行的证据：另由 SDK/stdio 直接启动**已安装的 MCP**，连接 stock ComfyUI 0.48.0（CPU、禁用自定义节点、临时数据）。三项批次测试的本地转发夹具只改最后一个 prompt ID，由真实设备实际返回 200/200/400：两张 64×48 PNG、失败序号 2、未尝试 0、同键重放多发 0；另外的丢 ACK 用协议夹具，不冒充同一实机反例。文本画布导入/验证时历史未变，一次授权运行新增一个 prompt，精确连线及 Unicode 文本在设备历史与 MCP 按版本读回的块中一致。另跑 `selected-outputs.mjs` 核对嵌套图、带来源的参数、部分失败时已产生的输出和离线归档。结束后卸载，并检查正式 CLI 列表无此插件；没有登录或借 AGY 执行工具。

**升级正例。** 另设两个本地 Git 克隆，让配置 CLI 继承外层克隆的仓库、工作树和索引变量，按已检查提交升级指定的干净安装。只有指定检出快进，外层的 HEAD、工作文件未变，也未生成 FETCH_HEAD；不涉及远端 GitHub 写入。

**两条支持线与交付边界。** Node 22.15.0、24.22.3 在独立检出、隔离 profile、真实回环 CPU 和 Chromium 158.0.8127.0 上分别执行 `npm run verify`：各 1071 项，1063 通过、0 失败、0 取消、8 条件跳过。跳过项缺少可核验的原始 0.1.0/0.1.1/0.2.0 发行包或对应旧协调器；没有用同版本号的另一实现或本地重打包代替。类型检查、构建、双 ZIP 校验、按检出核对内容与来源、两种安装布局的独立 stdio 握手均通过。另从源码 ZIP 在两条 Node 线上重建 7 个运行文件并逐字节比对。仍为 45 个工具和两项 UI 资源。不能据此宣称 Windows Desktop、GPU/模型推理、登录后的 AGY 工具调用或真实通知送达通过。本轮未推送、打标签或发布 Release。

# 第四十一轮：从应用回执到两台设备上的实际输入

本系列第 27 轮，基线 `8fbe4daa8b57e8cd1db21cab413eaed2ae3fa3eb`。`git ls-files` 共 489 项：`src/` 110、`tests/` 298（其中 255 个自动测试文件、31 个独立实机脚本）、`scripts/` 23、`dist/` 7、`docs/` 19、`examples/` 6、其他 26。将入口和状态边界分工审阅，在基线副本对照，最后用整合包做宿主和独立设备验证。盘点表示分区已纳入审阅，不表示每一行、每个模型或每个平台都执行过。

| 分区和路径 | 具体检查、证据及限制 |
| --- | --- |
| MCP 与 AI 控制：`src/mcp/{server,tools,scoped-registry,call-scope,job-text-preview,submission-readback,retry-source,ui-bridge}`、目录分页、`src/merged/{context,projection,receipts,submissions}` | `tests/fresh27-mcp-job-envelope.test.mjs` 经 stdio 提交一项工作，再经同一数据根的测试写入者建立 20 份可保留的转义文本和两份带 PNG 头的图片夹具；**这不是模型生成的文本**。基线 get / wait / find / 重放 / 取消回执分别约 1,153 / 1,808 / 986 / 2,305 / 2,139 KB（十进制）；其中 find 没超过 1 MiB，但余量很小。整合修复按序列化后的回复计量，为 JSON-RPC 留余量；验证同一范围内的 ID/状态、取消和重试证据、文本续读和归档，不为读取再提单，其他范围不能读。小回复保持原结构；不是给损坏的任意本地文件或其他全部工具承诺统一上限。 |
| 工作流和图：`src/workflows/{graph,convert,analyze,input-schema,saved-defaults,params,conditioning,seed,outputs,edge-draft,connection-view,parameter-page,node-dependencies,transfer,skillpack,reference-name}`、`src/scoped/library/*`、节点策略、模型及保存目录、五份示例 | 基线把两个相冲突的画布输出都接到同一个宽 28 的内部源，另把没有实例值的 `proxyWidgets` 一律拒绝。`fresh27-workflow-subgraph-defaults` 走验证、导入、保存图读回，测试重复名称与位置回退冲突、合法扇出、不修改原图及非空代理拒绝。读取本地 stock 的 Flux.1 Dev、Flux.1 Krea Dev 和 Unsharp Mask 蓝图：直接、无覆盖的旧代理与不含展示元数据的相同画布得到一致 API 图；带非空实例值的 Video Upscale GAN x4 仍需 API 导出。这不是这些模型已推理成功。 |
| 原生设备和任务：`src/comfyui/{client,ws-monitor,queue-readback,system-stats,discovery}`、`src/jobs/{job-manager,managed-batches,batch-terminal,text-retention}`、`src/{store,shared}` | `fresh27-native-queue-drain` 只准全局忙→空触发定向读取；每次最多 4 个并发，首次精确历史为空最多延迟补读一次。覆盖迟到 ACK、错误作业归属、停止/重连、初始/重复空闲、同一进程提交未回时不抢先对账。现有队列控制、未知回执、批次持久派发、断线重连和归档检查另行运行。设备的全局队列长度不是这项作业的终态。若端点不给可归属历史或没有忙→空信号，仍需显式查询、重连等其他恢复路径；不能从这次测试推出服务端取消的原子性。 |
| Sidecar、Hook 和旧工作室：`src/{sidecar,hooks}/main.ts`、`src/scoped/{engine,service,hook,configure,contracts}`、`src/merged/{directory-policy,node-policy,legacy-media,guarded-ui}`、Watcher 定义 | 基线在启动前另一进程已停用自动发现时仍访问旧设备四条路由；停止时仍等慢探测。新测试复核新设备、HTTP 中止及未重新开 socket；真实 CPU 另验自动发现、固定正确地址且不提交任务。沿旧引擎跟踪了失联时按键取原提交、重试绑定精确父任务、按可见目录分页和读取后复核、设备握手失败保留原固定地址。旧式端点的多个独立文件范围读取不等同于带内容修订号的快照。本轮在受控通道验证通知资格/交接，不验证真实通知送达。 |
| Studio：`src/ui/{studio,inline-card,rpc,studio-modal,job-tools,job-text-output,device-queue,media,archive-thumbnails,workflow-editor,workflow-skill-editor}`、双 HTML、`tests/ui/pipeline-host.mjs` | 基线在否定/错设备回执下仍采用返回的文件名，且换机后仍允许运行原上传草稿。`tests/round26-studio-upload-intent.test.mjs` 在真正 Chromium 里覆盖错回执、访问 A→B→A、恢复/重选、排队时换机；并跟踪表单版本、预览可见性和可撤销 RPC。保留已有媒体验证/后端权限，不把手动输入文件名扩展为有来源证明的上传。没有 AGY 桌面内嵌界面或辅助技术验收。 |
| 安装/更新/发行：`src/config/{updater,paths,bundle-update,bundle-checksums,managed-backup}`，`scripts/{windows,verify}/*`、打包布局/构建、根 PS/CMD 启动器、CI、清单/规则/技能/许可证与指南 | `tests/fresh27-update-identity.test.mjs` 用真实本地 Git 仓库作备份：旧版误报 Git 安装，并可把备份提交当版本；修复后保留受管身份，确认更新在发请求前拒绝。错插件/无效版本的查询也不写外置缓存。覆盖 Git 快进、受管收据、便携更新的目录/检查和两种 ZIP 的独立启动；把新增配置回归接入 Windows CI，不把 Linux 上读脚本/用临时 home 当作 Windows 实测。 |

**宿主和设备分开验收。** 在隔离的 Linux profile 由官方 AGY CLI 1.5.28 从安装 ZIP 的管理入口安装，分别核对 `plugin list --json` 和 `manage.mjs inspect`：唯一启用项、MCP `comfyui`、Hook `comfyui-events`、规则 `AGENTS.md`、技能 `comfyui-studio`、收据完整、登记可识别；默认没有安装 Sidecar 定义。另建本地 Git 备份后由更新 CLI 确认不采用备份 HEAD、不换包，移开仅测试创建的 Git 元数据后再次核对原收据，最后卸载并查列表。没有登录，也没有通过 AGY 发起模型/工具调用。

**独立 ComfyUI 0.48.0 CPU：**

- `tests/real/fresh27-native-queue-drain.mjs`：实际设备正常执行，代理仅控制可见性（不转发任务终止帧、延后成功 POST 回执、仅第一次历史查询暂时返回空）。基线有真实输出但本地仍 queued；修复后一个连接、一次 POST、两次精确历史读取、零次整队列读取，后台归档了 57×43 PNG，无前台 wait。
- `tests/real/fresh27-workflow-subgraph-defaults.mjs`：错误子图在验证和导入阶段均被拒绝；有效画布转为两路不同的执行图，验证时不提交，一次运行后从 `/view` 取得 28×16 和 36×16 两张 PNG。分开复验随包示例：01、04、05 分别有 PNG、WebM、FLAC；02、03 缺 checkpoint 权重，预检拒绝，没有冒充推理成功。
- 另在临时设备配置中仅授权 stock 的 `PreviewAny` 节点，不改变默认信任策略。用 20 个节点各输出 8,192 个 UTF-16 单元，并用两个 SaveImage 产出 PNG；真实 CPU 上最大回包从基线重放约 2.31 MB 降到 16 KB 以内，仍可逐段取原文、按原键找回同一作业。隐藏第一张后只回第二张；设备历史仍有 22 个节点输出。没有在 AGY 内测试消息大小限制。
- Chromium 的 sandbox iframe 通过 `resources/read` 加载真正的 Studio，测试宿主仅转发至独立 stdio MCP。A 上上传并运行后解码 17×11 PNG；切到另一真实 CPU 端点 B，没有提交旧引用，重新上传后，B 的唯一新历史项使用 B 的上传名。另用 `tests/real/selected-outputs.mjs` 复核子图、输出选择、历史、局部失败后的已产出文件及断线后的归档读取。GPU/模型推理、Windows Desktop、已登录宿主助手表现、系统通知最终送达仍未测试。

**整套与交付物。** 在两个独立 Git 副本、隔离 profile 和真实回环 CPU 后端上，由 Node 22.15.0 与 Node 24.22.3 分别执行 `npm run verify`（均启用 Chromium 158.0.8127.0 和正式 CLI）：各 1057 项，1049 通过、0 失败、0 取消、8 条件跳过。跳过项要求未提供的 0.1.0/0.1.1/0.2.0 历史正式原包或相应的旧协调器；没有用重打包文件冒充。类型检查、构建、安装与源码 ZIP 的独立解包、校验和、输入与实际检出来源比对、两种布局各自的 stdio 握手均通过；CLI 安装识别与 stock 设备执行分别核对。最终从干净本地提交打包，再从源码 ZIP 在两条 Node 线上重建 7 个发布运行文件并逐字节核对。仍为 45 个工具和两份 UI 资源。未推送、打标签或发布 GitHub Release。

# 第四十轮：从外部任务的一次广播到实际可交付的产物

基线 `1e6ff89be6859cb51c1e6ec947dee4e341137a63`；`git ls-files` 478 项：`src/` 108、`tests/` 289、`scripts/` 23、`dist/` 7、`docs/` 19、`examples/` 6、其余 26 项（CI、清单、规则/技能、安装器、许可等）。先按实际入口划分范围，再在工作副本构造基线反例，最后在整合后的发行包上验证。这不是用总测试数代替源码覆盖，也不是给第三方模型或宿主出具兼容保证。

| 检查范围与入口 | 场景、结果和限制 |
| --- | --- |
| MCP/AI：`src/mcp/{server,tools,call-scope,scoped-calls,scoped-registry,system-diagnostics,ui-bridge}`、目录/续页、重试和提交收据、`src/merged/{context,projection,receipts,submissions,guarded-ui}` 和 `src/comfyui/client.ts` | 同一 MCP 会话读取两张归档，暂停第二张读取，再经公开工具确认隐藏第一张：基线仍返回第一张的元数据和字节。现在按当前可见的任务、端点和每份产物逐一核对；当前任务无法核对不复用旧快照。新测试还核对默认不取设备日志、stock 结构化条目/兼容文本、HTTP 错误、无效响应和输入/输出上限。800 KiB 预览编码后超过 1 MiB 的基线回包；现测量实际 JSON 回复，必要时降为状态/版本摘要，`get_preview` 按同一帧续读；巨量转义文本不影响进度查询。旧诊断夹具的消息和序号换为 stock 的时间戳/消息结构，保留截断、次序断言。空列表与不可读不再等价；没有扩大普通会话的日志读取权限。相关回归包含设备选择变更、工具可见性、提交键回放和旧工作室的归属。 |
| 工作流：`src/workflows/{graph,convert,input-schema,saved-defaults,analyze,conditioning,params,seed,outputs,connection-view,edge-draft,node-dependencies,parameter-page,skillpack,transfer}`、`src/scoped/library/graph.ts`、示例 01–05 | 真实 SaveVideo 声明 AV1 的 CRF 最大 63，H.264 最大 51。旧版预检拒绝而正式保存保留 60；修复后两个保存入口均拒绝越界/类型不对的活动子输入，保留版本和执行图，显式 51 成功。还核查嵌套图与虚拟连线、选定输出闭包、参数页、模型文件名、精确 Seed、预设/迁移。侧重已识别动态分支，不试图为任意第三方节点猜值或保证编码质量。 |
| 设备与任务：`src/comfyui/{client,discovery,ws-monitor,queue-readback,system-stats}`、`src/jobs/*`、`src/store/store.ts`、共享终态/文本证据 | 在附加外部任务时暂扣一份已产生的队列应答，另测扫描期间连续收到多条全局状态（队列中还有其他任务）。两种情形基线都可停在 running；现在按原连接将多个变动合并为一次后续扫描，真实历史入库，无第二次 POST。另测原生取消前撤回、发送后回读、WS 更换连接、批次退出和多进程归档。新行为不保证断线期间收到任何广播，也不将其他客户端的事件归给本次任务。 |
| Sidecar/旧工作室：`src/{sidecar,hooks}/main.ts`、`src/scoped/{configure,hook,contracts,engine,service,library}`、`src/merged/{directory-policy,legacy-media,node-policy,receipts}`、Watcher 定义及两项 Hook | 两个存储实例共用真实文件监听，前方 70 条是无主动投递计划或旧授权记录。基线下一次唤醒没处理新任务；现从仍有资格的终态里取最多 32 个，不耗掉 71 条被动读取记录。32 是每批交接上限，不是扫描的行数；本轮未基准测试超大待办表的扫描成本。此用例截在交接前，未执行 AgentAPI。另测撤销授权、输出/模型目录范围、上传中断、旧协调器、失联 WS 和过期队列。项目没有附带 Python Sidecar 或数据集管理服务；Python 是另起的 stock 后端。 |
| Studio：`src/ui/{studio,rpc,job-tools,inline-card,media,archive-thumbnails,workflow-editor,workflow-readback,workflow-revision,workflow-skill-editor,device-queue,submission-recovery}`、`styles.css`、双 HTML 和浏览器夹具 | 真实 Chromium sandbox iframe 验证模态对话框阻止聚焦后台、Esc 返回触发器、嵌套预览返回同一详情/产物而非重建，键盘唤起原生文件选择器。旧夹具改用明确关闭按钮；未取消换页、过期回执、重排输出、草稿、批次或权限场景。实际浏览器并非 AGY 聊天窗口；未做屏幕阅读器验收。顶栏自动发现和设置中的重连没有和有副作用的设备操作相同的 UI 排队访问检查，本轮没有证明能引发错写。 |
| 安装、配置和发布：`src/config/{paths,updater,bundle-update,bundle-checksums,managed-backup}`、`scripts/{windows,verify}/*`、build/test/package/validate、PS/CMD 包装、CI、清单、README/Windows 指南、技能与许可 | 配置数据目录直接或经链接指入安装目录时，基线仅查更新就向收据覆盖的目录写新文件；外置数据根的 updates 子目录指回安装目录时，基线还能把候选放进去。现保留版本查询，但不向安装目录写缓存；执行前检查实际路径。外部数据目录仍能正常保存结果。覆盖 Windows CI 便携专项，但本机只跑 Linux；既有 Git/便携更新、托管回退、包清单/校验及入口绑定独立复查。 |

**真实宿主安装与独立设备执行是两件事。** 在新的 Linux profile 从解开的安装 ZIP 调用公开管理器，由正式 AGY CLI 1.5.28 安装，`plugin list --json` 与管理器 `inspect` 分别检查唯一启用项、MCP `comfyui`、规则 `AGENTS.md`、技能 `comfyui-studio`、Hook `comfyui-events`，收据完整且宿主识别；默认未安装 Sidecar 定义。故意把更新数据根设在安装目录内后执行检查及拒绝的更新，再次核对同一收据。最后用管理器卸载，重新查列表。**没有登录、没有通过 AGY 调用插件、模型或发通知**。以下执行均由独立 SDK、Sidecar 或测试浏览器直接连接本机 CPU ComfyUI 0.48.0。

- 在初始为空的独立 CPU 队列上，向设备提交其他 client_id 的图，暂扣真实队列应答直至完成广播，再让内置 Sidecar 保存接管记录。相比基线卡住，本版找到原编号的终态并读取 1800×1200 PNG；没有前台 wait、定时恢复或第二次提交。紧接着通过 MCP 和 Studio RPC 分别保存视频分支，拒绝 60，接受 51；单独运行的 H.264 MP4 有四帧 64×64、时长一秒。可用 `node tests/real/fresh26-native-external-readback.mjs "$URL" "$INSTALL"`、`node tests/real/fresh26-workflow-branch-bounds.mjs "$URL" "$INSTALL"` 按序复验，勿指向日常设备。
- 真实日志经 stdio 有可用的结构化条目。两个 SaveImage 产物回给前台后，复用提交键不重投；隐藏第一张再等同一任务，只返回第二张，但设备历史保有两张。Chromium 在实际 `resources/read` 返回的 Studio 上用键盘导入 JSON、执行、查看 29×19 PNG 并逐层退回原焦点；另独立通过键盘选取 PNG，经 LoadImage→SaveImage 生成第二份 29×19 输出。测试宿主只转发本机 MCP，不是正式 AGY 对话界面。
- 运行 `tests/real/selected-outputs.mjs` 另验路径从 GUI 子图到 stock CPU 的真实执行（包括 4,096 个逐像素反色结果）、双份同名上传、部分失败时保留早先输出、断开设备后读整份 PNG/FLAC、按修订分五段读回 2,123 B 的 MP4。单独检查公开示例 01/04/05 对应 PNG、VP9 WebM、FLAC；缺权重的 02/03 只验证被正确阻止、无提交。未装模型权重。


一次整合的浏览器回归仍按旧按钮名 `Close` 查找提示栏关闭按钮，导致删除回执用例超时。改为查找该提示栏现在明确的 `Dismiss status`；未删去原用例的三次错误回执、重新读取与正确版本才宣布删除的断言。

**整套与交付。** Linux 的 Node 22.15.0 与 24.22.3 在独立源码副本、独立 profile、启用 Chromium 158.0.8127.0、正式 AGY 和真实回环 CPU 的条件下分别执行 `npm run verify`。每条线 1043 项：1035 通过，0 失败，0 取消，8 条件跳过（未提供所需的 0.1.x/0.2.0 历史原包或相应旧协调器；未用本轮包顶替）。包含类型检查、重建、宿主严格验证、双 ZIP 文件及来源核对、两种布局各自解包启动 stdio。最终从干净本地提交打包，重验宿主登记与真实 CPU；从源码 ZIP 用两种 Node 各重建 7 个运行文件并逐字节核对。独立 stdio 目录保持 45 个工具、两项 UI 资源。未验证真实 Windows Desktop、GPU 推理、AGY 聊天界面或实际通知送达。

# 第三十九轮：从保存分支到核对正式安装

基线 `721f486d8f11436b2b4503721c341892d0f6522d`，本系列第 25 轮。按 Git 清单分区：466 条跟踪路径，其中源码 105、测试及夹具 280、脚本 23、文档 19、打包入口 7。其余包含 PowerShell 启动器、CI、清单与锁文件、资源、6 项示例文件、规则和技能。下面区分实际运行、源码核对、未覆盖条件；总数不是全平台覆盖率。

| 审阅链路 | 可复验的结果和限制 |
| --- | --- |
| MCP/AI：`src/mcp/{server,tools,scoped-registry,call-scope,live-node-catalog,model-catalog-page,workflow-catalog,ui-bridge}`、`src/merged/{context,projection,receipts,guarded-ui,submissions}`、`mcp_config.json`、规则/技能及示例参数 | 真实 stdio 对照：旧版把 503 和异常列表都说成没有嵌入文件；设备实际登记的命名空间分类可列却不能选。新测试 `fresh25-mcp-{diagnostic-evidence,model-categories}` 区分真实空值、失败、超限和裁剪，验证修订游标继续前进、目录模式不会转成设备访问。响应限制分别应用于读取与投影。已有设备切换、合并工作室归属和批次重放测试继续验证旧证据不会冒充新选择。未扩大目录许可，也未模拟所有扩展。 |
| 工作流：`src/workflows/{graph,convert,input-schema,params,analyze,conditioning,outputs,seed,connection-view,edge-draft,node-dependencies,transfer,skillpack}`、兼容图库、模板保存/参数页、`examples/` | 基线可在同一次调用的预检中排除不再使用的质量选项，正式保存时却写入失效字段。现以明确修改的位置和当前设备的**精确类**（每次至多 16 类）处理；不会为缺失必填值造默认、丢连接、丢显式输入或因获取定义失败而写入半成品。测试含先从 MP3 转 FLAC、再反向切换，以及首次导入的无子项 FLAC、修订检查、两种保存入口、无需设备的普通编辑。未带持久提示、没有已存子项且非已知内置类的任意第三方选择器不承诺都可识别。图连接/输出闭包、精确 Seed、旧式画布和预设往返用原有专项复核。 |
| 运行：`src/comfyui/{client,ws-monitor,queue-readback,discovery,system-stats}`、`src/jobs/{job-manager,managed-batches,batch-terminal,text-retention}`、`src/store/store.ts`、共享终态证据与归档 | stock 的 `comfy_execution/progress.py` 只广播活动节点。旧版四节点图的输出曾显示总数 1/2/3；现在对照提交图，较窄帧不倒退已核对下界，缓存与完成证据不盲相加，动态展开的内部 ID 不扩大原图数。取消的 pending/running 路由分别重放在 GET 中断与 POST 后撤回；前者不写，后者按原任务核对回执。相邻专项覆盖挂载 HTTP、WS 重连、批次保留/暂停/待核对、多写方归档、异常和超限媒体。未把进度识别当成 GPU 时间估计。 |
| Sidecar/旧工作室：`src/{sidecar,hooks}/main.ts`、`src/scoped/{configure,hook,service,engine,library}`（watcher、operator、broker、runtime、gate、store、transport）、`src/merged/{node-policy,receipts}`、`sidecars/comfyui-watcher/sidecar.json` | 原生接收夹具忽略 SIGTERM 时旧版先报停止、子进程尚在；现两条路径共用无 shell 的直接子进程调用，终止后等待关闭，未知交接不重试。不保证清理宿主另行派生的孙进程。旧授权 CLI 原来拒绝实际可用的 Unicode 类名，改为共用既有校验、仍需显式授权。分别核对关闭通知、绑定撤回、缺失接收器、旧 Hook 线索、失联任务只查精确历史。一次并行运行中旧有的 broker 强制退出接管夹具报 `Broker closed`，单独用基线及本轮重跑通过；不是已证实消除所有异常退出竞态。 |
| UI：`src/ui/{studio,rpc,inline-card,device-queue,media,archive-thumbnails,workflow-editor,workflow-skill-editor,job-readback,job-text-output,submission-recovery,batch-readback}`、发布的两项 HTML，设置/内存、通知/上传、模板恢复、批次与归档动作 | Chromium 挂载发布页面：旧版清缓存未带设备、两按钮可重复派发、矛盾的设置回执清掉草稿；修后绑定设备和访问时段，区分未派发与未核实，拒绝并发发出。已有页面离开、队列切换、引用不同产物、图参数分多页等专项仍走真实浏览器。修改了原先用重复点击内存按钮“占满槽位”的测试夹具，改用测试宿主暂不回应的其他 RPC，并未在真实设备上重复触发自动发现；未删除对应的操作退场断言。模拟宿主不是正式 AGY 内嵌聊天测试。 |
| 平台：`src/config/{updater,bundle-checksums,bundle-update,managed-backup,paths}`、`Install.ps1/Uninstall.ps1`、`scripts/{windows,verify}/*`、build/test/package、源码/安装包布局、CI、README/Windows 指南及宿主绑定 | 旧版在标准宿主目录内无收据时选择 `bundle`，真的替换了本地运行目录；还可能处理旧便携恢复日志。公开 configure 更新入口现在拒绝此类写入，不下载候选、不删除局部日志；受管目录遇到便携事务也保留供核对。官方直接安装到真实临时 profile（无包装收据）后，读取正确模式，确认拒绝更新，程序字节及宿主登记保持；从原 CLI 卸载。便携目录、Git 与有收据受管安装有各自独立回归。Windows CI 扩展了这一专项；没有把 Linux 跑 CI 命令当作实测 Windows。 |

**CPU 与宿主分开验收。** 临时 HOME 内从安装 ZIP 用 Linux 正式 AGY CLI 1.5.28 安装，查唯一 MCP `comfyui`、规则 `AGENTS.md`、技能 `comfyui-studio`、Hook `comfyui-events`、启用状态与 verified/recognized 收据。默认安装不注册 Sidecar 定义。后续直接启动包内 MCP/Sidecar，**不通过 AGY 调用模型、不登录**；最后从临时 profile 卸载并重新查列表。

- stock ComfyUI 0.48.0 CPU：只读诊断与直接 HTTP 一致（本环境 0 个 embeddings、72 个扩展），额外目录配置声明 `addon/custom-models`，按原类别读到 `nested/review.safetensors`，只是文件名夹具，未加载权重。四节点图终态只有一条历史，返回 29×19 PNG。音频模板保存时无提交；随后单独运行的 FLAC 图只新增一条历史，读取到 8,565 B 的 FLAC。示例 01/04/05 另有 PNG、WebM、FLAC 实物；没有运行依赖模型与自备媒体的 02/03。
- Chromium 加载 stdio 返回的 Studio：两项内存动作均在显示的设备返回 HTTP 200、`acknowledged/not_checked`；设置值 42 获得一致回执。不是实际内存测量。单独在仅加载一个自写直通节点 `鲜色 (CPU)` 的 CPU 实例上，拒绝未授权→本地显式授予→一项成功、67×51 PNG→撤销后拒绝。Sidecar 的 WS 特性及停止心跳可见，未启动通知接收器。另将一项终态帧暂扣后，用原历史恢复批次，无新增重复提交。
- 复跑用一台独立、初始无历史的 CPU 实例：按顺序执行 `node tests/real/fresh25-native-progress.mjs "$URL" "$INSTALL"`、`node tests/real/fresh25-workflow-saved-branches.mjs "$URL" "$INSTALL"`。只读目录专项 `fresh25-device-catalogs.mjs` 用相同参数，但须预先用 `--extra-model-paths-config` 登记上述类别和唯一的文件名夹具。`AGY_TEST_CLI=/绝对路径/agy node --test tests/real/fresh25-host-profile.mjs` 自建临时宿主目录。不宜把这些运行用例指向日常队列。

**整套与交付。** Linux 的 Node 22.15.0 与 24.22.3 在独立源码副本、独立 profile、启用 Chromium 158.0.8127.0、正式 AGY 和真实回环 CPU 的条件下分别执行 `npm run verify`。每条线 1030 项：1022 通过，0 失败，0 取消，8 条件跳过（未提供相应的历史发布 ZIP/旧目录）。包含类型检查、重建、宿主严格验证、双 ZIP 文件及来源核对、两种布局各自解包启动 stdio。最终从干净本地提交打包，重验宿主登记与真实 CPU；从源码 ZIP 用两种 Node 各重建 7 个运行文件并逐字节核对。工具数保持 45、UI 资源 2。未验证真实 Windows Desktop、GPU 推理、AGY 聊天界面或实际通知送达。

# 第三十八轮：从草稿的执行来源到最后一张真实产物

本系列第 24 轮从干净基线 `b3f517e71f3fb81b326f8e8f7335b023bfa77fd0` 独立盘点 452 个跟踪路径：104 个源码路径、23 个脚本、267 个测试/夹具、7 个已构建入口、19 个文档，另有启动器、CI、根配置、规则/技能、示例和资源。审阅按下表中的调用链划分；源码清单与测试总数并不表示 Windows、GPU 或所有节点组合都实际运行过。

| 分区与实际入口 | 基线问题、复核证据与边界 |
| --- | --- |
| `src/mcp/{server,tools,scoped-registry,call-scope,ui-bridge}`、目录/修订/重试读取、`src/merged/{context,guarded-ui,receipts,submissions,projection,workflow-identity,ui-events}`；SDK stdio、Studio 工作流动作 | 基线会接收相互冲突的来源并向设备 POST 保存的图；批次条目 0 被自然清理后，重放把幸存的条目 1 提升为主作业。新增 `fresh24-mcp-dispatch-readback` 通过原生/已关联两条路核对未新建保留号、无发包，合法运行仍生效；查回与重放按原索引返回本地证据，未把记录缺失说成设备拒绝。 |
| `src/workflows/{graph,convert,analyze,conditioning,params,input-schema,outputs,seed,connection-view,node-dependencies,transfer,skillpack,reference-name}`、兼容图库、模板参数页、示例；`import_workflow/validate_workflow/get_workflow` 和 Studio ZIP 入口 | 实时节点定义表明，旧包沿未使用的条件插口把节点 1 当作该改的文字；现版在同一用例改节点 2。七种双路或多输出桥及 FluxDisableGuidance 的路线逐一核对，LTXVReferenceAudio 的 MODEL 不作为条件。旧别名冲突拒改。预设在写入前检查完整父目录：Linux 能同时创建的异拼目录不再导入/导出为 Windows 上单一目录；普通平行文件仍可往返，未声称实测 NTFS。 |
| `src/comfyui/{client,discovery,queue-readback,system-stats,ws-monitor}`、`src/jobs/{job-manager,managed-batches,batch-terminal,text-retention}`、`src/{sidecar,store,hooks}/`、共享终态与文本处理；`dist/{mcp-server,sidecar,hook}.mjs` | 旧版三个代理响应都会被误认作队列操作确认；侧车发现、原生 MCP 启动、显式连接等读取期间的跨进程选择/许可变化可被旧探测覆盖。修后写锁内对比，再取当前设置；旧式队列操作检查状态码和有界响应，不把模糊结果当作取消。六个旧版反例及原生队列、批次、归档、Hook 和侧车回归均有独立入口，监听不等于通知已送达。 |
| `src/scoped/{contracts,configure,hook,engine,service,library}`，含 store/transport/text、运行协调、代理、目录、监视；旧协议的执行、重连、取消、产物读取 | 真实 WS 已见开始的任务，在缓存待排队行出现时曾降级为 queued，遇不支持的取消接口还会尝试老式队列删除。现在保留开始证据，互相矛盾时查询有归属的终态历史；不对已开始的作业做待排队删除。无开始证据且确实尚在待排队的旧任务仍可定向删除。`fresh24-scoped-running-evidence` 两个基线反例经公开 stdio 重放；相邻 44 项在两条 Node 线皆通过。保留旧协议不代表多段读取均有版本锁。 |
| `src/ui/{studio,rpc,inline-card,device-queue,operator-readback,workflow-editor,workflow-skill-editor,media,archive-thumbnails,submission-recovery}`、对应桥及资源绑定 | Chromium 实际挂载发布 HTML：在操作排队时离开设置再回来，旧会话码不送出；空回执不报关联成功；已离开模板后，不发生旧 ZIP 的宿主下载调用。三项在旧版均失败。另用真实 stdio 读取两项 UI 资源，覆盖旧记录恢复、Skill 更新、任务卡与归档，模拟设备/模拟浏览器宿主不代替正式 AGY 聊天。 |
| `src/config/{updater,bundle-checksums,bundle-update,managed-backup,paths}`，安装/卸载 PS1、CMD、`scripts/{windows,verify}/*`、build/package/test/validate、布局、CI、清单、规则与技能、README/Windows 指南 | 通过真正的 `dist/scoped/configure.mjs --update --expected-commit` 对临时本地更新源核验：候选缺规则/启动器或原包缺已登记 Sidecar 时不改来源收据；缺管理脚本时不建议卸载；无 CLI 只暂存并给出非破坏性验证及带提交号重试命令。旧版通过缺组件更新、手动首步为卸载。第一次整套回归发现还需兼容旧式无布局声明的提交：未提供的外围 README 及其原哈希应保留，而不是拒绝正常更新或重新认证本地编辑；据此收窄旧布局检查，并保留原断言。配合正式 CLI 的受管升级、故障恢复与 Chromium 的设置动作，邻近 15 项通过。单独用 Linux 正式 CLI 临时切断路径，再恢复并原样执行程序给出的两条 POSIX 命令：含单引号的暂存路径可验证，原收据在验证时不变，最终只留一个启用且含原 Sidecar 定义的目标提交，之后可卸载（见 `tests/real/fresh24-managed-staging.mjs`）；Windows CI 增加便携专项，本轮没有运行 Windows Desktop。 |

**正式宿主与独立设备。** 在临时 HOME 从安装 ZIP 解包，调用 Linux 官方 AGY CLI 1.5.28 安装，检查已启用、收据 verified、宿主 recognized、唯一 MCP `comfyui`、规则 `AGENTS.md`、技能 `comfyui-studio`、Hook `comfyui-events`。按默认安装未登记可选 Sidecar；退出验收后卸载并确认列表无此项。以下设备测试直接启动已装的 MCP/侧车运行文件，不走 AGY 对话，不登录，不改变用户配置。专用 ComfyUI 0.48.0 使用 CPU，禁用自定义节点与 API 节点。

- 独立的原生队列操作收到 stock 空响应；WS 提交只产生一条带原编号的历史，归档 32×24 PNG。真实条件定义和干预计划随后只改指定文字，不产生任务；另一个明确选输出的无模型图只新增一项，回读 34×16 PNG。
- MCP 既拒绝了两个矛盾的 Studio 运行，又通过合法模板实际提交两项 21×13 PNG；重放同键后仍恰好只新增原来两条历史，两个原索引均已接受并完成，队列为空。
- 兼容协调器使用真实 CPU 单次提交、WS 开始帧与真实终态历史；代理保留陈旧待排队行、屏蔽终态及暂扣历史，定向取消返回不支持。未发队列删除或全局中断，恢复历史后关联原客户端/作业并读到 67×51 PNG。另跑嵌套子图逐像素取反和限次补查 57×43 PNG。受控代理时序不是 GPU 调度，也不是正式通知回执。

**复跑。** 在安装了锁定开发依赖的源码目录，启动专用、初始空闲且无历史的回环 CPU 实例。下列脚本会发送实际作业，按顺序执行；`URL`、`INSTALL` 分别为该实例的回环地址和独立解包/安装路径。

```sh
node tests/real/fresh24-native-queue-ack.mjs "$URL" "$INSTALL"
node tests/real/fresh24-workflow-conditioning.mjs "$URL" "$INSTALL"
node tests/real/fresh24-mcp-dispatch-readback.mjs "$URL" "$INSTALL"
node tests/real/fresh24-scoped-stale-queue.mjs "$URL" "$INSTALL"
```

**整套与交付。** 两条独立 Linux 工作目录使用 Node **22.15.0 / 24.22.3**、Chromium **158.0.8127.0**、正式 AGY **1.5.28** 与真实回环 CPU 运行 `npm run verify`。每条线 **1012 项：1004 通过、0 失败、0 取消、8 条件跳过**。跳过项依赖未提供的 0.1.0、0.1.1、0.2.0 原始 ZIP 或旧发布运行目录。包含类型检查、构建、官方严格校验、双包内容与校验清单核对、分别解包启动 MCP。最终交付物从干净提交重打，再核对来源、安装/卸载、真实 CPU；源码 ZIP 用两种 Node 各重建一次，七个运行文件逐字节比较。资源清单仍为 45 个工具和 2 个 UI 资源。未验证真正的 Windows Desktop、GPU/视频扩散推理、已登录 AGY 的调用/呈现、实际通知投递或完整第三方节点兼容性。

# 第三十七轮：按分支改图，按原设备核对管理操作

连续审查第 23 轮。从干净提交 `7fd18346b5e9e41426794ed17b8072abe9e40bb3` 的 **445 个跟踪路径**独立划分范围：103 个 `src/`、23 个 `scripts/`、261 个 `tests/`（含测试夹具和手工验收脚本）、7 个已构建入口、19 个文档，另有 32 个根配置、CI、示例、规则、技能与资源路径。下面区分审阅、基线反例、真实设备和宿主证据；测试总数不能代替覆盖率。

| 分区和复查入口 | 发现及验证 |
| --- | --- |
| MCP/AI：`src/mcp/{server,tools,scoped-registry,scoped-calls,call-scope,catalog-page,workflow-catalog,retry-source,queue-attach-receipt,*-catalog*,ui-bridge}`；`src/merged/{context,projection,guarded-ui,legacy-media,receipts,submissions,ui-events,node-policy,directory-policy,workflow-identity}`。入口是构建后的 stdio、`comfyui_control`、`ui_job_action`、合并输出查询 | 基线三个新 stdio 反例分别把代理 HTML 误报为释放成功、撤回请求后仍留着选路请求、并发隐藏时仍交付旧目录。修后 POST 之前再次固定设备/取消令牌；按 HTTP 状态、有限应答和发送边界区分四种结果，不报告释放字节数。目录图片读完复核分页、可见性和关联工作室；过期结果不交付。不是跨进程永久一致快照，也不能撤销已发字节。见 `fresh23-mcp-control-evidence`。 |
| 工作流：`src/workflows/{analyze,conditioning,connection-view,convert,edge-draft,graph,input-schema,node-dependencies,outputs,parameter-page,params,reference-name,seed,skillpack,transfer}`；`src/scoped/library/{graph,index,README}`；五份 API 示例及说明。入口是 import/get/validate/run、Studio 导入和另存 | 顺着画布/API 优先级、子图与控件、精确 Seed、裁剪输出、动态输入、参数映射和 ZIP 引用审阅。两个可执行分支时，基线仅选一个输出也因另一支的文本误判歧义。新版本仅在实况核实的保留图中消歧，双支仍拒绝，定向旧名不漂移，原图不变。增加七类内置条件路由，包括 ReferenceMultiLatent 缺少可选负向输入时的实际回退；按输出槽而不是遍历所有输入。三个专项在基线上失败，修后 stdio 查询、预演和受控派发核对到确切图。没有给这些类增加执行授权。 |
| 原生传输/任务：全部 `src/comfyui/`、`src/jobs/`、`src/store/store.ts`，`src/{sidecar,hooks}/main.ts`、共享作业类型/终态/文本及日志，`hooks.json`、watcher 清单。入口是 `attach_job`、`reconnect_ws`、队列、指定历史、Sidecar 与 Hook | 对照 ComfyUI 服务端 `/ws` 按 clientId 登记与清理时机。原来旧连接关闭可能清除新连接登记，插件看起来已连通却收不到进度。修后同一客户端串行交接，合并重复请求，停止可覆盖前一意图；不为重连换作业标识。另一基线反例：撤回 attach 已返回取消，但设备 GET 仍被挂住；现在新关联及原有关联的队列或指定历史可撤回，不创建新归属、不写设备。见 `fresh23-native-reconnect`、`jobs-queue-attach-r11`。 |
| 兼容引擎：`src/scoped/{configure,hook,contracts}`、`engine/{index,store,transport,types,text-output}`、`service/{runtime,broker,gate,common,classic-route,operator,watcher}`。入口包括显式旧会话的 list_nodes、run、被动 get_job、wait/取消及通知同意门 | 功能性反例是忙→闲后首次指定历史尚空且此后设备沉默，任务一直显示排队。修后只在该次空闲仍有效、且首次真为空表时再查一次；新忙状态会撤销后续读取。两次均无历史仍不猜，重复空闲帧不引发轮询。性能反例是两次节点名查询两次深拷贝大定义；现在只缓存已排序只读名称，按类读详细定义不变。见 `scoped/review/fresh23-scoped-quiet-history`。 |
| Studio 和内联卡：`src/ui/{studio,inline-card,rpc,job-tools,job-text-output,device-queue,operator-readback,batch-readback,archive-thumbnails,media,submission-recovery,workflow-editor,workflow-readback,workflow-revision,workflow-skill-editor,node-candidate-review,i18n,icons,styles}` 及新 `job-readback.ts`。覆盖队列/详情/批次、画廊、工作流/技能、设置与迁移 | 在实际 Chromium 的 MCP Apps 测试父页观察基线：离开队列后仍为原任务和批次阻塞项各发一次 RPC，且把只读本地状态当作设备核实。修后两个过期调用均不发；新访问可发，旧访问中的读可撤回，接收等待/运行/设备失败等不同回执展示不同信息。编译后的 Studio、详情与卡均测试，另有真实 stdio + 浏览器与协议设备联测。既有版本冲突测试固定观察时机，让回归确实走服务端拒绝旧版本的分支，不删原断言。不是 AGY Desktop 的界面验收。 |
| 配置、安装、发布及材料：`src/config/{paths,updater,bundle-update,bundle-checksums,managed-backup}`、PowerShell/CMD 启动器、所有 `scripts/{windows,verify}/`、build/test/validate/package、布局/快照、CI、package/锁文件、清单、文档与技能。入口是 `configure --update`、`manage validate/install/inspect/uninstall`、严格验包与两次独立握手 | 在正式 CLI 的临时配置中，让候选管理脚本返回正常退出，但一例未安装，另一例安装的同版本缺构建记录。两个基线都返回更新成功。修后保留旧备份到最后，用独立的备份管理脚本回读宿主及收据，并比较实际安装的核心运行文件与交接前摘要；空目标恢复收据字节相同的旧版，已占用但版本身份不明则留下备份，不改写现状。正常升级、旧版管理器拒绝无条件卸载和停用偏好仍有独立测试。通过 `fresh23-managed-handoff` 复跑。此机制不是发布者签名或断电时的宿主事务。 |


**真实设备与宿主是分开的。** 在临时 HOME 中，从安装 ZIP 解包，经正式 Linux AGY CLI 1.5.28 安装。实际 `plugin list --json` 列出一项启用的 `agy-comfyui`，唯一 MCP `comfyui`、Hook `comfyui-events`、规则 `AGENTS.md`、技能 `comfyui-studio`；管理器 `inspect` 的完整性为 `verified`、登记为 `recognized`，默认没有可选 Sidecar。随后从已安装目录**独立**启动 MCP 或 Sidecar 对隔离的真实 ComfyUI 0.48.0 CPU（禁自定义节点）核对以下事实；未在 AGY 登录、提问或经其调用插件。卸载后该配置不再列出插件。

- 三种内存控制分别收到原版 ComfyUI 的空 HTTP 200，回执是 `acknowledged/device_ack/not_checked`。验证了请求和响应语义，不是 GPU/VRAM 释放量测量。
- 同一客户端 ID 连续四次显式重连，每次都重复发起意图；随后两个并发作业收到各自的启动事件。一个确实生成 64×48 PNG 且本地归档与设备字节相同，另一个确实在 LoadImage 失败。历史恰有两条，队列为空。没有用回读轮询冒充收到了 WebSocket 失败事件。
- 从设备核对七类内置节点的条件端口；仅选输出 8 的预演将提示词定位在节点 5，保留所有输出时继续报歧义，不产生设备历史。这张说明用图刻意没有模型，不声称可执行。另一张模型无关图只提交 3→4，确切一条新增历史，读回 34×16 PNG。嵌套取反图、指定输出、离线 PNG/FLAC/MP4 也通过独立 CPU 脚本。
- 兼容工作室用真实设备生成 57×43 PNG；代理扣住 HTTP 回执、屏蔽终态 WS 事件并让首次指定历史返回空表。只被动读取本地任务后，第二次精确设备历史核实成功，只有一次 POST。正常对照无需第二次历史读。超出限次时间窗口仍可能需要显式核对，不把它宣传成无限恢复。

**复跑与未测边界。** 常规回归运行 `npm run verify`；需安装 Chromium 并设置 `AGY_CHROMIUM`。正式 CLI 试验用 `AGY_TEST_CLI` 指向二进制，临时配置与日常配置分开。启动**专用的空闲 CPU 实例**才可在 Linux 运行以下三条（其中第一条要求空历史，按列出顺序执行）；`URL` 和 `INSTALL` 分别替换为确切回环地址和已安装插件路径。这些探针会向测试设备发真实请求，勿指向正在工作的设备。

```sh
AGY_TEST_NATIVE_RECONNECT=1 node tests/real/fresh19-native-execution.mjs URL INSTALL
AGY_TEST_MEMORY_CONTROL=1 node tests/real/fresh23-workflow-prompt-scope.mjs URL INSTALL
AGY_SCOPED_DRAIN_FIRST_HISTORY_EMPTY=1 node tests/real/fresh21-scoped-queue-drain.mjs URL INSTALL
```

没有验证 Windows Desktop/PowerShell 5.1、GPU、实际扩散权重、第三方节点、实际聊天/通知投递、长时间断连或进程断电；没有 push、tag 或发布。正式 CLI 的本地插件管理证明不了已登录模型的调用链。名为安装器的本机故障夹具只改变测试安装过程，不代表普通官方 CLI 本身会返回假成功。

**整套回归与交付。** 两个独立 Linux 工作目录分别用 Node **22.15.0 / 24.22.3**、Chromium **158.0.8127.0**、正式 AGY CLI **1.5.28** 和隔离的回环 CPU 设备运行 `npm run verify`。每条线 **993 项：985 通过、0 失败、0 取消、8 条件跳过**，含类型检查、构建、实际浏览器、正式清单严格校验、安装/源码 ZIP 的成员与 SHA/输入对比，以及各自解包并发现 MCP 与两个 UI 资源。八项需要未提供的原始历史发行 ZIP 或已发布旧运行目录；未用临时重建包顶替。首次整合两线各有一项既有管理器夹具失败：它未提供实际部署所需的规则、Sidecar 定义和第二次安装回读。修好夹具，保留原来的安装、工作目录和 PowerShell 参数断言，重新运行全套才计入通过。

最终 ZIP 依据干净提交重打并核对构建标记，不使用该轮开发中的脏包。由源码 ZIP 独立解出的文件用两种 Node 分别重建，七个运行文件逐字节比对；另按两条线运行当轮专项。依赖目录链接会改变 esbuild 的依赖路径注释，故还用普通依赖目录比较交付字节。工具库存仍为 **45 个工具、2 个 UI 资源**。这些结果不能替代上述未测试的平台和宿主路径。

# 第三十六轮：逐项核对设备证据、停机恢复和交付物

连续审查第 22 轮，干净基线 `bb7675c46077a77f4d29bc402b434cff561e9e45`。以 `git ls-files` 枚举 **435 项**：102 个 src、22 个 scripts、253 个 tests、7 个 dist、19 个 docs、17 个根文件；另有 CI、资产、规则、Sidecar、技能、示例 15 项。按功能分工审阅，分别在独立副本构造反例，再合并到同一检出。这是文件清单和入口覆盖，不宣称每个分支都在真机上执行。

| 分区、实际审阅的文件和入口 | 场景证据与边界 |
| --- | --- |
| MCP / Agent：`src/mcp/{server,tools,call-scope,scoped-registry,scoped-calls,ui-bridge,catalog-page,live-node-catalog,model-catalog-page,node-catalog-snapshot,node-choice-page,edge-save-proof,retry-source,queue-attach-receipt,job-text-{schema,preview},studio-workflow-summary,workflow-{catalog,parameter-revision}}`；`src/hooks/main.ts`、hooks.json、mcp_config.json。入口：工具目录、绑定视图、原生 get_job、进度及 Hook | `fresh22-mcp-job-readback` 通过构建后 stdio 区分本地、设备队列、指定历史、空队列、错设备、读失败和撤回；取消客户端时实际 HTTP 请求关闭，不取消或重投设备任务。中途失败后补出媒体仍是失败。补测两个读者等同一份终态媒体：一起只读一遍，一个离开不妨碍另一个；最后一个离开才终止，下一次新读可恢复。对照版本没有回执，首次候选还重复读取，被并发试验查出后修正。没有新增轮询或新工具。 |
| workflow / graph：`src/workflows/{analyze,conditioning,connection-view,convert,edge-draft,graph,input-schema,node-dependencies,outputs,parameter-page,params,reference-name,seed,skillpack,transfer}.ts`；`src/scoped/library/{graph,index}.ts`，examples 与 Studio 导入/预演入口 | `fresh22-workflow-stock-conditioning`：基线遗漏 SD3 等的可编辑端口；两套引擎现在区分正负、分离多编码器、拒绝重复别名，对显式连线不当成文字覆盖。真实 CPU 从六类的 `/object_info` 核对文字类型与输出槽 0；保存的 SD3 图读出三正三负，单槽预演只改目标，歧义预演不改源、不入队。另用无需模型的尺寸修改图核对历史和 **24×12 PNG**。未用 SD3、HiDream 等真实权重推理。 |
| HTTP / WebSocket / 作业 / Sidecar：`src/comfyui/{client,discovery,queue-readback,system-stats,ws-monitor}`；`src/jobs/{job-manager,managed-batches,batch-terminal,text-retention}`；`src/store/store.ts`、`src/shared/{logger,job-text-view,terminal-evidence,text-output,types}`；`src/sidecar/main.ts` 及 watcher 清单。入口：HTTP 协商、WS 事件、批次认领、MCP shutdown、Sidecar CLI | 正常停止、切换端点、暂停/取消、同批后继、队列恢复和越过发送边界分开测。旧的真实 Sidecar 收到 SIGTERM 虽退出 0，却留下 `[unconfirmed, staged]`。新进程在代理还按住第一次只读 stats 时退出 0：两行回到 staged、没有 POST；同数据目录重启，恰有两次提交和两条对应的真历史，两张 **64×64 PNG** 的本地归档逐字节等于设备文件。另测已 POST 等 ACK 时不释放/重发原任务。不是强杀、断电、Windows 服务或真实通知投递测试。 |
| 兼容工作室和归属：`src/scoped/{contracts,configure,hook}`、`engine/{index,store,transport,text-output,types}`、`service/{broker,classic-route,common,gate,operator,runtime,watcher}`；`src/merged/{context,directory-policy,guarded-ui,legacy-media,node-policy,projection,receipts,submissions,ui-events,workflow-identity}`。入口：sessionKey → broker → 读/等/取消、get_outputs、forget_asset 和回执 | 两个 stdio 客户端之间冻结可选 `/view`。旧端会把已确认隐藏的文件名和无意义的缺源提示一起返回。新端在交付前复核，只保留未隐藏的描述，正常可见图仍能内联；不能撤回已送出的字节。真实 CPU 核对了延迟的实际 HTTP 206、两客户端的隐藏和回读、设备 PNG 仍在、没有二次提交。原回归覆盖工作室隔离、协调器交接、取消、上传和输出回补；未声称外部宿主发生消息交付。 |
| UI：`src/ui/{studio,inline-card,rpc,media,job-tools,job-text-output,device-queue,operator-readback,batch-readback,submission-recovery,workflow-editor,workflow-readback,workflow-revision,workflow-skill-editor,node-candidate-review,i18n,icons,styles}`，新 `archive-thumbnails.ts`；两份构建 HTML | 对照 Chromium 实际观察到：翻队列页后旧摘要仍触发 ui/message，原文件换位后仍试图打开旧 URI，前两张缺图导致第三张不再加载。修后按原任务、产物和当前视图核对实际 RPC；前面两次失败后第三张仍出现。用构建后的 Studio 资源经 MCP Apps 测试父页在真实 CPU 提交一次，画廊和弹窗显示 **128×96 PNG**；发给**测试父页**的摘要有原任务 ID 及只读回执。未打开 OS 文件夹或发给 AGY 的真实对话。 |
| 配置 / 平台 / 交付：`src/config/{paths,updater,bundle-update,bundle-checksums,managed-backup}`；根/内层 PowerShell、CMD、`scripts/{build,package,package-snapshot,test,validate-plugin}`、package-layout、全部 `scripts/{windows,verify}/`；清单、CI、package/锁文件、许可证及说明、规则和技能；入口：configure --update、manage install/inspect/uninstall、双 ZIP 验包 | 对照构建的两个 ZIP 内容不变，在同树做不同的空提交后，旧验包曾放行旧 HEAD。现在验证新 HEAD、分支、dirty、更新的版本及无 Git 的打包边界；两包各须有正确标记或均无标记。受管更新的反例通过真实 configure 入口和旧版管理器夹具观察，只有早先的“启用”不足以卸载；正式 CLI 实测禁用时不更新且收据不变，显式独立卸载保留。审阅还覆盖运行时安装校验、打包成员和 SHA、图标/技能资源、PS 封装和恢复路径；Windows 测试项写入 CI，不等于本轮跑过 Windows。 |

**验收环境与数字。** Linux x64，Node **22.15.0** 和 **24.22.3**；每条线在独立源码目录用 Chromium **158.0.8127.0**、正式 AGY CLI **1.5.28**、独立回环 CPU 后端运行 `npm run verify`，分别 **975 项，967 通过、8 条件跳过、0 失败、0 取消**。两条包括类型检查、构建、插件清单严格校验、两个 ZIP 成员/校验表/源输入比对及各自解包启动 stdio。首轮整合暴露了旧测试适配器没有设备信号接口，以及原有并发终态读合并的回归；保留原断言修复，不把首轮算作通过。跳过的是需指定确切原始历史 ZIP/已发布旧运行目录的兼容与迁移测试，不用同版本模拟包代替。

**宿主与设备是两次独立检查。** 在临时 HOME 中解开安装包，经正式 AGY CLI 安装并用 `agy plugin list --json` 读回：恰有一个启用的 agy-comfyui，唯一 MCP `comfyui`、Hook 组 `comfyui-events`、规则 `AGENTS.md` 和技能 `comfyui-studio`；`manage inspect` 报完整性已验证、宿主已识别。默认安装未注册可选 Sidecar，卸载后列表无此项。没有登录、向 AGY 提问或借宿主调用插件。另从安装位置独立启动 MCP/Sidecar 对 ComfyUI **0.48.0 CPU**；设备真实执行，特定竞态由本机代理控制。原生回读使用成功握手但不转发设备事件的 WS 中继，显式查询才放开历史：**1 次指定历史读、1 条设备历史、64×48 PNG**。另核对兼容层 64×40 PNG、两份 Sidecar 归档、六类编码器声明、128×96 画廊和选定输出、已有音视频/重连案例。它们不是 AGY 的聊天和投递证据。

**复跑。** 构建后的 stdio、Chromium 和故障夹具：`npm run verify`。独立空闲 CPU 端点可分别运行 `node tests/real/fresh22-mcp-job-readback.mjs URL INSTALL_DIR`、`node tests/real/fresh22-workflow-stock-conditioning.mjs URL INSTALL_DIR` 和 `node tests/real/fresh22-batch-preflight.mjs URL INSTALL_DIR`；`AGY_BUNDLE_DIR=INSTALL_DIR node tests/real/selected-outputs.mjs COMFY_DIR PYTHON` 会创建单独 CPU 后端。所有路径换作本地绝对路径，真实探针会向该测试设备提交小作业。最终交付按干净提交重建；源码包可独立构建与重打。未运行 Windows Desktop、PowerShell 5.1、GPU/大模型、第三方自定义节点或宿主通知，未推送或发布。

# 第三十五轮：从部分派发到可验证的源文件和设备产物

连续审查第 21 轮；干净基线 `74f0bb32f433322ff22445c8f45127667d5dcbba`。先按 Git 索引枚举 **422 个受控路径**：101 个 src、21 个 scripts、242 个 tests、7 个 dist、19 个 docs、17 个根文件，另有 CI、资产、规则、侧车、技能、示例 15 项。按五个独立子区追踪真实入口，另单独审了安装/更新、打包、集成和文档。下面的“检查”不等于对每个文件做了动态覆盖。

| 检查分区、关键路径和入口 | 前后证据 / 不变边界 |
| --- | --- |
| MCP/Agent：`src/mcp/{server,tools,scoped-registry,scoped-calls,call-scope,ui-bridge}`，catalog/page、工作流版本、`src/merged/{context,submissions,guarded-ui,receipts,projection}`；stdio 的 run/retry/find、Studio 路由与授权视图 | 基线三项即时批次的第 1 或 2 项被明确拒绝时，都发了 3 次 POST；恢复旧库时，原生已占第 2 个派生键，却另外提交整批。如今对应为 **1 / 2 / 0 次新 POST**。检查完整键集后才开始，保留拒绝、已受理和仅预留的不同回执；同键重放增加 0 次。不承诺多进程间横跨两份库的键核对具备原子性。 |
| 工作流与图：`src/workflows/{graph,convert,input-schema,connection-view,edge-draft,analyze,params,parameter-page,seed,conditioning,outputs,transfer,skillpack}`，`src/scoped/library/{graph,index}`；画布/子图、API 导入、读插口/候选、预演、另存、实时验证和运行 | 基线把真实 SaveVideo 的已连 `format.codec.encoding.crf` 报成 `not_declared`。现在沿已选 mp4 → H.264 → re-encode 的实际定义列出 FLOAT 输入和在图来源；不把选择器本身当线，不展示非活动分支。测试检查截断、分支不确定和分页，只改目标边；测试没有运行任意第三方节点。 |
| 原生设备/任务/Sidecar：`src/comfyui/{client,discovery,ws-monitor,queue-readback,system-stats}`、`src/jobs/{job-manager,managed-batches,batch-terminal,text-retention}`、`src/{store/store,sidecar/main,shared/terminal-evidence}`，Hook 入口、侧车清单；HTTP/WS → 持久化 → 输出 | 使用已构建侧车：基线把一个正常图片列表和另一个尚为 null 的标准媒体集合当作完整结果，另会封存失败任务的未成形视频字段；补齐后仍缺媒体。修后成功任务只在清单成形后归档两张图片，失败状态不变并可按原任务显式补读。只针对标准字段的容器形状；不能凭空知道服务端以后会新增哪些字段。 |
| 受限工作室：`src/scoped/engine/{index,transport,store,text-output,types}`、`service/{broker,runtime,gate,operator,watcher,classic-route,common}`、`contracts/configure/hook`，`src/hooks/main`；连接/换机、关停、队列/任务、通知领取、目录读取 | (1) 旧 owner 退出后仍可把继任者确认的 8000 ms 覆盖成 5000 ms；本版等待准入调用排空，终止本地 watch/wait 而非取消设备任务。(2) 基线 WS 保持连接但漏终态时会滞留 queued。现在只在观察到忙→闲等条件后按任务查历史，核对原 prompt、客户端和插件作业标记；还覆盖 idle 先于 HTTP ACK 的到达次序，不常驻轮询。(3) 141 行模型目录夹具中基线纯文本丢失 `nextOffset:131`，结构化回信仍有；现按字节分页，文本与结构化页相同，无法容纳的单行显式计数，不丢后续顺序。 |
| Studio 和任务卡：`src/ui/{studio,rpc,inline-card,submission-recovery,workflow-editor,workflow-readback,job-tools,media,device-queue}`、新 `workflow-skill-editor.ts`；资源服务、沙箱 iframe、3 个 RPC 槽、任务恢复、表单/切页 | 同一份旧 HTML 在五个新 Chromium 场景均失败：离开后排队的 Skill 保存照发、迟到反馈污染新文件、畸形确认也报成功、部分批次只显示第一项“已提交”、跨库写入前拒绝却变成未知派发。新用例覆盖已发出回信不污染、一次点击序列只写一次、失败保留正文、停止原因和未尝试数量。部分原生即时批次 UI 回信用不同版本宿主夹具模拟；当前匹配版 Studio 对多项原生操作默认发的是托管批次。 |
| 配置/安装/平台与交付：`src/config/{paths,updater,bundle-update,bundle-checksums,managed-backup}`，根及 scripts/ 下 PowerShell/CMD、`scripts/windows/{manage,verify-runtime,host-proof,smoke,release-paths,entrypoint,loopback}`、build/package/snapshot/verify、CI、锁文件、manifest/MCP/hooks/sidecars、规则/技能/示例和两套 inventory | 在基线真实打包后，用完整安装 ZIP 替换源码 ZIP：原 `scripts/verify/packages.mjs` 顺利给出两次握手和校验通过；修后在握手前指出缺少 `src/comfyui/client.ts`。分别对 Git 索引、源码 ZIP 清单或无索引裸源码核对每种产品允许/必须的路径与当前输入字节，两个 ZIP 共享运行文件仍须相同。旧版 ZIP 即使版本字符串相同也不能代替改过的源码输入。这是本地产物核对，不是发行签名。Windows CI 增加对应回归；本次不是 Windows CI 实跑。 |

**两条全量门均通过。** Node 22.15.0 与 24.22.3 各发现 960 项，952 通过、8 个原版历史发行物夹具跳过、0 失败/取消。初次整合的旧测试等候“第 2 项拒绝后仍发第 3 项”，与新约定冲突；改为在第 2 项确认前后读同一预留，保留已受理、未确认、拒绝、仅预留、归档裁剪与脱敏检查。使用两个全新 CPU 目录分别运行需要空历史的实验，不改已有设备记录。45 个工具和 2 个 UI 资源保持原清单。

**实际设备与宿主分开验收。** 正式 Linux AGY CLI 1.5.28 在独立 HOME 驱动安装版 ZIP 的 `scripts/windows/manage.mjs install`。用 `agy plugin list --json` 和 `inspect` 核对一项版本 0.0.1、启用、唯一 MCP `comfyui`、Hook `comfyui-events`、规则、技能和 `integrity:verified / hostRegistration:recognized`；默认没有安装可选 Sidecar 定义。卸载后该 HOME 的列表为空。没有登录，也没有通过 AGY 聊天或调用插件工具。

另由独立 MCP 客户端从**已安装目录**启动 stdio，连接真实 stock ComfyUI 0.48.0 CPU；生成仅写临时目录。下面的代理只为制造明确的故障时序，验证和执行仍发生在真正的 ComfyUI，不能据此声称正常链路会自行产生这种故障。

- `tests/real/fresh21-mcp-batch-admission.mjs`：三项中第 2 次转发改成无效测试 prompt ID，真实设备依次给 200、400。总 POST 2 次、第 3 项只预留；原键重放不增加写入。已受理项的同一历史和 /view 返回 64×48 PNG（408 B），最终空队列。
- `tests/real/fresh21-workflow-active-connections.mjs`：读候选 → 预演 → 另存，没有新增设备历史，源图不变；单独运行新副本才多一条历史，实际 CRF 连线是 `["5",0]`，回读 2,204 B MP4。这里核对容器和终态；另有既有真实视频回归单独逐帧解码。
- `tests/real/fresh21-scoped-owner-handoff.mjs`：两个独立 stdio 进程，新 owner 接管后用同一把键取回原 job ID。只新增一条历史，取回 606 B PNG。 `fresh21-scoped-queue-drain.mjs` 在同一条 WS 上过滤终态、延迟 HTTP ACK，观察到队列值 0→1→1→0；只有一次 POST、一次精确 history 读取，取回 57×43 PNG。未用重连或额外队列轮询模拟成功。
- 从已装目录跑 `tests/real/selected-outputs.mjs`、上轮 split-recovery，以及沙箱 Chromium 158 → 生产 MCP resource/stdio → 真实 CPU。既有用例包含嵌套图、精确用户文件/目录、原生选定输出、部分失败仍保全前置 PNG、同名上传、MP4/FLAC、离线读取；丢终态且两个队列端点不可用时，重启独立侧车仅补回原任务 56×44 PNG，没有通知。浏览器点运行只新增一个设备任务，灯箱读到并解码 128×96。Skill 读→写一次→关闭重开读到相同正文另在 `integration-ui-pipeline.test.mjs` 用真实插件 stdio 和沙箱浏览器验证；其设备为协议夹具，不把两者说成同一次操作。

**复跑入口。** 两条 Node 线分别选定 Node 22.15.0 或 24.22.3，用独立 HOME/TMPDIR、保留旧协调器夹具、`AGY_TEST_CLI` / `AGY_REQUIRE_CLI`、`AGY_CHROMIUM`、`AGY_ROUND18_REAL_URL` 指向本轮启动的 CPU 后端后运行 `npm run verify`（typecheck、构建、递归测试、正式 CLI 校验、打包、两个解压入口）。只复跑新增场景可用 `node --import tsx --test tests/fresh21-*.test.mjs tests/scoped/review/fresh21-*.test.mjs tests/fresh18-ui-control-visits.test.mjs tests/integration-ui-pipeline.test.mjs tests/mcp-submission-entries.test.mjs`。上方四个 real 脚本接收临时本机 CPU 服务地址、解压或安装目录；批次拒绝实验要求空历史，应为它单独启动设备，**不要清空自己的历史**。

**验证边界。** 八项依赖未提供的旧版 0.1.0/0.1.1/0.2.0 原始发行包，不能拿工作树另编的包代替。没有运行 Windows Desktop、PowerShell 5.1、Windows 文件系统/共享盘实机、GPU 或权重模型、第三方节点全集、真实 AGY 面板点击和宿主通知投递的验收。完整性清单不代表抑制同一用户下并发改写；停止批次不撤回已发出的 POST。构建包在本地核验，不代表已发布 GitHub Release。

# 第三十四轮：从检查过的意图到真实的设备操作

连续审查第 20 轮。干净起点 `c36d1c7432739327f0eb73b8ae645a2dd6232088`，先以 `git ls-files` 清点 410 个版本控制条目（含 100 个 src、232 个 tests、20 个 scripts、19 个 docs、7 个已构建 dist 项）；由不同审查者分别追踪入口、持久化和设备交接，再在同一份候选上检验组合行为。下面区分源码审查、合成反例和实际设备，不以“总套件通过”代表每类宿主都已验证。

| 审查分区（基线路径/入口） | 两端之间实际查了什么；本轮证据 |
| --- | --- |
| MCP/Agent：`src/mcp/{server,tools,scoped-registry,scoped-calls,call-scope,ui-bridge}.ts`、各 catalog/page/revision、`src/merged` 的 context/policy/projection/receipts/submissions/workflow-identity | 从 stdio 发现 45 个工具和两个资源，跟到原生、已恢复及显式旧工作室三种路由。复核可见性、翻页、返回预算、重放、调用中断；新增 `retry-source.ts`。旧读数不能指定要重试的图，且旧 UI 验证入口会忽略 includePlan。新 stdio 用例：跨修改拒绝、不触设备/不占键，同键已提交可恢复；旧 UI 不再假装生成计划。 |
| 图与工作流：`src/workflows` 15 项（graph/convert、analyze/conditioning、params/input-schema/seed、outputs、connection-view/edge-draft、node-dependencies/parameter-page、transfer/skillpack/reference-name）；`src/scoped/library/{graph,index}.ts`；五个 examples | 沿 API/画布、嵌套子图、选择器、精确输入、种子、输出裁剪、导入与校验跟到提交。旧受限路径会直接删除不再有效的已连插口；新回归同时对照保留连线并拒绝、可证明过期的标量清退、显式新值冲突。审查 checkpoint/variation 示例，不把它们计为模型推理。 |
| 作业、设备、Sidecar、Hook：`src/comfyui/{client,discovery,queue-readback,system-stats,ws-monitor}`；`src/jobs/{job-manager,managed-batches,batch-terminal,text-retention}`、`src/shared`、`src/store/store.ts`、`src/{sidecar,hooks}/main.ts` | 逐段核对 REST→WS 建连、数据归属、历史独立性、重启/批次抢占、索引/文本/媒体、授权通知。对已获确认的作业，/queue 不可用时走有界精确历史；对未确认的受限作业，半套标记不足以解锁后续操作，已确认编号也不被另一个编号替换。失败项重跑用与列表相同的状态语义及确切 ID 集。 |
| 旧工作室：`src/scoped/{contracts,configure,hook}`、`engine/{index,store,transport,text-output,types}`、`service/{runtime,gate,broker,operator,watcher,common,classic-route}` | 从工作室/配置 CLI、broker、引擎预约和设备回执核对授权、幂等与恢复。验证时准许≠开始 POST 时仍准许；在第二次设备目录读取期间撤销授权，或将同名内建类换成自定义来源，均不发送。POST 已启动后撤销无需等设备答复。新客户端连接旧的同版本协调器只读可用、两种写入均拒绝；换成新属主后恢复。 |
| Studio/内联卡：`src/ui/{studio,inline-card,media,device-queue,job-tools,job-text-output}.tsx`、rpc、batch/operator/workflow readback、workflow-editor/revision、submission-recovery、node-candidate-review、样式/i18n/icons；MCP 两个打包 HTML | Chromium 实际加载分发的 iframe，查过滤/离开/重进、慢请求、选中对象、资源打开、回执和恢复。旧 JSON/ZIP/设备同步都能在离开后发出调用；饱和 RPC 后复现，再对照不离开时仍可成功。检查同数量异 ID、原幂等键恢复、UNC 服务器及 POSIX 反斜杠，未将浏览器模拟宿主视作 Desktop。 |
| 配置/平台/发布：`src/config/{updater,paths,bundle-checksums,bundle-update,managed-backup}`；`Install.ps1/Uninstall.ps1`、`scripts/{build,test,validate-plugin,package,package-snapshot,verify/*,windows/*}`、CI、锁文件、插件/MCP/Hook/Sidecar 清单 | 核对布局、安装目录/收据、Git/受管/便携升级差异、校验/回滚、实际 ZIP。旧源码升级可成功却留下旧 src/锁文件；旧安装 ZIP 会混入开发脚本。本版打包与升级共用受控布局；本地改动、缺源码入口、无基线、布局不兼容均拒绝。没有改系统 PATH，也没自动安装依赖。 |
| 文档与测试：根 README/ARCHITECTURE/CHANGELOG/NOTICE/许可证、`rules/AGENTS.md`、`skills/comfyui-studio` 与 references、`docs/{host,upstream,reviews}`、examples 说明、CI 与 `tests/{scoped,real,ui,perf}` | 核对用户指引、静态及生成清单、Linux/Windows CI 条件、依赖许可证、回读措辞、旧版夹具与可选项。未重新做法律鉴定、长期内存/耐久测试或历史 ZIP 发布溯源。本轮不发布新版本。 |

**可重复的验收**（全部使用临时目录；不接入真实用户资料）：

- 两条支持的运行时各在独立源码副本和临时后端执行 `npm run verify`：Node 22.15.0：941 项中 933 通过、0 失败、8 条件跳过；Node 24.22.3：941 项中 933 通过、0 失败、8 条件跳过。包含类型检查、构建、全套测试、官方/Chromium 条件用例、两个 ZIP 解包发现与共同字节核验；首批全量运行发现一条旧断言仍要求失败的队列读取必须重试：当首次精确历史已能证实终态时，这是多余请求。保留原测试目的，改令首次队列和首次精确历史都不可用，继续验证首次 WS 接通后两个读数重试并完成。两线均重新从头运行。8 个跳过需要以前的 0.1.x/0.2.0 发布附件或其安装目录。没有拿替代 ZIP 假充原件。
- 正式 AGY 1.5.28：解开安装 ZIP，由 `node scripts/windows/manage.mjs install` 在独立 HOME 驱动严格验证和安装；`agy plugin list --json` 及 `manage.mjs inspect` 核对启用、一个 MCP（comfyui）、Hook、规则、技能、完整性和正式识别。使用默认不安装 Sidecar 定义的模式；另用安装目录内的运行文件做设备独立验证。卸载后清单不再有插件。**没有登录，没有经 AGY 发起模型或工具调用。**
- 真实 ComfyUI 0.48.0 CPU（仅回环、无第三方节点）：用安装目录跑 `tests/real/fresh20-mcp-retry-proof.mjs`。原生模板校验、初次生成、无效来源版本拒绝、精确重跑及同键重放共留下两条确切历史，两张 64×48 PNG、正确插件标记、设备队列为空。通过 MCP 调用的是安装好的 stdio server，而非宿主内聊天。
- `tests/real/fresh20-scoped-selector-edges.mjs`：stock SaveVideo 的嵌套 H.264 CRF 连线在原图有效；选择无该插口的格式后不送图、不占键、不增加设备历史。相同标量输入可清退；设备实际多一条历史、产生 2,096 字节 H.264 MP4，独立解码检查两帧 32×32、3 fps。
- `tests/real/fresh20-split-recovery.mjs`：后端实际完成生成；受控代理不传终态 WS、两个队列路由均返回 503，精确历史可达。用同一目录重启打包 Sidecar，恢复 56×44 PNG，与设备 /view 逐字节相等，一次 POST，无通知。旧版在相同条件下超时。另用已装 Studio HTML + Chromium 158 + 实际 stdio + CPU 点“一键运行”，设备只增一条历史，资产灯箱解码到 128×96。
- `tests/real/selected-outputs.mjs` 验证真实目录分页、设备用户文件、输出选择、嵌套图、局部失败仍保全较早 PNG、上传同名输入不覆盖、视频/音频与离线分块回读。更新入口另以干净基线的两种完整 ZIP 和本地固定提交归档运行：逐一核验安装版 63 个、源码版 423 个有效负载的路径和本地清单哈希。与目标 ZIP 对照时，更新器再生成的 build-origin.json 按四个字段核验（末尾换行不同），其余有效负载逐字节相同，更新后的源码重建七个 dist 文件与目标逐字节相等。使用的是**本版** configure，并非宣称旧版自身已经具备新版保护。

**明确边界**：未运行 Windows PowerShell 5.1/Windows Desktop、共享盘实访、AGY 真机点击、GPU/扩散模型、真实云节点或宿主通知投递。现有离线原生“更改选择器并保存默认值”没有实时设备证据，仍可能需要显式修正不合适的旧输入；本次修复的是预检/运行路径，不声称任意第三方节点都可自动改线。

# 第三十三轮：从模糊消息到可核实的任务和文件

连续任务第 19 轮，从干净提交 `61c3fa43a72d6a9d893a6b40434860e8bde74d85` 建立快照。基线 `git ls-files` 为 **400 项**：100 个 `src/`、20 个 `scripts/`、222 个 `tests/`、7 个已构建入口、19 个 `docs/`、32 个清单/CI/宿主脚本/规则/技能/示例/许可等。按调用链而非测试通过数分工；表中有些路径仅做了静态审阅，动态结论限于列出的场景。

| 分区和入口 | 本轮如何验证 |
| --- | --- |
| MCP / 代理：`src/mcp/{server,tools,scoped-registry,scoped-calls,call-scope,ui-bridge,workflow-catalog,queue-attach-receipt}`，其余目录/模型/节点/参数/边/文字投影；`src/merged/` 的 context、身份、receipts、submissions、projection、UI 事件、旧媒体、目录/节点策略。入口：stdio 初始化、发现、list/get/attach 和 MCP Apps 资源 | 两个基线进程读两条模板，首条读到 B，另一进程插入 C，旧 offset 又返回 B。新回归 `fresh19-mcp-saved-catalog` 覆盖原生/旧库分别写入、换筛选/视图/旧库、索引损坏、慢 Desktop 读取期间并发写入；过期或无法核实就不返回混合页。旧协调器使用真实基线二进制，不补造版本。人工接管增加设备约束；`jobs-queue-attach-r11` 核对不匹配时零设备操作，以及“尚未关联”和“已关联但回读中断”。 |
| 工作流：`src/workflows/{convert,graph,input-schema,params,conditioning,analyze,seed,outputs,parameter-page,connection-view,edge-draft,node-dependencies,reference-name,skillpack,transfer}`、`src/scoped/library/{graph,index}`；五个示例、导入、预检/运行、裁剪/导出和预设 | 旧版对保存的 MP3 图仅覆盖为 FLAC 时，仍携带仅属于 MP3 的 quality，实时预检拒绝。新 `fresh19-workflow-selector-effects` 同时预检原图、合法分支切换、显式不合法覆盖；核对提交的确切图和计划计数，预检不写 history。只删除有现场证据、未手动指定、非链接的旧标量；静态 dotted 输入、未知/歧义/离线声明和链接不猜。仍回归嵌套画布、分支、边版本、种子和预设；未运行第三方 Python 节点。 |
| 原生设备、任务、侧车：`src/comfyui/{client,discovery,queue-readback,system-stats,ws-monitor}`，`src/jobs/{job-manager,managed-batches,batch-terminal,text-retention}`，`src/shared/`、`src/store/store`、`src/sidecar/main` 和侧车清单。入口：连接/重连、WS 解码、submit/wait/reconcile、批次派发、文件归档、通知领取 | 基线用全设备队列为匿名 WS 预览认领别的客户端的 ID；另一条无 ID 错误能让自己的运行行提前失败。`fresh19-native-session-evidence` 用实际构建的侧车测试原 socket、其他 socket、缺少或重复的队列证据、匿名及精确失败/中断。接受明确的原任务错误；匿名提示最多做精确 history 核对。检查 ACK 恢复、断线、归档写入、批次与进程间锁。另在 `fresh19-store-delete-order` 注入删除时的索引发布故障：基线丢失 raw JSON；修后重开库读到原文件和版本。并发替换不被覆盖，不能恢复时留命名备份，不把真实断电报告成已测。 |
| 旧版受限服务、操作人和 Hook：`src/scoped/{contracts,configure,hook}`、`engine/{index,store,transport,text-output,types}`、`service/{broker,runtime,operator,gate,common,watcher,classic-route}`、`src/hooks/main`、`hooks.json`。入口：broker/peer、endpoint connect/update、同键提交/取消、系统 Hook 及配置器 | `tests/scoped/review/fresh19-{ws-welcome,catalog-budget}`：暂扣 welcome、错误 SID、两个同时连接、从已有设备切换时旧设备继续有效；连接未证实前零 POST、零预留。节点名按实际 JSON 字节计费，连续读回多字节名字且不重复、对超长行明确计数。另检阅服务选主、关闭、旧结果、绑定和通知领取。不会回传 SID 的非标准实现不再被当作就绪；具体类详情与广度目录分别测试。 |
| Studio / 内联卡：`src/ui/` 全部 17 项，含 studio、inline-card、rpc、device-queue、media、workflow-editor/revision/readback、batch/operator-readback、job-tools/text-output、node-candidate-review、submission-recovery、i18n/icons/styles。入口：构建后的两个 HTML，stdio resources/read → iframe；`tests/ui/pipeline-host.mjs` | Chromium 实际操作 A→B→A 搜索并撤回旧读取，基线停更，修后当前页回来并继续订阅。占满可用 RPC 槽，手输接管后换机/换输入，或快照选中后关抽屉；旧动作不发，当前动作恰发一次，保留已完成关联的回执。覆盖工具错误与晚到回执、任务卡、导入、媒体/终态读取。另从浏览器里的真正 Studio 点一键运行，经独立 stdio 和 stock CPU 生成唯一新 prompt，在资产灯箱解出 128×96 PNG；不是 AGY Desktop 渲染。 |
| 平台、设置、归档和文档：`src/config/{paths,updater,bundle-checksums,bundle-update,managed-backup}`；根/子 PS、CMD、`scripts/{build,test,package,package-snapshot,validate-plugin,verify/*,windows/*}`；CI、plugin/MCP/hook/sidecar 清单、package/锁、README/架构、技能、示例、许可与历史报告。入口：配置/更新、validate、manage install/inspect/uninstall、导出清单和 ZIP 解包 | 正式 AGY 的 strict 接受 `disabled:true` 的 MCP，已启用插件的列表仍显示 `comfyui`；基线安装检查据此误报 recognized。新 `fresh19-platform-launch-binding` 用独立 profile 真实安装两种配置，区分 intact/recognized；禁用、过滤和多余 launch/data binding 先由发行侧拒绝，不启动工具、不泄露变量值。正常配置和可选侧车分别核对。另查受管更新启用状态、选择 CLI、分支/SHA、回滚/校验表、包成员和 Windows 入口；本机只实际运行 Linux 原生 CLI。`collect-licenses.mjs --check` 核实 105 个包、82 份声明。 |

**安装与设备分开验收。** Linux x64 正式 AGY 1.5.28 在空 profile 中从解开的安装 ZIP 完成 install；`agy plugin list --json` 仅有启用的本插件，MCP 为 `comfyui`，另有 `comfyui-events`、`AGENTS.md`、`comfyui-studio`。管理器检查安装文件和真实登记，默认不装可选侧车定义。无登录、无 AGY 模型会话、没有通过 AGY 调用工具。测试结束卸载，官方列表不再出现该项。之后的 CPU 工作由独立 SDK 或独立侧车进程对安装路径发起：

- `AGY_BUNDLE_DIR=<安装目录> node tests/real/selected-outputs.mjs <ComfyUI目录> <Python>`：用 stock ComfyUI 0.48.0（CPU，独立目录）读取真实节点定义，并行校验原 MP3、合法 FLAC、显式遗留 quality 三份输入。无效预检不新增设备历史，真正生成仅增加一个确切 prompt；提交图是 FLAC 且无 quality。取回该行文件，PyAV 解出 **3,200 个全零单声道样本，16 kHz**，原 MP3 模板依然能校验。同时回归了内置 H.264、真实上传重名、选定输出、逐项归档和离线分块。
- `node tests/real/fresh19-native-execution.mjs http://127.0.0.1:PORT <安装目录>`：在独占、空 history 的 CPU 上并发提交 EmptyImage→SaveImage 和无效图片→LoadImage→SaveImage。前者返回 **64×48 PNG**，本机归档与 `/view` 完全相等；后者由真实节点 1 在执行阶段失败，无输出。设备历史恰两行，各自的 prompt、client 和 job 标记一致；任务不被重发，队列最终为空。直接启动已安装的侧车代码，通知关闭。
- `node tests/real/fresh19-scoped-ws-admission.mjs http://127.0.0.1:PORT <安装目录>`：受限 MCP 经精确 SID 欢迎消息连到 stock 设备，导入/验证并产生一张 PNG，幂等重放同一 job；非法模板不留提交预留。独立读取历史只看到一个新增 prompt，client/job 与回执匹配，队列归零。另从这份正式安装的 MCP 打开 Chromium Studio：点击运行只多一行 prompt，灯箱读取同一资产的 128×96 PNG；手输接管的错地址未登记任务，正确地址接管同一外部 prompt 并回读 604 B PNG，没有第二次排队。
- **剩余边界**：未验证 Windows Desktop、Windows PowerShell 5.1、GPU/大模型、第三方节点、真实 AGY 画面或通知投递。模拟了写盘异常与竞争，不等于物理断电；进程硬退出可能留命名备份，需要人工核实。监测到的连接证据是 stock 协议的一部分，自定义后端可能不提供。已保存模板目录的版本只对当前 MCP 进程/视图有效，旧协调器不提供同等保证；不得用缓存页替代运行时模板版本或设备约束。

**最终矩阵。** Node **22.15.0** 与 **24.22.3** 各在独立目录运行 `npm run verify`，启用 Chromium 158.0.8127.0、正式 AGY 验证器、真实 CPU 节点目录及基线协调器。每条 **920 项：912 通过、0 失败、8 条件跳过**；含类型检查、构建、全套测试、正式严格校验、两份 ZIP 的成员 SHA、共用字节及独立解压后的 stdio 握手。跳过项需要指定历史原版发行包，本机未找到，不以同版本重建包代替。第一轮联调发现一条旧 HTTP 切换测试用无任何欢迎消息的 WS 充当原健康设备；仅对正例补上 stock SID 欢迎消息，保留错误设备的 HTTP 断言，另有错 SID、缺 SID 和竞争测试。源码 ZIP 的本轮相关套件在解开后直接跑 **38/38**。两条独立构建因依赖链接路径不同，比较生成物时归一化 esbuild 的依赖来源注释，未冒称跨目录构建全字节相等。公开面仍是 45 个工具、2 个 UI 资源，没有更改插件版本。

# 第三十二轮：从回执的来源到批次的下一项

连续任务第 18 轮（独立起点 `457e37bc0f3ff2b2d39e3b666481f2089a9bbe75`）。依据 Git 索引盘点 **391 项**：100 个 `src/`、20 个 `scripts/`、213 个 `tests/`（含实机、浏览器、兼容和共享夹具）、7 个已构建入口、19 个 `docs/`、其余 32 个为 CI、清单、根脚本、许可、示例、规则、技能等。按路径和实际入口分工；下表区分静态阅读、受控故障与真实执行，不把跑过整套测试当成所有平台均已覆盖。

| 分区、已检查路径与入口 | 正常 / 故障 / 并发的证据 | 边界 |
| --- | --- | --- |
| `src/mcp/{server,tools,scoped-registry,scoped-calls,call-scope,ui-bridge}`；其余目录/分页、参数版本、边证明、队列回执、工作流摘要、文字投影；全部 `src/merged/`（身份、上下文、提交、回执、projection、目录/节点策略、guarded-ui、媒体、事件）。入口：stdio 的 listTools、工具调用和 MCP Apps | `fresh18-mcp-namespace-and-receipts`：一个已关联旧库的索引不可读，同时查询原生系统/队列和有/无限定来源的模板。基线连系统读取都被旧库解析错误覆盖；修后能读原生、保留新导入回执，没核清跨库同键时没有发 prompt。恢复后确认两库同名 ID、一次提交，以及带来源的删除和旧任务回执。受控旧媒体读回分别检查坏编码、类型、截断；去掉附件不丢元数据。 | 后置命名空间查询最多等 2.5 秒；旧库分页没有快照版本，不能识别所有保持总数且不重复 ID 的重排。两库没有跨库事务。 |
| 全部 `src/workflows/` 的 convert、graph、input-schema、conditioning、params、seed、analyze、outputs、parameter-page、connection-view、edge-draft、node-dependencies、reference-name、transfer、skillpack；`src/scoped/library/{index,graph}` 与五张示例。入口：导入、validate/run、图转换、裁剪、编辑和预设往返 | `fresh18-workflow-mixed-selectors`：纯扁平/纯对象兼容，显式 dotted 值即使写在父项前也优先；非选择器对象不误拆、重复/不活动分支拒绝。相同设备上并发做一对正确/错误预检；指明的 CRF 与设备历史、解码后的视频一致（下文）。原回归另查嵌套链接/环、输出与正负条件来源、精确大 Seed、修改期间的边预演、目录翻页、技能预设。 | 声明来自实时节点，未运行任意第三方或云节点；并发预检不等于并发 GPU 编码。 |
| `src/comfyui/{client,discovery,queue-readback,system-stats,ws-monitor}`、`src/jobs/{job-manager,managed-batches,batch-terminal,text-retention}`、`src/store/store`、全部 `src/shared/`、`src/sidecar/main` 及 Sidecar 定义。入口：connect、异步提交、wait/reconcile、批次循环、WS 解码和心跳 | `fresh18-runtime-sidecar-and-features`：保持同一 WS 连接，丢掉首项终态且历史迟到。只看见队列缺项时第二项不跑，等指定 prompt 历史后才继续；空闲/结束后无多余队列轮询。WS 心跳与界面不再复制随意扩展的能力对象，只保留已知有类型的标量；改一个状态快照不影响实际分帧协商。另查连接归属、定向取消、ACK 丢失、下载归档、观察者重启与写锁。 | 非终态工作仍须有可访问的原设备。没有实测共享网络盘或长任务 GPU 性能；真设备丢帧由本地中继控制，非自发网络故障。 |
| `src/scoped/{contracts,configure,hook}`、`engine/{index,store,transport,text-output,types}`、`service/{broker,classic-route,common,gate,operator,runtime,watcher}`、`src/hooks/main`、`hooks.json`。入口：Broker.call、run/cancel、回执、通知领取与关闭、Hook/CLI | `fresh18-scoped-runtime`：冻结类 GET 时关闭引擎，无 POST/预留；同键 POST/取消各有两个调用者，后加入者退出不改变先发操作。回执写盘故障后能原 claim 重试，重复登记拒绝；关闭时等尚未交接的领取释放。隐藏的图片先过滤再应用内联预算是已保持的行为，不计为新修复。另跑受限 session 的 stdio：真实 CPU 上传→LoadImage/SaveImage→12 段读回 411 B PNG，6 个像素一致；另一工作室不能重用该私有路径。forget 只删索引、不删设备文件。 | 受控存储失败不是断电遥测；通知结果在本地/模拟宿主验证，未投递到实际对话。 |
| 全部 17 个 `src/ui/`：studio、inline-card、rpc、device-queue、operator/batch-readback、workflow-editor/readback/revision、node-candidate-review、job-tools/text-output、submission-recovery、media、i18n/icons/styles。入口：Studio/任务卡两个 HTML 的实际 iframe | `fresh18-ui-control-visits` 用 Chromium + 实际构建 HTML：宿主切页使旧全机操作确认失效；占满调用槽后退出再回设置，旧安装不会派发；上传排队期间换机后只发送重新选择的媒体。另核对回执、已完成任务、资产切页、分块和恢复。设备控制测试等待父页确实收到 RPC，再检查仅一次和精确地址；关闭对话框本身不是发送凭据。 | 浏览器父页模拟 MCP Apps。未验证 Windows 桌面剪贴板、真实桌面布局/无障碍、已登录 AGY 或聊天附件交付。 |
| 全部 `src/config/`：paths、updater、bundle-update、bundle-checksums、managed-backup；根/内层 PS 与 CMD、`scripts/{build,test,package,package-snapshot,validate-plugin,verify/*,windows/*}`、CI、四类宿主定义、package/lock、规则/技能、README/架构、示例及许可。入口：configure --update、manage validate/install/inspect/uninstall、严格校验、两个 ZIP 解包启动 | 官方 AGY 的干净 profile 证实：停用→卸载→安装，同一包变为**启用**。新专项 `fresh18-platform-enable-state` 通过有提交绑定的更新 CLI 复现：停用时保留原收据与宿主状态，无法提供启用状态的旧管理器不会被请求卸载。另在“只检查”和实际卸载之间停用插件，带保护的升级卸载拒绝，独立的用户卸载仍成功。检查了锁、回退备份、Git 分支/SHA、校验表、归档成员、清单、兼容工具合同和两个 UI 资源。 | 文件完整性与宿主是否启用分开。外部 AGY 原生 CLI 与其他旧管理器不共用本插件的管理锁，不能承诺跨进程启用开关与卸载原子；未测 Windows AGY/PowerShell 5.1 或真实历史包升级。 |

**真实设备与安装的区别。** 在隔离目录从安装 ZIP 通过正式 Linux x64 AGY CLI 1.5.28 安装并读回：宿主的列表恰有一个启用的 `agy-comfyui`、唯一 MCP `comfyui`、`comfyui-events` Hook、`AGENTS.md` 规则和 `comfyui-studio` 技能；安装器核验收据及文件。默认没有注册可选 Sidecar。验证后卸载并确认列表无此项。未登录、未开 AGY 模型回合、未通过 AGY 调用任何工具。

- **安装后的 MCP**：从该安装目录独立启动 stdio，对 [ComfyUI 0.48.0](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a) 的隔离回环 CPU 后端运行 `tests/real/selected-outputs.mjs`。MP4/H.264 混合选项成功，冲突 MOV 不入队；设备历史中 CRF 是显式的 19 而非对象默认 35；PyAV 解出两帧 32×32，3 fps。另核对模型和节点目录、同名上传、嵌套画布输出像素、两个文件的离线归档及视频分段回读。可复跑：`AGY_BUNDLE_DIR=<已安装目录> node tests/real/selected-outputs.mjs <ComfyUI目录> <Python>`。
- **安装后的 Sidecar 二进制**：独立运行其导出入口，不打开宿主 Sidecar 开关。代理只丢首项的 `execution_success` 和 `executing:null`；HTTP、执行、历史、媒体均为真实设备。两项共两次 POST，WS 连接未换；精确历史补读使第二项继续，两张 64×64 PNG 的本地归档都与设备字节一致。条件复跑：`node tests/real/fresh18-sidecar-stale-batch.mjs http://127.0.0.1:PORT <安装目录>`，目标应为私有、空闲的 CPU 测试设备。

**双版本全量与可复跑证据。** Linux x64、Node **22.15.0** 和 **24.22.3** 分别从独立源码目录运行 `npm run verify`，两条都启用 Chromium **158.0.8127.0**、正式 AGY 的严格校验、隔离 ComfyUI CPU；均为 **898 项：890 通过、0 失败、8 条件跳过**。两轮均执行类型检查、构建、全套、安装 ZIP/源码 ZIP 全成员 SHA、共用文件相等、两次独立解包 MCP 握手。缺少指定原始 SHA 的 0.1.0/0.1.1/0.2.0 历史包，不用其他同版本包替代；历史 PS 迁移路径不能算通过。首次联调发现一条浏览器测试用对话框消失代替父页收到 RPC；改成等待**实际调用**后，在最终两条完整测试线上均保留精确地址/次数断言。另从源码 ZIP 解开后跑 `node --import tsx --test tests/fresh18-*.test.mjs`，新增 **20/20** 通过。共享固定依赖导致隔离构建中四个 JS 包只差 esbuild 的依赖目录名，两个 HTML 和 hook 字节不变；未声称不同目录的全部产物逐字节相同。公开目录仍是 **45 个工具、2 个 UI 资源**，未改变插件版本、发布或推送。

# 第三十一轮：从原始回执到两张实际归档的图

本系列第 17 轮，项目历史第 31 轮，基线 `4497cba39cfda11601a8ef9be77f8f017bcb8044`。从干净 Git 索引盘点 **382 项**：100 个 `src/` 文件、20 个 `scripts/` 文件、204 个 `tests/` 文件、7 个构建产物、19 个 `docs/` 文件和 32 个其余入口/配置/样例。下表按可观察行为划分，分别审阅、修改和复查；通过套件本身不是每个分支都上过真机的证明。

| 分区、路径和入口 | 正常、失败与并发证据 | 仍不能据此确认 |
| --- | --- | --- |
| MCP / AI 控制：`src/mcp/` 18 项（server、tools、scoped-registry/calls、call-scope、UI 桥、目录分页、版本和回执），`src/merged/` 10 项（context、submissions、workflow-identity、receipts、projection、guarded-ui、媒体/权限/事件）。入口为已构建的 stdio `listTools` 和 `callTool` | `fresh17-mcp-lookup-and-legacy-retry` 经有归属的真实 SDK 调用：单作业、两项批次、已关联旧库不可读时保留原生 ID；没有原生记录时给“不确定”；恢复可读后再核对。两个同时到达的已完成旧任务重试都不产生 POST；失败任务的明确重试可按原键找回。另跑显式 sessionKey、两库键冲突、关联媒体及批次停止。基线在旧库故障时丢掉本可返回的原生回执。 | 不能从本地预留证明设备收到任务。两个独立命名空间之间没有跨库提交事务；旧库不可读时不能排除重复。 |
| 工作流：`src/workflows/` 15 项（convert、graph、conditioning、params、analyze、outputs、input-schema、seed、parameter-page、connection-view、edge-draft、node-dependencies、transfer、skillpack、reference-name），`src/scoped/library/` | `fresh17-workflow-set-scope` 经真实 stdio 导入、读取和验证。基线中重用两次的子图被判为“三个活动 setter”；仅子图有同名 setter 时，根图会误用宽度 24。复测子图间隔离、祖先、同层歧义、最近源断开/禁用、不同扩展的同名键及 API 格式优先。相关测试覆盖有环图、分支和精确 64 位 Seed、分页期间编辑、设备切换、边草稿和预设往返。 | 参考 [KJNodes 实现](https://github.com/kijai/ComfyUI-KJNodes/blob/main/web/js/setgetnodes.js)与 [Easy Use 前端](https://github.com/yolain/ComfyUI-Easy-Use-Frontend)。未运行扩展本身；不了解的虚拟节点和未导出的私有前端状态不作推断。 |
| 原生 HTTP / WS / 作业：`src/comfyui/{client,discovery,queue-readback,system-stats,ws-monitor}`、`src/jobs/{job-manager,managed-batches,batch-terminal,text-retention}`、`src/store/store`、`src/shared/`。入口：run/get/wait、显式历史核对、媒体下载、批次恢复 | `fresh17-runtime-exact-media`：同名错目录、旧设备在 ACK 前更换 prompt ID、失败作业的迟到输出、下载第一张期间才看到第二张。对照版本的三种 stdio 反例都过早确认；修复后旧快照不封存，后续完整历史恢复两个目标，不重复 POST。另测陈旧进度合并和证据数量上限；原回归检验队列名次、WS 重连/无归属帧、HTTP 挂载点、任务取消与批次重启。 | 指纹核对有限的已观察条目，不证明未知或超过上限的文件齐全。部分历史和延迟时机由受控设备制造；真实设备仅验证正常多文件输出。 |
| 旧工作室及 Sidecar：`src/scoped/{contracts,engine,service,configure,hook}`、`src/sidecar/main`、`src/hooks/main`、`hooks.json` 及 watcher 定义。入口：经 broker 的 get_outputs、read_completion、恢复和领通知 | `fresh17-scoped-history-readers`：旧版已撤回的读者仍等冻结的历史 HTTP，四个不同任务发出四个并行请求。现版完成回执继续读，离开的输出列表及时结束；归档预算只发两个，不向设备查询已放弃的排队读取，新的读取可重新获得该作业。另测同键重放、设备切换、精确定向取消、关闭中落盘、通知关停/重绑和一次性交付状态。 | 限额按引擎；不是所有到设备的 HTTP 都限两个。真实宿主未启动通知服务；AgentAPI 测试使用替身，不声称消息投递到真实对话。 |
| Studio / 内联卡：`src/ui/` 17 项（studio、inline-card、job-tools、rpc、设备/批次、编辑/回读、媒体/文字、图标/样式等），两份生成 HTML，MCP Apps 宿主入口 | `fresh17-ui-action-evidence` 用 Chromium 加载已构建的 iframe。基线上，从提交结果打开的卡在重跑后会被迟到结果抢回；占满三个调用槽、关掉预览，仍能看到稍后发出的移除请求。现版查实际派发及回执；覆盖同 ID 换产物、模糊/矛盾的删除回执、显式新目标、原生完成和旧任务失败的重试按钮。另测关闭视图、设置授权变动、分帧图片与队列回读。 | 浏览器父页受控；未测真实宿主的剪贴板、对话附件交付或 Windows 桌面窗口。 |
| 配置/安装/发行：`src/config/` 五项，`scripts/{build,test,validate-plugin,package,package-snapshot,verify/*,windows/*}`，根/内层 PowerShell 与 CMD、清单、CI、锁文件、规则/技能、示例/许可证/说明、dist | `fresh17-platform-cli-selection` 等通过含空格的非标准绝对路径使用正式 AGY：配置更新前的校验、默认及可选定义、安装识别、受控安装失败后恢复原收据与来源字节。无效覆盖不走 PATH；旧管理器不支持该名称则停在暂存，不先卸载。复查分支/提交锁、校验表、解包成员、备份/回滚、独立 MCP 握手和归档共用字节。Windows CI 增加便携测试。 | 更名路径与回滚实际在 Linux 运行，安装失败由夹具注入。未执行 Windows AGY、PS 5.1、Explorer、原生目录锁、GPU、模型或真实历史安装包升级。 |

**独立真机。** 从安装 ZIP 安装到隔离配置后，用 SDK 启动**已安装的** MCP，与[官方 ComfyUI 0.48.0](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a)（仅 CPU、无模型、禁用第三方节点）通信。根及两个重复实例的三个输出逐像素为黑色，尺寸分别是 **64×12、24×12、48×12**；试用不可见的兄弟变量时，队列和历史都没变。另一项作业以 `batch_size=2` 经**一个** SaveImage 输出两个 32×40 PNG：分别核对设备文件名、每张 1,280 个 RGB 像素，停机后从 MCP 归档取回的两份完整字节与设备一致。还复验选定输出、嵌套反相、深层重路由、同名二次上传、失败前的部分产物、离线 PNG/FLAC 和 H.264 分块。可复跑：`AGY_BUNDLE_DIR=<安装路径> node tests/real/selected-outputs.mjs COMFY_DIR PYTHON`。

**正式宿主。** Linux x64，按[官方 AGY 发布入口](https://antigravity.google/download)取得 CLI 1.5.28 并对照其发布清单核验 SHA-512。对解开的发行 ZIP 执行安装、`agy plugin list --json`、`inspect` 和卸载：安装列表恰有一项启用的 agy-comfyui，唯一 MCP 为 comfyui，规则 AGENTS.md、Hook comfyui-events、技能 comfyui-studio 均由宿主识别；收据验证通过，默认不安装可选 Sidecar，卸载后不再登记。没有登录、没有通过 AGY 发起模型或工具回合。

**发行回归。** Linux 上分别用 Node **22.15.0** 和 **24.22.3**、Chromium **158.0.8127.0**、正式 AGY 严格校验与隔离 CPU 后端运行 `npm run verify`。两轮均为 **878 项：870 通过、0 失败、8 条件跳过**，类型检查、构建、两种 ZIP 的逐文件 SHA、共同运行文件一致性及各自独立解出的 MCP 握手通过。8 项需要未提供的原版历史包（0.1.0/0.1.1/0.2.0）；没有用重建包冒充旧版。单独解开本轮源码 ZIP、外接锁定依赖后运行 `node --import tsx --test tests/fresh17-*.test.mjs`，**21/21 通过**。公开工具 45 个、UI 资源 2 项。本轮未发布版本。

# 第三十轮：从设备目录到公开校验与安装收据

本次连续审查第 16 轮；接续项目历史编号 29，不覆盖较早的第 16 轮。基线 `8030784feacca1b654a5eede5adff9f65828a878`。从 Git 索引盘点 **377 项**：100 个 `src/`、20 个 `scripts/`、199 个 `tests/`、7 个已构建文件、19 个 `docs/`，其余 32 项包括四种宿主配置、规则/技能、样例、PS 入口和 CI。按入口分为五条独立代码与测试分区，再在同一提交候选上串行验收。列为“审阅”不是声称每条分支都用真机执行过。

| 范围和文件 | 审阅/执行的场景；没有覆盖什么 |
| --- | --- |
| `src/mcp/` 18 项（server、tools、scoped 注册/分发、call-scope、ui-bridge、目录/模型/节点/参数/回执/媒体文字与 UI 摘要），`src/merged/` 10 项（context、projection、workflow-identity、submissions、receipts、guarded-ui、ui-events、目录/节点授权和旧媒体） | 检查 stdio 注册、显式旧工作室和原生参数转换、前台撤回、目录/节点版本、作业归属和已关联媒体边界。新 SDK 用例涵盖双入口撤回、目录 v2→v1、HTTP 不可证实、保持同名数的目录改动、A→B→A、中止续页、缺少可信当前会话 ID、选定独立输出。兼容媒体的旧分片仍不是文件内容版本证明。 |
| `src/workflows/` 15 项（graph、convert、conditioning、analyze、outputs、params、input-schema、parameter-page、seed、connection-view、edge-draft、node-dependencies、reference-name、transfer、skillpack）及 `src/scoped/library/{graph,index}`、`src/comfyui/discovery`、5 张示例图 | 审阅 UI/API/子图转换和裁剪、输出/提示词来源、动态选项、模型/精确 Seed、媒体引用、编辑/依赖和发现。基线本地校验对两个互引 ImageInvert 节点报 valid:true 和空问题表，SaveWEBM/SaveLatent 报没有输出。修后明确报真实回边，长 12,000 节点纯结构检查不爆栈；孤立的环不污染已证明的独立执行分支。显式选输出仍依赖实时声明，不把自定义节点当成已测试。 |
| `src/comfyui/{client,queue-readback,ws-monitor,system-stats}`、`src/jobs/{job-manager,managed-batches,batch-terminal,text-retention}`、`src/store/store`、`src/shared/` | 审阅 HTTP 挂载探测/写前检查、队列排名、WS 归属、幂等和状态修复、媒体/文字留存、锁与通知领取。真实回环 HTTP 夹具阻塞首次队列读及后续挂载发现：撤回后没有清队列/中断 POST。历史不是对象或所给元组不符时不预留编号，正常记录可关联。已派发的网络操作不冒充可撤销事务；未测试多机共享文件系统。 |
| `src/scoped/{contracts,configure,engine/*,service/*,hook}`，`src/sidecar/main` 和可选定义 | 审阅旧服务权限与关闭顺序、订阅、队列/历史重连、持久化、会话绑定和通知领取。公开引擎的 HTTP/WS 夹具证明离开原设备后不会凭旧 WS 成功提示完成任务，重选原地址也不会续用旧的取消前置检查；新操作可在原设备正常核对。旧工作室服务本已有“有作业后不改绑定”的额外约束；不把引擎反例夸成该服务的公开切机能力。未发起真实 Sidecar 投递。 |
| 全部 17 个 `src/ui/`（studio、inline-card、job-tools、rpc、device-queue、工作流编辑/回读、批次、媒体、提交恢复、文字/候选、翻译/图标/样式），`src/hooks/main`、`hooks.json`、`rules/` 和技能 | Chromium 用真实构建的 HTML 与受控 MCP Apps 父页，核对调用槽满后离开队列、外部作业换提示或换设备、对“结果未明”的单项主动回读、通知草稿/分页变化、同 ID 归档换文件。5 项专测均以是否真的派发及其确切参数作证。Hook 的 stdio 界限、bind_chat 和受限卡另有回归；不把测试父页当已登录 AGY。 |
| `src/config/{paths,updater,bundle-checksums,bundle-update,managed-backup}`；根 PS、所有 `scripts/`（Build/Test/包快照/校验/Windows 管理、恢复、探测、验收脚本），`.github/workflows/ci.yml`、package/lock、manifest/示例/文档/许可证、发行 dist | 核对更新分支/提交与恢复、Git/源码包成员、SHA 清单、真实启动入口、注册收据及默认/可选 Sidecar。旧基线的三个失败场景（损坏清单本地诊断、错误 Sidecar 接线、官方失败原因丢失）已分别证明；Node 24/22 的平台定向各 21/21。Windows CI 增加相关便携测试。本轮未在 Windows/PowerShell、实际 AGY 图形界面或 GPU 上运行。 |

**独立设备证据。** 固定[官方 ComfyUI 0.48.0](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a)，临时 HOME，隔离回环 CPU，不装模型，禁用第三方节点。从 SDK 启动 stdio，在 [Desktop 用户目录接口](https://github.com/Comfy-Org/ComfyUI/blob/96489a738aa2b10cf8505d63348543d5d9e0595a/app/user_manager.py)实际保存第二个名字，旧文件名版本即失效；重读两个单项分页与设备文件名一致。真实节点声明下，两个互引 ImageInvert 的预检返回恰好一个 `GRAPH_CYCLE` 及其 `image` 输入；设备历史仍为空。首轮预验发现公开入口虽拒绝该图却丢失具体原因，修复了这条路径才通过。独立执行还核对嵌套反相图 4,096 个白像素、4,929 个虚拟节点折叠、两个同名上传、部分失败前的产物、离线 PNG/FLAC 及按版本五段还原 2,123 B 的三帧 H.264。入口：`node tests/real/selected-outputs.mjs COMFY_DIR PYTHON`；通过 `AGY_BUNDLE_DIR` 可指定要验证的实际安装目录。

**宿主与包。** 正式 Linux AGY CLI 1.5.28 在新临时 profile 从解开的安装 ZIP 安装、列举、核验并卸载：一个启用的插件、唯一 MCP `comfyui`、`comfyui-events`、规则 `AGENTS.md` 与技能 `comfyui-studio`，安装收据验证通过。默认不带可选 Sidecar；另一次主动包含定义的安装/识别/卸载也通过，未启用或调用 Sidecar。没有登录、开展 AGY 模型回合或通过 AGY 调用插件。上述 GPU 无关的 ComfyUI 试验从已安装的那份 bundle 独立启动 SDK；这不能证明已登录的 Windows AGY 与 ComfyUI 联合运行，也不证明真实会话收到通知。

**两条发行回归。** Linux 上使用最低支持的 Node 22.15.0 和 Node 24.22.3、Chromium 158.0.8127.0 分别运行 `npm run verify`。两条均为 **857 项：849 通过、0 失败、8 条件跳过**，含类型检查、构建、官方严格校验、两包文件 SHA、共用条目一致和各自独立解压的 MCP 启动/握手。8 项依赖本机欠缺的原版历史 ZIP，没有用重建包代替。首次 Node 24 在既有“输入已修改”测试失败：新提示语改写了用户可见的原提示。保留旧提示并说明设备变化后，原测试与新增浏览器专项均通过；两条完整终验使用同一份修复后源码。没有加超时、禁用浏览器或改掉旧测试。

本轮追加源码包专项，从新解出的源码 ZIP 外接锁定依赖，**27/27、0 跳过**；解出的安装 ZIP 经上述正式 AGY 安装与真实 CPU 检验。公开目录为 45 项工具、2 项 UI 资源；本轮未发布新版本或开设额外 MCP 服务。

# 第二十九轮：从设备选择到实际输出

基线 `3299bf9726c410dcceae31d3a1fb691053f913c6`。重新盘点 Git 中 372 项：100 个 `src/`、20 个 `scripts/`、194 个 `tests/`、7 个已构建文件、19 个 `docs/` 和 32 项其余材料。独立分工修改，各自以旧版反例检查；整合侧验证共同的发布入口。矩阵区分代码审阅、本机协议夹具、Linux 正式 CLI、真实后端，以及并未测试的平台。

| 范围 | 查证场景、结果与边界 |
| --- | --- |
| `src/mcp/` 全部 18 项：server、tools、原生与兼容注册/分派、关联上下文、UI bridge、目录/节点选项/模型/版本/接线/任务及文字回执 | 注册、资源可见性、原工作室权限、取消、切机、签名、页令牌与重试。8 项反例在基线全失败。两个只读面板读取可在撤回后退出；A→B→A 不能复用旧实时页或存变体凭据；校验/运行不再把过期检查带到留号和派发。专项及相邻 MCP 用例 46/46。模型工具和资源没有扩容。 |
| `src/workflows/` 全部（graph、convert、conditioning、params、analyze、outputs、input-schema、parameter-page、seed、connection-view、edge-draft、node-dependencies、reference-name、skillpack、transfer）、`src/comfyui/discovery`、`src/scoped/library` 与五份示例 | API 输入优先、画布和子图边/插口、动态分支、提示词来源、准确大 Seed、选定输出、编辑/另存、技能包媒体名、端口发现与挂载探测。4 项基线反例：4,990 节点的合法画布溢出，重复源槽误报环，仅通过清零节点的文本被错误承认为通用提示词，工具也接受该错误覆盖。修后真环仍被拒，60 个输出共享链可还原，明确文本插口仍可预检；邻近工作流 31/31。关于清零只依据[官方节点实现](https://github.com/Comfy-Org/ComfyUI/blob/96489a738aa2b10cf8505d63348543d5d9e0595a/nodes.py)，不假设任何自定义节点行为。 |
| `src/comfyui/{client,queue-readback,system-stats,ws-monitor}`、`src/jobs/`、`src/store/store`、`src/sidecar/main`、`src/shared/` | HTTP 写前检查、精确队列/历史、WS 身份、裁切/离线归档、跨进程记录、批次与 Sidecar 通知。3 个真实回环 WS 反例在基线全失败，修后 3/3；相邻协议、持久化、侧车和设备证据组共 73 项通过。依据官方[队列计数](https://github.com/Comfy-Org/ComfyUI/blob/96489a738aa2b10cf8505d63348543d5d9e0595a/execution.py)与[节点进度状态](https://github.com/Comfy-Org/ComfyUI/blob/96489a738aa2b10cf8505d63348543d5d9e0595a/comfy_execution/progress.py)。不从队列空推导终态，旧协议匿名帧仍只在归属唯一时尽力展示。 |
| `src/merged/` 全部（工作室上下文、目录/节点策略、媒体投影、收据、提交、UI 事件和身份）；`src/scoped/{configure,contracts,hook,engine,service,library}` | 检查旧协议设备所有权、排队/取消/恢复、读写锁、缓存目录、授予路径、资产隐藏和持久化。隔离 Broker 在真 HTTP/WS 夹具上复现 4 项：直接连接和设置修改的 HTTP 等待、候选 WS 握手及定向发现中止；握手前弃用候选不拆原连接，回退使用已记录的地址而非要求旧设备在线，不把取消上传误报成功。兼容子树 145 项，139 通过、6 项条件跳过。明确 sessionKey 的旧接口仍不能证明两次分段取文件读的是同一版本。 |
| 全部 `src/ui/`（Studio/内联卡、RPC、队列/作业/工作流/媒体、界面与翻译）、`src/hooks/main`、`hooks.json` | Chromium 的受控宿主验证：离开再回、失败条目同数量换 ID、切页前已点击但桥接槽位排满、丢回信后暂停再查原键。在发出请求前重核所见对象，查回路径只读，后台不会因此另发一批。UI 约束不等于服务端原子比对。另有已知缺口：原生整机清队列和中断保留端点检查，但底层方法未接入每次 MCP 请求的取消信号，不能把调用方退出当作「设备一定没收到」。 |
| `src/config/{paths,updater,bundle-checksums,bundle-update,managed-backup}`，PS/CMD 启动，`scripts/{build,test,package*,validate-plugin,verify/*,windows/*}`，CI、包与锁清单、宿主清单、样例、规则/技能、README/架构/版本/宿主与历史说明、许可证 | 核对目录范围、Git/ZIP 更新与回滚、原生注册名称/收据、可选 Sidecar、公开工具/资源、包内容和两条 CI 平台入口。实测旧版能用官方 CLI 安装一套名为 comfyui-events、实际不匹配 bind_chat 的配置，而且 inspect 报 recognized。现版在安装前拒绝；模拟既有一致收据则为 verified + unconfirmed，仍可无改动卸载。安装专项及相邻用例 9/9。没有改变操作系统配置或安装依赖。 |

**发行文件与实机。** 正式 Linux AGY CLI 1.5.28 在新 profile 从安装 ZIP 安装、列举、核验并卸载。列表恰有一个启用的 agy-comfyui、一个 comfyui 服务、AGENTS.md、comfyui-events 和 comfyui-studio；收据与安装字节一致，未安装可选 Sidecar。不登录、不发起 AGY 回合，也不通过 AGY 调用工具或发送通知。

独立 MCP SDK 启动上述安装的 stdio，接入隔离的[官方 ComfyUI 0.48.0 CPU](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a)。先读取官方 `ConditioningZeroOut` 输入、输出类型；只通过它传递的文本未获通用别名，明确插口仍可预演，设备历史为空。另把 4,929 个 Reroute 连接在 EmptyImage 和 SaveImage 之间：回读只含两个可执行节点，实际历史精确增加一项，PNG 解码后的 32×32 共 1,024 个 RGB 像素全为预期的 `#28476a`。这项运行不加载权重。还对照了嵌套反相图的 4,096 个白色像素、部分失败前的 PNG、两次同名上传、指定历史删除、离线 PNG/FLAC、五段还原 2,123 B 的三帧 H.264、兼容小图整件读回与大图不交付不可靠片段。复跑入口为 `node tests/real/selected-outputs.mjs COMFY_DIR PYTHON`，`AGY_BUNDLE_DIR` 可指向隔离安装目录。

**平台边界。** [2026-12-10 GitHub CI：上一轮远端 1e21b18](https://github.com/zhu748/agy-comfyui/actions/runs/48528660939) 的 Linux Node 24、精确 Node 22.15.0 和 [Windows 安装/打包作业](https://github.com/zhu748/agy-comfyui/actions/runs/48528660939/job/149090007790) 全部通过。这是上一版在 Windows 托管运行器上的证据，不是本轮尚待同步的远端结果，也不是 Windows 原生 AGY 界面、实际通知、GPU 或第三方节点测试。

**全量回归和包验证。** Linux 上分别使用最低支持的 **Node 22.15.0** 和 **Node 24.22.3** 运行 `npm run verify`；两条都完成类型检查、重建、**830 项：822 通过，0 失败，8 条件跳过**、正式 CLI 严格验证、逐文件 SHA 比对及两份 ZIP 分别解压后的 MCP 握手。保留真实 Chromium 158.0.8127.0、官方 CLI、旧上游源码样本和独立 CPU 节点目录。8 项缺本机没有的历史原版 ZIP（旧预设、作业、协调器以及升级/回滚），未以重建包充数。另从全新解出的源码 ZIP 外接同一份锁定依赖，包内本轮 23 个专项加 5 个安装用例 **28/28**；安装 ZIP 另经上述真实 CLI 和 CPU 检查。公开目录仍为 45 个工具、2 个 UI 资源。

早先把两条完整环境、浏览器和 CPU 验收一起跑时，Node 24 有 14 条、Node 22 有 9 条浏览器用例报 `Page crashed` 或 `Target crashed`，不记作通过。保留当次结果，最终两条分别运行，每条将测试并发数设为 2，全套复验通过；没有禁用浏览器、缩减断言或把失败改为跳过。

# 第二十八轮：从编辑目标到设备和宿主的回读

基线 `0d7d8ec8e3d192de89c4120f8fe974238efb9e78`。按 Git 索引重新盘点 367 项：100 个 `src/`、20 个 `scripts/`、189 个 `tests/`、7 个 `dist/`、19 个 `docs/` 及 32 项其他材料。五条独立分区各自检查并修复，由集成侧复查安装、CI 和发行。下表区分读过的文件、可重复的场景和仍缺的实机证据；并非把第三方实现或所有平台都列作已验证。

| 入口与文件 | 审查情景、反例及测试 |
| --- | --- |
| `src/mcp/{server,tools,scoped-registry,scoped-calls,call-scope,ui-bridge}`、目录/节点/版本/接线/队列回执/文本分页模块及全部 `src/merged/` | 检查工具声明、生命周期、原生/已授权旧协议分派、跨会话不可见、图与媒体来源、确认/重试、取消/提交语义、输出路径和片段。经 MCP SDK，模型删除在锁内核对模板版本；本地导入 JSON/ZIP 的取消或切机不再被当成“设备离线，照常保存”。保留真正离线导入和旧 Studio 成功回执格式。`round28-mcp-delete-and-import` 基线 0/6；修后 6/6。桥接、旧资料读取和准确审批的邻近测试另跑。 |
| 全部 `src/workflows/`、`src/scoped/library/`、五份 `examples/*.api.json` 及示例说明 | API 图优先、根图/子图边的归属、输入槽类型/动态分支、UINT64、输出裁剪、接线草稿、模型/节点声明、预设往返和技能文件。对可辨认输出追踪活动输入；不能将断开节点或明确的负向分支猜为正向。保存元数据不能凭空恢复旧输入或覆盖已经连线的插口；按精确插口编辑仍支持。测试 `round28-workflow-target-proof`、原有图/编辑器/兼容库。此前两份夹具把实际未连接的编码器写成活动正向提示词：一处改验备用插口，一处把本就应参与输出的模拟输入接好；仍校对原文本值、改变的节点和未生成任何作业。 |
| `src/comfyui/{client,discovery,system-stats,queue-readback,ws-monitor}`、`src/jobs/*`、`src/store/store.ts`、`src/{sidecar,shared}/` | 原设备路由、节点/模型发现、上传回执与媒体分段、WS 心跳/预览、堆队列、重连、批次终态、存储写锁和通知归属。新测试模拟监听建立窗口/漏事件、空 200/204 历史和 ENOTSUP，再由第二个存储实例真正落盘。旧版 6 项中有 5 项失败；修后 6 项通过，包含正确取消与正常监听的对照。存储、媒体归档、文本预算等邻近测试 114/114；未假称在实际网络磁盘测过。 |
| `src/scoped/{engine,service}/*`、contracts/configure/hook 和兼容库入口 | 审查 Broker 仲裁、公平排队、读写授权、WS 及 HTTP 恢复、上传/历史媒体、终态持久化、Sidecar 与通知。滞后的全量节点目录/系统读取可单独取消，不牺牲同读者；交付输出路径前核对目录许可与所选子树。新增 `tests/scoped/review/round28-device-reads` 5 个基线反例；两个支持 Node 版本均 5/5。没有用已登录的宿主会话来模拟权限。 |
| `src/ui/*`、`src/hooks/main.ts`、`hooks.json`、Studio/卡的 HTML | Studio 的生成、查单、导入、上传和精确审批；内联卡、分页目录/批次/文字/媒体、RPC 父框架、Hook 的事件范围和去重。真实 Chromium 的测试宿主复现：A→B→A 后普通成功或找回成功都会错误跳页；延迟读取的 JSON 和 ZIP 也会写入。修后原意图保留、新视图不被替换、过期文件未写，新选择仍可导入。视觉排版并非逐像素对照；非原生 AGY UI。 |
| `src/config/{paths,updater,managed-backup,bundle-update,bundle-checksums}`、PowerShell/CMD、`scripts/{windows,verify}/*` 与构建/测试/打包/验证入口、CI、清单/锁文件，规则/技能/README/架构/许可证 | 复查端点/本地目录、受管收据、Git/ZIP 更新验证及回滚、两包公共文件与 UI 资源、历史发行对照和诊断脚本。预检测试用真实 stdio 进程分别撤掉工具/隐藏工具/给错误能力声明；旧版会接受没有媒体读取工具的服务。新版还保留面板专用工具不可见、必须有原生/兼容 URI、从包真正读取两个 UI 的原检查。版本清单、归属、许可证和示例均列入发行文件核验，未重新做外部许可证法务审计。 |

**CI 专项。** [旧提交 Linux Node 22 失败记录](https://github.com/zhu748/agy-comfyui/actions/runs/48525130885/job/149077741134)：原 Chromium 测试超出 30 秒。本地用精确 Node 22.15.0 和 Chromium 158 单跑基线不复现同一超时，不能断言 GitHub 当时卡在哪一步。查到旧测试无期限等 RPC，且其“恢复不跳页”可在实际回复被消费前通过。改用明确的已选按钮、有期限的请求屏障和回复后的状态刷新信号，仍用 30 秒总期限。A→B→A 两个真实回归在原版稳定失败，修后并发浏览器验证通过。

另查 [旧提交 Windows 便携测试步骤](https://github.com/zhu748/agy-comfyui/actions/runs/48525130885/job/149077740705)。在临时副本中让 junction 更新测试的第一次读取返回无效清单：原夹具已经报告失败，Node 22 进程仍留着回环监听器，7 秒外部期限终止（124）；修后同一故障正常退出（1），原来应当失败的断言没有改成成功。目录别名进程的收尾改为先关闭子进程再删其工作目录，同步子命令及 MCP 读取各有独立截止，Windows CI 此步骤也有上限。这个实验证明一种真实挂起路径，并不证明它就是该远端步骤的原因。

**完整回归。** 在 Linux 的 Node **22.15.0** 与 **24.22.3** 上分别运行完整 `npm run verify`，两次都启用 Chromium 158.0.8127.0、官方 CLI 严格校验及隔离真实设备声明。**每次 805 项：797 通过、0 失败、8 条件跳过**；不将两次相加算作不同用例。跳过的是依赖未提供的历史原版包的预设、恢复、跨版本兼容及升级回滚。两条流水线均从类型检查走到构建、两包成员/散列核对、公共内容字节一致及独立解压启动。CI 的两个 Linux 版本现在都明确执行 Chromium 启动检查，不依赖跑机恰好预装的浏览器。从独立解压的源码 ZIP，仅外置相同锁定依赖，再跑本轮新增用例及相关宿主/发行预检：38/38。

**官方安装与独立设备，不混用证据。** 官方 Linux AGY CLI 1.5.28 在空临时配置中，从解开的安装包实际安装；官方列表只有一个已启用的 `agy-comfyui`，带 `comfyui` MCP、`AGENTS.md`、`comfyui-events` 和 `comfyui-studio`，已安装字节的收据核验通过，未选装 Sidecar，卸载后列表不含此插件。没有登录 AGY，也没有让它运行助手回合或调用工具。另用标准 MCP SDK 直接启动已安装的 stdio 入口，连接隔离的[官方 ComfyUI 0.48.0 CPU 后端](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a)：脱离输出的 stock 编码器不接受通用别名，精确编辑计划只变该节点；保留修改的说明，旧版本删除被拒，复读新版才可删除，设备历史始终为空。随后另验真正的生成与回读：4,096 个反相像素、同名上传后设备改名且读回原字节、部分失败保留此前的 16×16 PNG、PNG/FLAC 和三帧 H.264 断机后按固定版本读回。可用 `node tests/real/selected-outputs.mjs COMFY_DIR PYTHON` 复验；不是 Windows 原生、GPU 模型、第三方节点或真实对话通知实测。

# 第二十六轮：从原始回执到可核对的媒体

基线 `91035aa890b80adbee13650506c296ec1b2625a6`。重新按 Git 索引盘点 **347 个文件**：99 个 `src/`、18 个 `scripts/`、172 个 `tests/`、7 个 `dist/`，另核对清单、启动器、CI、规则、技能、示例、许可和文档。五条独立审阅线分别检查 MCP、工作流、原生运行时、兼容运行时和 UI，整合时另查打包/安装；没有把某个修复的回归当作整仓覆盖。

| 分区、文件和入口 | 检查过的场景与结论 |
| --- | --- |
| `src/mcp/`：server、tools、scoped 注册和分发、call-scope、ui-bridge、目录/参数/回执/固定版本、文字视图；`src/merged/`：context、guarded-ui、projection、身份/策略、提交与事件 | SDK 经实际 stdio 创建工作室、恢复关联、留出原任务 ID、等待延后的设备 ACK。修前同一回执上“待确认”与“已排队”矛盾；现查单、详情、列表、Studio 均不早报，设备确认后可按 queued 筛出。相同名称、类型及大小的 260 KiB 输出中途变化，旧桥接读取两次，现单次完整返回；440 KiB 只返回大小。显式旧 RPC 未新增分片版本保障。另覆盖匿名/跨会话拒绝、绑定/撤销、分段游标、设备与图版本中途变化、输出归属和目录许可。 |
| `src/workflows/`：graph、convert、conditioning、params、analyze、input-schema、seed、outputs、接线/依赖、transfer、skillpack；`src/scoped/library/{graph,index}.ts`，全部 5 份实例 | API/画布、子图/旁路、双端连线、条件和输出槽、动态声明、UINT64、模型选项、选输出裁图、预设和库文件。新夹具：孤立采样器连 1，输出采样器连 3；旧版 `positive_prompt` 改 1，新版原生/旧库均识别 3，实际 stdio 导入、参数页、变更计划只改 3。覆盖无输出片段与未知/设备肯定或否定的自定义输出。五份示例均能静态解析，不意味着机器有相应模型。推断不为历史模板自动迁移别名，不在运行时按已选输出擅自重命名字段。 |
| `src/comfyui/{client,discovery,queue-readback,system-stats,ws-monitor}`，`src/jobs/`，`src/store/store.ts`，`src/{shared,sidecar}/` | 根和 /api 路由、探测、流量/范围限制、WS 断线与解码、留号/恢复/队列排序、批次终态、归档/文字上限、锁及通知。四个新反例/对照：地址推测记录遇到同号 WS / 裸历史，定向取消和整机中断的目标校验，整机已清空但本地仍未证实的记录，以及带有效三项标识的正例。跨设备数据未混入归档、拒绝项未 POST；两次独立 HTTP 观察之间的设备变化不是原子操作。 |
| `src/scoped/` 的 configure、contracts、hook、engine/{index,store,transport,types,text-output}、service/{runtime,broker,gate,watcher,operator,classic-route,common} | 双 Broker、租约和写关卡、断线恢复、撤销/重投限制、终态归属、旧档、Sidecar 绑定/通知认领。四个新回归：磁盘写失败不隐藏媒体、后续无关设置写不偷带失败的变更；两次并发移除仅一版，范围取回及整文件回退都不返回已移除的媒体；未知扩展名不再连带吞掉同条历史中的有效 PNG。无设备文件删除、没有真实对话投递。 |
| `src/ui/` 的 Studio/内联卡、rpc、media、编辑器与任务/批次/设备/文本读回、i18n/CSS；`src/hooks/main.ts`、hooks.json、规则及 Skill | 编译 HTML + Chromium + 真实 stdio/模拟 HTTP/WS：标签往返时暂缓本地读文件、用户手改时暂缓远端回信；旧版两项皆失败，新版分别不发送/不覆盖。详情和图库对同一关联输出使用同一保护；小文件可实际解码，大文件不显示不可信图片、不发送附件，路径按钮仍在。原生多段须固定媒体版本；进度卡不多取媒体，Hook 依据原会话与未决任务提示。浏览器桥接不等同原生宿主。 |
| `src/config/{updater,bundle-update,bundle-checksums,managed-backup,paths}`；全部根与 scripts 下的 PS/CMD、build/package/test/validate、windows 和 verify 脚本、CI、清单/锁文件及说明 | 更新的目标端点/分支/目录、事务和回退、安装收据与源目录、包内资源绑定及历史资料。实际从旧源码 ZIP 移走音频示例再重打：旧版两包都成功且丢失示例；修后明确报缺哪个文件，原 ZIP 的 SHA 不变。Git 与发行清单均覆盖缺整棵子目录；已暂存的有意删除允许。另从目录别名启动源码 ZIP：原来 stdio 静默退出、普通路径正常；当前实际 MCP 握手、Hook 输入、诊断 help 和无效目录的非零校验均通过。此修复只决定直接调用的入口是否运行，不授权安装器跟随链接。 |

**全库与双包。** Linux、Node 24.22.3、Chromium 158.0.8127.0，`npm run verify` 完成类型检查、构建、**752 项：744 通过、0 失败、8 条件跳过**、官方严格清单检查、两份 ZIP 的逐文件 SHA、共同文件内容一致及分别解压的 MCP 握手。8 项缺少原始旧发行包：0.1.0/0.1.1 的预设、挂起任务、旧协调器，以及三款历史安装包的升级/回滚。未用自行重建包顶替。另从源码 ZIP 的解压目录（外置同一份锁定依赖）运行本轮 17 个专项，全部通过。实际发现目录别名入口故障后按相同别名重新验收，而非换成规范路径绕过去。

**官方宿主安装识别。** 用官方 Linux AGY CLI **1.5.28** 在独立临时配置中，通过解开的安装 ZIP 安装。原生列表恰有一个启用的 `agy-comfyui`，含唯一 `comfyui` MCP；安装器检查收据、Hook、技能与运行字节，结果 `hostRegistration: recognized`、`integrity: verified`。未安装可选 Sidecar；卸载后原生列表已无此项。没有登录、请求模型回合、在 AGY 会话调用工具或触发实际通知。

**独立 SDK → [真实 ComfyUI 0.48.0](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a)。** 从已安装的 MCP 入口另起 SDK，连接仅回环的 CPU 实例，隔离运行目录并禁用自定义节点。新案例先逐类读 `/api/object_info`，证实 SaveImage 是输出、KSampler/VAEDecode/CLIPTextEncode 不是；保存的参数和预演只改输出分支的节点 3，此检查没运行模型、没排队。另用独立兼容会话上传测试 PNG，由设备实际生成小/大两份输出；633 B 小图与设备 `/view` 逐字节一致，443,923 B 大图只返回与原件相同的大小，不返回替代图像数据。另核对了 1,119 个节点、27 个模型目录、精确 Seed、Desktop 工作流、定向清历史、同名上传与像素、失败前已有输出、所选 PNG/FLAC 和 H.264 三帧（2,123 B、停机后五段读回）。这些是独立设备证据，不是已登录 AGY 界面实测，也不能证明真实 GPU、检查点、第三方节点、Windows 桌面或对话通知。

**Windows 后续证据。** 上次待验的目录别名回归已在[更早版本的 GitHub Windows CI 作业](https://github.com/zhu748/agy-comfyui/actions/runs/48522233461/job/149067677472)通过（`a7749b6`）；这不是本轮提交在 Windows 上的结果。本轮增加的打包完整性与入口别名检查已纳入 Windows 工作流，当前直接验证仍是 Linux。

# 第二十五轮：从请求撤回到实际队列和媒体

基线 `e67d7b5189df386ce621929e845dc6ecbb0983e6`。从 Git 索引重新盘点 341 项跟踪文件：99 项 `src/`、18 项 `scripts/`、166 项 `tests/`、7 项已构建运行文件，以及清单、CI、示例、技能和说明。五个独立分区各自查找问题、复现和回归；整合时另外审查安装、更新与发行。静态审阅、协议夹具、真实设备及原生宿主是四种不同证据。

| 分区与检查入口 | 主要场景、证据与边界 |
| --- | --- |
| 全部 `src/mcp/`（server、tools、原生/旧库路由、输入 schema、端点锁、目录/分页/回执/Studio bridge）；`src/merged/`（上下文、设备/目录/节点策略、提交/恢复、投影、身份与 UI 事件） | 实际 SDK 调用：有归属、匿名、同名跨工作室、受限视图及中止信号；任务、批次、选定输出、媒体与文字分页。新增 `round25-mcp-foreground-boundaries` 五个用例在旧版均失败。原生和 Studio 两条撤回路径在派发前都是零次删除；首次删除已 ACK 后撤回则只有一次定向写，没有后续中断。50 ms 真实等待期限与注入的监控故障返回不同结果；可选通知记账失败不遮盖已证实的完成。真实 stdio 目录仍是 45 个工具、两个 UI 资源。 |
| `src/workflows/` 全部图、转换、输入声明、参数/Seed/条件、模型、接线、依赖、输出、预设/传输；`src/scoped/library/{graph,index}`、五个示例 | API 与两种画布、子图、连线槽、动态控件、模型/媒体值、按选定输出裁图和预设往返。新增 `round25-workflow-dynamic-seeds` 沿源 JSON → 原生/旧库校验 → 实际 MCP 读范围和批处理 → 设备收到的原始 JSON 核对两个相邻的大整数；关闭/声明为 STRING/分支重名等情况下不猜 INT。未授信类、无效分支均未新建作业。真实文本节点仅核对声明和保存参数，不报告模型推理。 |
| `src/comfyui/{client,discovery,queue-readback,system-stats,ws-monitor}`、`src/jobs/`、`src/{store,sidecar,shared}/` | 发现与本机探测、WS 事件归属/重连、REST 根和 /api、队列和历史、批次恢复、持久化、媒体归档、预览/文本、通知授权和去重。新增 `round25-runtime-readback`：原生按 ID 读队列名次，只读、不覆盖并发更新或终态，不采纳重复/冲突身份；根返回 405 时只做 GET 协商，鉴权错误不改路径，写入只发一次，XHTML 不冒充设备确认。 |
| `src/scoped/{contracts,configure,hook}`、`engine/{index,store,transport,types,text-output}`、`service/{broker,gate,runtime,watcher,operator,classic-route,common}` | 兼容协调器选主与关停、端点/写入互斥、恢复、身份约束、Sidecar 授权及旧工作室联通。新增 `scoped/review/round25-upload-and-history` 五个基线反例：等待连接时撤回、发出后撤回/关停、本地收据写失败、无归属的成功历史、延迟或形状错误的媒体。已归属的 WS 媒体不丢失，也不把残缺的新清单封存为完整。过去版本已写入的资产不追溯改写。 |
| 全部 `src/ui/` 的 Studio/内联卡、RPC、编辑器、任务/设备/批次读回、媒体/文本、国际化与样式；`src/hooks/main`、根 Hook 清单与旧 Hook | Chromium 的实际页面 + 测试宿主桥接：一次导入在途不再同时发送第二次；文件读取过程中离开并返回同一标签也不能使用原来的选择；操作已发出后切走，延迟的运行及恢复确认不抢标签。已构建 Hook 对原会话的未决任务给出带 `reconcile:true` 的精确调用；五个新增基线反例。覆盖入口、卡片权限、视图变更与事件解绑，不等于原生桌面或完整无障碍验收。 |
| `src/config/` 的路径、备份、事务及更新器；根和 `scripts/` 的 PS/CMD 启动器、`scripts/windows/*`、构建、校验、打包、测试与旧版比对脚本；CI、配置、锁文件、说明/规则/技能/许可 | 直接从旧源码发行 ZIP 制造无敏感内容的本地笔记，旧打包器确实将它装入安装 ZIP；现版在产生任何 ZIP 前拒绝。移出去后两次离线重打，安装包和源码包分别逐字节相同。新增 `round25-release-membership` 覆盖目录被普通文件替换、清单记录自己、重行及路径别名；更新时保留原件。验证的是发行清单内路径的成员关系，不是发布者签名。Windows CI 新增两项跨平台发行回归，未当作本轮原生 Windows 宿主实测。 |

**完整验收。** Linux / Node 24.22.3、Chromium 158、官方 AGY CLI、旧上游源码样本和隔离的真实 ComfyUI 节点目录；`npm run verify` 完成类型检查、重建、**734 项测试（726 通过、0 失败、8 个条件跳过）**、官方严格校验、两包逐文件 SHA、共享运行文件一致和各自独立解包的 MCP 握手。8 项缺少原始发行安装包：0.1.0/0.1.1 预设和作业各两项、正式旧协调器一项、三种版本安装/回滚三项。独立解开源码 ZIP，以包内源及内置服务/HTML/Hook、外置相同锁定依赖另跑本轮的 24 项，全部通过。

**安装识别不是助手调用。** 缓存的官方 Linux AGY CLI 1.5.28 在隔离 profile 中安装解开的安装 ZIP。`agy plugin list --json` 中只有一项启用的本插件且含 `comfyui` 服务；`inspect` 为 `hostRegistration:recognized`、`integrity:verified`，未装 Sidecar。核对已安装入口字节，最后卸载并检查插件消失。没有登录、没有宿主模型回合、没有宿主内工具调用或实际通知。

**独立 SDK → [官方 ComfyUI 0.48.0](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a)。** 使用 CPU、独立读写目录、禁用所有自定义节点，不碰用户设备。
- 从已安装的插件入口读真实 `TextGenerateV2` 动态选项的 `sampling_mode.seed`：返回范围和设备原始 `/api/object_info` 中的 UINT64 精确整数一致；不加载 LLM。另核对 1,119 个节点的筛选、27 个模型目录、Seed 和音频质量分页、真实 Desktop userdata 文件修订与指定端点。
- 为能观测瞬间状态，独立夹具只暂停官方 worker 的取队和开始执行两个时机：两个实际 SDK 作业从等待名次 1、2 变成运行和等待第 1，再释放 worker。设备真实历史正好两项，有原任务标志，各输出一张 16×16 PNG。这不是调度/性能基准。
- 兼容引擎另行上传一份 69 B PNG 并比对设备收到的字节；真实 `EmptyImage → SaveImage` 得到 128×96 PNG，历史的 prompt ID、client ID、原作业标记三者匹配，同键重放后仍只有一项历史。
- 从安装后的原生 MCP 核对选定的 PNG/FLAC、同名上传改名并逐像素比对、失败前的部分 PNG、只删指定历史、H.264 三帧 64×48/6 fps（2,123 B，停机后分五段与设备原件对比）。这些 SDK 实测不能证明 Windows AGY、已登录的对话、GPU/检查点、自定义节点或 Sidecar 对话投递可用。

# 第二十四轮：从操作范围到真实设备输出

基线 `b7ae54f325477c493f6e588c68a930d517c31664`。先按 Git 盘点 336 个跟踪条目：98 项 `src/`（含库说明）、18 项 `scripts/`、162 项 `tests/`、7 项 `dist/`，以及清单、CI、说明和示例。五个独立分区负责工具、工作流、原生运行时、UI/Hook、安装打包；整合时另查兼容协调器、历史证据及发布产物。下表区分运行过的场景和代码审阅，不表示每个文件都在原生宿主上执行过。

| 审阅覆盖 | 新增或重点回归的实际场景 |
| --- | --- |
| `src/mcp/` 的 server、两套路由和注册、作用域、队列/边/参数/节点/模型目录、工作流、文字预览与 UI bridge；`src/merged/` 上下文、投影、回执、提交、目录及节点许可、工作流身份、UI 动作和事件 | `round24-mcp-pinned-details-and-action-targets` 从 stdio 验证重名模板的精确来源、普通详情/整图/拓扑续页/输出节点、联网期间另一进程改图；检查有内容的等待队列面对指向单项的清空请求时不变、已有暂停批次面对指向单项的整批取消时不变、合法设备动作仍可用。三组在基线均失败。 |
| 全部 `src/workflows/` 的图转换、分析、条件、参数、种子、模型与输出、边、输入声明、引用和预设；`src/scoped/library/{index,graph}`、`src/comfyui/discovery` 及五个示例 | `round24-workflow-prompt-evidence` 核对有用与悬空编码器、交叉/清零/错误槽位、正确的可编辑字符串、同一字符串被正负共用时同值合并/冲突拒绝/旧别名不改错节点、参数页不回显文字，健康状态回复不触发队列 GET；代理根路径停滞时有界探测可用的 `/api` 并停止其他读取。旧的画布/子图、模型选择、精确种子、预设和媒体测试一并执行。 |
| `src/comfyui/{client,queue-readback,system-stats,ws-monitor}`、`src/jobs/{job-manager,managed-batches,batch-terminal,text-retention}`、`src/{sidecar,store,shared}/` | `round24-runtime-queue-and-ws` 用 SDK、回环 HTTP/WS 核对设备堆同优先级按 Unicode 码点排 ID；列表、接管和再次查询保持一致。优先级异常时取消旧名次，重复或多运行目标不发中断；停止后改绑设备不沿用前次 `/api/ws`。批次、断线/丢回执、持久化、归档分块和授权通知另有回归。 |
| `src/scoped/{contracts,engine,service}/` 的引擎、传输、文字及存储、Broker 选主、读写门、策略、运行时和通知观察 | 两套引擎复用终态标志判定。扩展 `round22-scoped-outputs`：基线会把 `completed:false` 与成功冲突的记录当成功，也会把“中断+失败”历史中的文件封存；新版本从真实 stdio 经回环设备验证矛盾结果不改变已知终态、不登记媒体/文字，修复原历史后能读回正确输出，重启仍可读，设备始终只收到一个 POST。 |
| 全部 `src/ui/`、`src/hooks/main`、`src/scoped/hook`、`src/merged/{guarded-ui,ui-events}` 与 Hook 清单 | Chromium 内真实 iframe + 模拟 MCP Apps 宿主：`round24-studio-terminal-outputs` 单独检查被动刷新、显式核对、返回别的作业或不同终态、部分产物向 Agent 交付及进度卡的限制。同时覆盖队列/批次、编辑器、设备撤销、资产和媒体、入口卡、事件退订/Hook；非原生 AGY 桌面。 |
| `src/config/`、`src/scoped/configure`、根与 scripts 下 PowerShell/CMD、`scripts/{build,test,package*,validate-plugin,verify/*,windows/*}`、CI、包与锁清单、插件/MCP/Sidecar 清单、Skill/规则、README 与宿主/架构/许可证说明 | 预检用真实发行 stdio 和故意错误的 UI 资源声明测绑定、UI 可见性；随包 smoke 拒绝同尺寸错误颜色的有效 PNG，且不补投。回归升级回滚、保留清单外本地文件、Git/ZIP 路径以及更新期间改指的目录。Linux 临时故障夹具和原生 Windows 不是同一证据。 |

**整套回归：710 项，702 通过，0 失败，8 条件跳过。** Linux Node 24.22.3、Chromium 158、启用官方 CLI/旧上游样本/真实设备声明。`npm run verify` 的类型检查、重建、自动发现的测试、严格插件校验和两种 ZIP 的逐项校验、公共内容逐字节一致及各自独立解包后的 stdio 握手均通过。跳过的是 0.1.0/0.1.1 旧预设或任务、正式旧安装 ZIP 升级/回滚及跨版本旧协调器，没有当成通过。另在独立解开的源码 ZIP 内，沿包中实际 stdio 入口和源文件复测所选的 17 个工具、端点、工作流与历史场景：17/17。用本机相同锁定依赖运行，没有用源码目录的运行文件替代包中服务。

整合时从基线复现，新增负例没有弱化原来断言：内联详情曾因摘要从“未知”变“运行”多读一次并覆盖明细，调整为只在进入终态时自动刷新；共享正负输入与闲置编码器组合时，新增按真实插口处理别名的正反例。对发现流程又加一项“设备状态立即可读时，零队列 GET”，避免为检测设备拉取整队列工作流。

**官方 AGY 安装识别**与**独立 SDK → 真实 ComfyUI**分开验收。官方 Linux CLI 1.5.28 在空 profile 中安装独立解开的 ZIP；`agy plugin list --json` 返回唯一启用的 `agy-comfyui` 及 `comfyui` MCP，管理器报告 `integrity:verified`、`hostRegistration:recognized`、未安装 Sidecar。比对安装入口字节，卸载后再核对名单消失。未登录，没有发起 AGY 模型回合、宿主工具请求或真实通知。

独立 SDK 启动上面**实际安装的** MCP 文件，连接[官方固定 ComfyUI 0.48.0](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a)，CPU、隔离数据、禁用所有自定义节点。实测：

- 从设备读取两种 Primitive 字符串、CLIP、条件属性与配对结点、音频条件和 Wan 三个槽的输入输出声明；公开工具把提示词指向有实际连线的 `2.value` 而非闲置编码器，设备历史仍为空。这条只检验元数据和参数绑定，未加载模型生成。
- 精确锁定已存模板与端点，读回的 API 图逐字段相同；返回三个输出节点正好是两个保存图片节点和一个音频保存节点。已有一条真实历史时，给 `clear_history` 错配工作流 ID，工具报告 `not_sent`，原历史逐字段不变。
- 同时复验 1,119 个节点与 27 个模型分类、64 位 Seed 边界、动态音频选项、Desktop 往返、部分失败原图、精确删除及同名上传。离线取回的 PNG/FLAC 与设备相同，三帧 64×48 的 H.264 在五段读回后可解码。这里的设备生成均非 AGY 调用。

**Windows CI 回流。** [前一公开轮 Windows 作业](https://github.com/zhu748/agy-comfyui/actions/runs/48518643715/job/149055275019)仍在“改指后的 junction 现在到达第二套安装”断言失败：同一文件的 inode 值一致，`stat.dev` 经 junction 和直接访问却分别是 `1289416398` 和 `0`。改用两个根各自的随机标记，实际从起始别名、移动后的别名及更新回执所列路径打开文件；并核验只有第一套版本及运行文件更新，第二套版本、文件清单和原标记不变。Linux 专项 5/5；**本次改动在原生 Windows/PowerShell 的 CI 结果仍待推送后确认。**

复验：设置 `AGY_TEST_CLI`、`AGY_CLI`、`AGY_REQUIRE_CLI=1`、`AGY_CHROMIUM`、`AGY_TEST_UPSTREAM_DIR`、`AGY_ROUND18_REAL_URL`，运行 `npm run verify`。另从独立解包的安装 ZIP 执行 `node scripts/windows/manage.mjs install` → `agy plugin list --json` → `manage.mjs inspect`；用 `AGY_BUNDLE_DIR=/已安装目录 node tests/real/selected-outputs.mjs /path/to/ComfyUI /path/to/python` 复验设备；结束后在隔离 profile 卸载。未测试 GPU 权重推理、未具名的第三方节点、原生宿主 GUI、真实通知投递和缺少历史包的正式版升级。

---

# 第二十三轮：从参数页到部分输出

基线 `362963c7768dc32c1ed8e583cd707f4e2c1cbc35`，盘点 333 个已跟踪条目：`src/` 97（含库说明）、`scripts/` 18、`tests/` 160、`dist/` 7。五组从公开调用、工作流、执行与持久化、Studio／Hook、安装发布分别审查，随后检查组合后的发行入口；没有把静态审阅当成宿主或设备实测。

| 检查的路径 | 场景和证据 |
| --- | --- |
| `src/mcp/`：server、tools、scoped-calls/registry、UI bridge、目录/选择/模板/进度/输出/队列回执；`src/merged/`：context、projection、receipts、submissions、目录/节点策略、工作流身份和 UI 事件 | 新 `round23-mcp-parameter-continuation` 使用真实 stdio、两个 MCP 进程及回环 HTTP 设备。选项数不变但尚未读到的值改变、跨筛选/模板/设备、读取中外部保存、设备 A→B→A 均不能合并；无关节点变动不破坏原模板分页。旧作用域和连接视图的拒绝路径、无生成无上传另有断言。 |
| `src/workflows/{convert,graph,analyze,input-schema,params,parameter-page,seed,outputs,conditioning,connection-view,edge-draft,node-dependencies,reference-name,transfer,skillpack}`；`src/scoped/library/{graph,index}`；`src/comfyui/{discovery,client,system-stats}` | 核对画布/API、子图/跳过节点、输出裁剪、实时分支和模型声明、媒体和预设来源。扩展 `mcp-execution-plan`、`workflow-r6-seed-ranges`、`mcp-model-reliability`：基线 stdio 既接收同层冲突也丢失重名连线；修复后负例不入库／不入队，正例核对实际 POST 的宽度、来源槽和最终 Seed。 |
| `src/{jobs,comfyui,shared,store,sidecar}/`；`src/scoped/{contracts,engine,service}/` 的 transport、store、broker、gate、runtime、operator、watcher | 核对 HTTP/WS、队列归属、重启/并发、资产和文字索引、选主/授权及 Sidecar 通知。`round23-runtime-terminal-readback` 在 stdio + 真实回环 HTTP/WS 进程边界测试失败/中断、重启、本机拒绝、临时或输入文件、身份不符、矛盾终态、重复读取合并及读到一半切机。原生写锁内补索引，不重复发任务和通知；没有真实通知送达测试。 |
| `src/ui/` 的 Studio、内联卡、作业/队列、媒体、编辑/版本/参数、RPC、语言和样式；`src/hooks/main`、`src/scoped/hook`、`hooks.json` | `round16-studio` 增加 Chromium 真实 iframe：基线收到迟到结果会显示别的作业；现核对显式 ID、无效快照、只读进度及操作状态。复验其他面板的确认、版本、等待、绑定/撤销与媒体读取。使用模拟 MCP Apps 宿主，不冒充已登录的 AGY UI。 |
| `src/config/`、`src/scoped/configure`、根与 scripts 下 PS/CMD、`scripts/{build,test,package*,validate-plugin,windows/*,verify/*}`、Windows CI 与包/锁、插件/MCP/Sidecar 清单 | `round19-release-update` 经构建后的 configure 和回环发行源：用旧版复现篡改过的本地文件未被保护；新版本对本地修改、缺失、额外文件和空目录均在换包前拒绝，并验证干净候选更新成功。还核对 README、宿主与使用 Skill/规则/示例、许可证/上游归属与清单；没有新增依赖、权限或后台服务。 |

**全量回归：692 项，684 通过，0 失败，8 条件跳过。** 使用 Linux、Node 24.22.3、Chromium 158、官方 CLI 与真实设备提供的节点声明，执行 `npm run verify`（类型、重建、自动发现全部测试、官方严格插件检查、两种 ZIP 所有条目校验、公共内容逐字相同，各自独立解包并启动 MCP 读取工具与两个应用资源）。另将两个新专项指向独立解开的源码 ZIP，又通过 7/7 个真实 stdio 用例。8 个跳过需要指定的旧正式发行包或旧 Broker。第一次并行整合时，一项旧测试把「固定保存版本 + 参数页」当成非法组合；新合同允许该用法。改为检查真正互斥的连接视图和参数视图，并保留原来拒绝旧档回退和避免暴露整图的断言。

**官方 AGY 识别与真实设备分开验收。** 官方 Linux CLI 1.5.28 在全新 profile 中安装独立解开的安装 ZIP；`agy plugin list --json` 只有一个已启用的 `agy-comfyui`，声明 `comfyui` MCP；管理器确认完整性、宿主识别、默认不装 Sidecar。核对安装文件与发行文件相同，再卸载并确认名单中消失。未执行登录、AGY 对话或由 AGY 发起的工具调用。

使用独立 SDK 启动**发行 MCP**连接[官方固定 ComfyUI 0.48.0](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a)，CPU、隔离数据目录、无自定义节点：
- 实际 `SaveAudioAdvanced` 的 Opus 质量五种选择，分两页与设备逐项相同；把同一标记用在另一筛选时明确拒绝。
- 同一层的冲突宽度在预演和运行时都被拒绝，设备队列与历史均为空。换成两层时，行内两个等价别名覆盖全局 88；设备实际收到了 96，PNG 为 96×72。
- `EmptyImage → SaveImage → ImageScaleBy → SaveImage`：第一个保存节点写出 16×16 PNG；后一个缩放将尺寸算成 0，设备在节点 3 报错，历史中只有节点 2 的输出。对原失败作业执行 `get_job({reconcile:true})`，失败原因不变；`get_media` 回读和设备文件字节一致。**这是原设备仍在线时的元数据核对和媒体读取，不是失败任务的离线归档保证。**
- 复验设备的 1,119 个类与 27 个模型分类、userdata 往返、精确历史删除、同名上传非覆盖和 91 个 RGB 像素、PNG/FLAC 与解码三帧 64×48 H.264 的离线归档。设备端这些结果都不是 AGY 模型回合。

复验入口：隔离环境中设置 `AGY_TEST_CLI`、`AGY_CLI`、`AGY_REQUIRE_CLI=1`、`AGY_CHROMIUM`、`AGY_TEST_UPSTREAM_DIR` 和 `AGY_ROUND18_REAL_URL`，运行 `npm run verify`。包内用 `node scripts/windows/manage.mjs install|inspect|uninstall`（每次一个动作），设备测试用 `AGY_BUNDLE_DIR=/已安装目录 node tests/real/selected-outputs.mjs /path/to/ComfyUI /path/to/python`。未实际运行原生 Windows/PowerShell 5.1、GPU 权重推理、第三方节点、已登录的宿主 GUI，以及缺少对应旧 ZIP 的升级路径。

---

# 第二十二轮：发行包和真实设备的独立验收

基线 `48dc9385596f3fcfbaf513757f6c327da793d03a`。以 `git ls-files` 盘点 **327 个跟踪条目**：`src/` 97（含库说明）、`scripts/` 18、`tests/` 154、`dist/` 7。五组独立核查分别负责工具、工作流、原生运行时、Studio、发布，另行核查兼容协调器并做集成回归。下表区分代码阅读、自动化和实机证据，不把每个文件都说成在真实宿主上运行过。

| 实际检查的路径 / 入口 | 重点场景与可复验依据 |
| --- | --- |
| `src/mcp/` 的 server、两套路由及作用域、tools、UI bridge、队列/边/目录/参数/文字分页助手；`src/merged/` 的上下文、投影、目录与节点许可、提交、回执与 UI 事件 | 编译后的 MCP stdio 握手，工具及两个 UI 资源；`round22-mcp-device-actions` 核对精确/全设备删除的写入与回读、拒绝空目标、userdata 在途切机与批次中断、媒体无版本/弱 ETag／跨节点、分段版本变动。旧作用域和幂等路由另由原集成套件复验。 |
| `src/workflows/{graph,convert,analyze,conditioning,input-schema,params,parameter-page,seed,outputs,connection-view,edge-draft,node-dependencies,transfer,skillpack,reference-name}`；`src/scoped/library/{graph,index}`、`src/comfyui/discovery` | 画布连线、子图/输出枝、控件/动态选项、模型和媒体输入、目录发现与预设包。新 `round22-workflow-input-proof` 经 stdio 检查不可还原的图不入库/不入队，完整的命名图仍可导入。旧回归检查设备锁、挂载点、类型/种子范围、预设路径与输出。 |
| `src/comfyui/{client,queue-readback,system-stats,ws-monitor}`、`src/jobs/{job-manager,managed-batches,batch-terminal,text-retention}`、`src/{store,shared,sidecar}/` | `round22-runtime-dispatch-recovery` 五个新反例在基线均失败：真实本机 HTTP/WS 夹具核对派发前停止，两个写者竞争确认或结束线索。另查批次恢复、媒体归档、清队列/中断和 Sidecar 重启/通知作用域；这里的并发用例是协议替身，不是 GPU。 |
| `src/scoped/engine/{index,store,types,transport,text-output}`、`src/scoped/service/{broker,classic-route,common,gate,operator,runtime,watcher}`、`src/scoped/contracts` | 阅读选主、写锁、会话证据、按任务通知、HTTP/WS 和落盘；`round22-scoped-outputs` 在真实 stdio 重启后取回失败/中断作业的早期产物和文字，排除错号/缺标记/不同终态，保留原失败原因，确认 HTTP 拒绝不会多查。兼容运行时、Broker 与通知既有测试一起复验。 |
| `src/ui/` Studio、inline-card、device-queue、媒体、参数编辑/版本/读回、节点候选、作业和批次、提交恢复、RPC、文本/样式；`src/hooks/main`、`src/scoped/hook`、`hooks.json` | Chromium 在 MCP Apps 面板夹具中检查多段媒体取证、音视频可播放且字节与样本逐字相同、归档漏项确认、A→B→A 不承认旧同步；检查卡片订阅和 Hook 去重。不是已登录的 AGY 桌面 UI。 |
| `src/config/`、`src/scoped/configure`、根与 `scripts/` 安装/卸载脚本、`scripts/{windows,verify,build*,test*,validate*,package*}`，CI、package/lock、plugin/MCP/hook/sidecar 清单；README、规则/Skill、示例/宿主说明、许可证与历史清单 | `round22-install-branch` 通过编译的 configure 和本机 Git 夹具，验证既有分支切换失败时不改原分支、提交和忽略文件，正常路径落在已核实 SHA；该回归已接入 Windows CI。此次是 Linux 实测；未将 CI 配置视作 Windows 实测或远程 CI 通过。 |

**验收结果**

**全量 681 项：673 通过、0 失败、8 条件跳过。** Linux Node 24.22.3、Chromium 158.0.8127.0；类型检查、重新编译、严格插件检查、两种 ZIP 的逐项哈希和运行文件一致性，以及分别隔离解包后的 MCP 握手均通过。最初集成回归出现 4 个失败：3 个归档/设备/存储测试按旧合同从任意偏移读取，1 个浏览器测试提供无版本 PCM。改为从首段取得真实版本、传入续读并保持原字节断言；浏览器进一步对比完整音视频字节。没有通过移除负例或放宽生产版校验来消除失败。8 个跳过都需要未提供的历史正式包或已发布旧协调器。

**Windows CI 回流**：[已发布基线的 windows-package 作业](https://github.com/zhu748/agy-comfyui/actions/runs/48514735515/job/149041753385)中，目录别名在检查期间移走的测试把 Windows 的 `RUNNER~1` 短名和长名拿来比字符串。这里改为比较文件系统设备号和文件编号（BigInt），另验证两套安装确实不同、别名现指向第二套、回执仍指向第一套，且第一套更新、第二套原样。Linux 完整套件包含该用例；**修正后的原生 Windows CI 仍待推送后运行**，不能把 Linux 的通过当作 Windows 通过。

**官方 AGY 安装识别**：官方 Linux CLI 1.5.28 在空 profile 中从独立解包的安装 ZIP 安装；其列表显示唯一启用的 `agy-comfyui`、MCP 为 `comfyui`；安装管理器核对完整性与宿主识别状态，无 Sidecar 定义。安装的 MCP 文件逐字节与 ZIP 相同；卸载后再次查宿主名单确认消失。本轮未登录或运行 AGY 助手调用。**真实 ComfyUI 独立验收**：使用 [官方 0.48.0 固定源码](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a) 的 CPU、禁用所有自定义节点。读取 1,119 个节点、27 个模型分类；新增 Desktop 列表→设备锁定导入→另一个文件的原图逐项相同，期间无任务。空提示 ID 不改历史，随后只删 1 个测试条目，另 3 个没有改变。关后端仍读回该作业的图片并逐像素核对（13×7）。额外复验 PNG/FLAC、三帧 64×48 H.264（2,123 字节分五段），与实机产生的字节一致。它们是 SDK 对设备的独立实测，不是 AGY 模型回合。

复验：在隔离 profile 和后端目录设置 `AGY_TEST_CLI`、`AGY_CLI`、`AGY_REQUIRE_CLI=1`、`AGY_CHROMIUM`、`AGY_TEST_UPSTREAM_DIR`、`AGY_ROUND18_REAL_URL` 后运行 `npm run verify`；从单独解开的 ZIP 执行 `node scripts/windows/manage.mjs install`、`agy plugin list --json`、`manage.mjs inspect`。设备端使用 `AGY_BUNDLE_DIR=/已安装目录 node tests/real/selected-outputs.mjs /path/to/ComfyUI /path/to/python`。真实 Windows GUI/PowerShell、GPU 权重推理、自定义前端控件/第三方节点及未提供的历史正式包仍未覆盖。

---

# 第二十一轮：从公开工具到官方安装识别

基线 `bcf3e902df397e8a39005087034b3bf774f12178`。从 **320 个 Git 跟踪条目**盘点：`src/` 96 项（含库说明）、`scripts/` 18、`tests/` 148、`dist/` 7；其余为配置、宿主协议、说明、工作流示例与归属文件。五组独立检查 MCP、工作流、原生运行时、Studio 和打包；另行复查兼容引擎／协调器及组合后的发行入口。下表是实际覆盖，不是逐行正确性声明。

| 分区 | 代码和入口 | 本轮复验 |
| --- | --- | --- |
| MCP、授权和工具路由 | `src/mcp/` 的 server、tools、两套注册/路由、能力范围、目录/预演/票据/任务文字和 UI bridge；`src/merged/` 的上下文、目录/节点策略、工作流身份、通知/提交与媒体投影 | 临时 stdio 客户端通过公开工具验证切换设备过程中不返回错队列、不签发旧接管回执；大列表与 Unicode 转义按字节分页，保留精确 ID，过大预设返回错误而非超大响应；未知提交不同于未证实的结束线索。既有路由、票据、权限和进度回归一起执行。见 `tests/round21-mcp-device-readback.test.mjs`。 |
| 图、模型和媒体输入 | `src/workflows/` 的 canvas/API 转换、条件、参数、图/连线、依赖、输出、种子、参考文件和预设；`src/scoped/library/` 的图验证及读写；五份 `examples/`、操作规则与 Skill/参考说明 | 实际转换接近最大安全整数的多节点子图，核对精确连线和原图不变；具名端口变化、保留 ID、模型名歧义或空枚举均单测。文件系统夹具证明预设达到累计限额后不再读取后续文件。发布 MCP 读真实/夹具设备 Seed 上下限，用十进制字符串核对，不回显参数原值。见 `tests/round21-workflow-evidence.test.mjs`。 |
| 设备、任务、存储和 Sidecar | `src/{comfyui,jobs,shared,store,sidecar}/` 共 15 个源文件：探测/协议、WS、队列与批次、等待/恢复/取消、文字及媒体、落盘和通知 | 真实进程内 HTTP/WS 回环及临时目录：静默心跳到期、停止正在连接的监视器、无效 Desktop 锁和队列、断线清理未归属快照、并发进度不抹除媒体、终态落盘与另一观察者竞争、坏媒体行不丢有效相邻行。Sidecar 重启后恢复调度但不双投。见 `tests/round21-runtime-recovery.test.mjs`。 |
| 隔离工作室和兼容引擎 | `src/scoped/{contracts,service,engine}`：broker 选主/重放，gate、operator 和通知 watcher，工作室运行时、图和任务持久化、HTTP、WS 与文字归属 | 两个真实 MCP 子进程、同一协调器：同参数的两项失败任务竞争一次重试键，设备只收到一个新 POST；关闭重启后正确父任务离线取回，错误父任务、普通运行键不会重发。比较旧发行入口发现两条新增归属测试均失败：旧重试误取原任务、缺失节点被登记为字面 `undefined` 的媒体。现有节点/提示标识要相符，全部 finished 也不制造成功。分页实际读到第 20,004 项，有界地跳过一个超长名称。见 `tests/round21-scoped-attribution.test.mjs`；没有投递真实通知。 |
| Studio、卡片和 Hooks | `src/ui/` 所有组件、编辑／版本状态、订阅、RPC、媒体、样式和语言；`src/hooks/main.ts`、`src/scoped/hook.ts`、`hooks.json` | Chromium 中模拟宿主 teardown、工作流和设备离开后返回、单页/分页输出回读、外部媒体 URL；验证待处理请求结束、旧计划不投递，不默认放宽已选输出。另跑实际编译 MCP/Sidecar/Hook 与宿主消息夹具。见 `tests/round21-studio-lifecycle.test.mjs`。 |
| 安装与发布入口 | `src/config/`、`src/scoped/configure.ts`、根和兼容 PowerShell/CMD、`scripts/{windows,verify,build*,package*,test*,validate*}`，CI、主包／锁/清单/Sidecar 声明，许可证、归属与使用文档 | 临时 Git 仓库验证忽略文件冲突、运行入口为链接不能移动 HEAD；预检会拒绝工具清单不符、缺少 UI 导航和回退 HTML。官方 CLI 验证含/不含 Sidecar，另验证从 `95fe7f6` 导出的未受管上游不被覆盖。两份发布 ZIP 各自核验清单、分别独立解包并启动 stdio；共同运行文件逐字节比对。见 `tests/round21-install-preflight.test.mjs` 和 `scripts/verify/packages.mjs`。 |

**验收结果**

1. **官方宿主安装识别：通过。** Linux 官方 AGY CLI **1.5.28** 在空 profile 中安装发行物。`agy plugin list --json` 显示唯一启用的 `agy-comfyui` 和 `comfyui` MCP；本机 `manage.mjs inspect` 分别返回 `integrity:verified`、`hostRegistration:recognized`、`pluginEnabled:true`。将安装后的服务字节与解包原件比对，正常卸载后再次列举确认已消失。验收不需要登录，没有发起 `agy --print` 或 AGY 对话内的工具调用。
2. **独立设备链（SDK 调用，不计作 AGY 调用）：通过。** 在禁用自定义节点的[官方 ComfyUI 源码](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a)上 CPU 启动，SDK 连接同一已安装服务。新测试将 `RandomNoise` 的原始 `/api/object_info/RandomNoise` 数字词元与工具返回的 **0 至 18446744073709551615** 逐字核对；队列和系统查询接受已核对的 `/api` 挂载点，拒绝同一端口的错误根地址，且这几项检查没有提交任何任务。另复验 1,119 个节点、27 个模型分类、动态音频分支、Desktop 保存、同名文件两次上传和逐像素图像；离线归档与设备 PNG／FLAC／H.264 视频字节一致。
3. **整套回归：659 项，651 通过、0 失败、8 条件跳过。** Linux Node 24.22.3、Chromium 158，启用官方 CLI、上游未受管样本及真实设备声明。初次整合有两条失败：一条旧断言要求对明确空枚举继续查通用模型目录；更新为分别覆盖“空枚举零请求”和“无枚举只查目标目录”。另一条因尚未重建的 bundle 仍把不可用动态分支列为选项；重建后原断言保留。条件跳过不算通过；旧版本发行 ZIP/协调器不可得的比较、本轮没有的 Windows/PowerShell、独立第三方节点和 GPU 未获实机证明。

复验时使用隔离 profile；CLI 与后端实验互不替代：

```sh
AGY_TEST_UPSTREAM_DIR=/path/to/export-of-95fe7f6 AGY_CLI=/path/to/agy AGY_TEST_CLI=/path/to/agy AGY_REQUIRE_CLI=1 AGY_CHROMIUM=/path/to/chromium AGY_ROUND18_REAL_URL=http://127.0.0.1:PORT npm run verify
# 从独立解开的安装包，按 README 执行 manage.mjs install → agy plugin list --json → manage.mjs inspect。
AGY_BUNDLE_DIR=/path/to/installed/plugin node tests/real/selected-outputs.mjs /path/to/ComfyUI /path/to/ComfyUI/.venv/bin/python
```

---

# 第二十轮：分区覆盖与真实上传回读

基线 `fbb44d55d934558ac1c04ce6fffd05bc873b5c72` 有 312 个 Git 项，其中 `src/` 95 项（含说明）、`scripts/` 16、`tests/` 143、`dist/` 7。按入口分给五组独立复核；下表列哪些是源码追踪、哪些实际执行，不把同一用例重复计数。

| 实际覆盖 | 路径、证据和边界 |
| --- | --- |
| 工具合同、权限、路由 | `src/mcp/` 服务器/注册、目录/票据/分页、编辑/任务/媒体读回、应用桥；`src/merged/` 归属/目录/策略/留存/幂等提交/事件和投影。真实 stdio 按公开工具表检验目录改序、修改、切机、跨检索、超大显示名；设备不符的公开上传未写入，旧范围不能无声丢掉选择锁。另查相同文件名、错任务历史、缺证、错误本地身份、设备缺席但已有合法归档等。见 `tests/round20-mcp-*`。 |
| 图、条件、模型、目录、媒体输入 | `src/workflows/{analyze,conditioning,connection-view,convert,edge-draft,graph,input-schema,node-dependencies,outputs,parameter-page,params,reference-name,seed,skillpack,transfer}`、`src/scoped/library/`、`src/comfyui/discovery`，五份示例、Skill/参考说明。验证根图/子图来源反向线、已省略/明确为空、歧义动态键及页游标；坏图经实际 MCP 导入/执行拒绝。设备实测内置音视频分支和目录公示；不能从目录推断自定义 Python、GPU 或所有编辑器控件可运行。见 `tests/round20-workflow-*`。 |
| 设备、任务、存储、后台与兼容运行时 | `src/comfyui/{client,ws-monitor,queue-readback,system-stats}`、`src/{jobs,shared,store,sidecar}`、`src/scoped/{engine,service}` 的 broker、gate、operator、watcher、传输、持久化与通知。临时真实 HTTP/WS 与磁盘验证最终预留冲突只有一个 POST、接管重复行无登记、超限批次拒绝及可读批次可继续改状态、WS SPA 回退不跨认证/重定向。对照既有退出/重连、队列/历史端点、流式媒体与文本、原会话通知授权的回归。未向现实中的任何会话投递。见 `tests/round20-native-*`。 |
| Studio、内联卡、Hooks | `src/ui/` 编辑/模板版本、候选/队列、作业/批次、文本/媒体、RPC、语言/布局，`src/hooks/main`、`src/scoped/{contracts,hook}`、`hooks.json`。Chromium 实际操作反复选择/切机、迟到上传与灯箱、附图、Desktop 推送重新确认及路径重新授权；编译 stdio 拒绝错误设备。旧版交互夹具改为返回可解码 PNG/实际设备，让测试仍走正常授权分支。另查 hook 匹配/票据、隔离/通知与 Sidecar 门槛；模拟宿主不是 AGY Desktop。见 `tests/round20-studio-*`。 |
| 安装、发布与项目辅助面 | `src/config/` 和 `src/scoped/configure`、根 PowerShell/CMD、`scripts/{build,test,package*,validate-plugin,verify/*,windows/*}`、CI、清单/依赖锁、许可/notice、设置与宿主文档。覆盖跨平台父目录歧义、校验清单冲突、更新检查期间本地实际目录/身份变化，保护原安装。隔离的官方 CLI 对含/不含 Sidecar 的受管安装与清理、工具和两个界面资源的发现另有回归。Linux 静态检查/夹具不替代 PowerShell 5.1/原生 Windows 文件系统。见 `tests/round20-install-*`。 |

**实机与发行入口**：

- 在私有目录启动 [官方 ComfyUI 0.48.0 固定源码](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a)，CPU、无第三方节点。设备发布 1,119 个类，其中 15 个在 audio 分类；前两页类名与直接读取的 `/api/object_info` 按项相等，换分类沿用回执被拒。27 个模型分类与设备相等。用实际 Studio 推送工具尝试错误设备时没有产生文件；改回核实过的设备及模板版本，直接读回 ComfyUI userdata，保存 JSON 与原图相同且没有排队。公开上传对不同端点先拒，设备上无该文件；不同内容 PNG 用相同名字正确上传两次且原文件字节都保留。使用服务器返回的**第二个新名字**运行内置 LoadImage → SaveImage，精确历史对应原 job，13×7 全部 91 个 RGB 像素正确；停设备后再次从插件归档逐字节核对输出。
- SDK 另跑选定的 PNG/FLAC、未选输出排除和幂等重读、可复核色卡及 H.264 三帧短片（64×48 / 6 fps；2,123 字节分 5 片），不把已提交、文件扩展名或归档存在当成像素/音视频验证。以上是**真实设备、SDK 调用**，不算 AGY 驱动。
- 宿主：官方 AGY CLI 1.5.28 从候选 ZIP 在全新 profile 中受管安装；插件清单已启用并列出 comfyui MCP。真实 CPU 后端监听期间，将该已安装插件的验收请求交给 `agy --print`：返回需要认证、0 回合，设备历史 0 → 0；20 秒外层限时退出。没有已登录的 AGY 工具记录，也没有 Windows 客户端可用。随后单独将 SDK 指向同一安装目录，跑完上列设备项并用管理器正常卸载。最终联合验收**未通过验收门槛（登录阻塞），不是设备生成失败**。
- 全量：Linux Node 24.22.3、Chromium 158、官方 CLI 1.5.28 和真实节点声明；先按常规配置完整运行 629 项：620 通过、0 失败、9 条件跳过。随后从仓库 Git 对象导出[已记录的上游 0.1.0 提交](https://github.com/zhu748/agy-comfyui/tree/95fe7f6e06693feae1b05b93b20c2e186902a4a0)，补跑此前跳过的无收据安装：官方 CLI 装入原包的发行运行文件，当前管理器拒绝覆盖/卸载，外部设置、用户文件及原插件字节保持不变。该项直接执行管理器，未执行 PowerShell。带此真实上游夹具再整套运行：**629 项，621 通过、0 失败、8 条件跳过**。类型检查、构建、两份 ZIP 逐项散列、共同运行文件字节相等及各自独立解包的 MCP/UI 握手均通过。尚缺对应的独立旧版发行 ZIP 和旧 Broker；没有以同名的上游 Git 版本充当它们。

复验命令（端口应对应自行启动的隔离设备）：

```sh
AGY_TEST_UPSTREAM_DIR=/path/to/export-of-95fe7f6 AGY_TEST_CLI=/path/to/agy AGY_CLI=/path/to/agy AGY_REQUIRE_CLI=1 AGY_CHROMIUM=/path/to/chromium AGY_ROUND18_REAL_URL=http://127.0.0.1:PORT npm run verify
AGY_BUNDLE_DIR=/path/to/installed/plugin node tests/real/selected-outputs.mjs /path/to/ComfyUI /path/to/ComfyUI/.venv/bin/python
```

真正的联合验收仍须在本人[已登录的 AGY 原对话](../host/WINDOWS.md)运行安装包的 `host-proof prepare` 请求，再以 `check` 对照同一回合的工具记录与同一 nonce/jobId/promptId 的设备成功色卡。不要发送凭据或无关任务历史。

---

# 第十九轮：全仓覆盖与真实视频回读

基线 `5b664ca021f6c8cec521bbd7c19032a49b0232d0`：Git 共 305 项（93 个 `src/` 项含库说明、16 个 `scripts/` 文件、138 个测试／夹具项、7 个预构建文件）。按实际用户入口分为下列六组，区分静态复核、回环协议夹具和真实运行，表中专项数量不累加。没有把联网或通过某个测试当作逐行覆盖。

| 控制面与文件 | 场景与证据 | 限制 |
| --- | --- | --- |
| `src/mcp/{server,tools,scoped-registry,scoped-calls,call-scope,ui-bridge}`、各目录/票据/文字助手，`src/merged/` | 编译 stdio 查公开 schema、两种应用资源、归属、旧会话分派和保留幂等。4 项新用例在基线全失败：设备/目录在页间或响应中途变化、不同检索和超长名称；原生与 Studio 重试；两种工作流 ID 的 includeGraph；同步与等待内联不得读错任务或媒体。修复后 MCP/作用域/回执等 58 项专项通过。 | 本机目录扫描有自己的截断报告，不支持上述设备版本令牌；设备文件可被外部程序改写。普通 stdio 不是原生 AGY。 |
| `src/workflows/{graph,convert,analyze,outputs,params,conditioning,seed,input-schema,parameter-page,connection-view,edge-draft,node-dependencies,reference-name,skillpack,transfer}`、`src/scoped/library/{graph,index}`、`src/comfyui/discovery` | 核对画布与 API 转图、虚拟节点/子图、分支、输出依赖、精确大 Seed、条件追踪与模型目录；目录/技能往返、名称与授权边界。新回归沿 stdio 证明坏线／不唯一分支不保存、不上传、不派发。对照 10 个既有官方画布样本，4 个转换成功，6 个仍明确需在前端导出 API；没有凭空补值。 | 不能重建任意前端插件控件；未证明第三方 Python 节点、权重或 GPU 能运行。 |
| `src/comfyui/{client,ws-monitor,system-stats,queue-readback}`、`src/jobs/`、`src/store/`、`src/shared/`、`src/scoped/engine/` | 查 HTTP/WS 归属、并发等待、分批调度、归档、存储快照和恢复。媒体拒绝 JSON、空／错误长度和不应出现的部分响应；精确取消不得以无关历史确认。旧未决历史每轮最多 16 个、最多 2 个同时读，当前队列缺席项最多 4 个同时核对；回执不明者不重投。兼容引擎先读候选设备系统信息，不因伪服务放弃原正常连接。 | 数量是插件侧读取上限，并非 GPU 吞吐，应答格式不能认证服务身份；未测试断电、硬盘损坏或云代理。 |
| `src/sidecar/main`、`src/scoped/service/{broker,classic-route,common,gate,operator,runtime,watcher}`、`src/hooks/main`、`src/scoped/hook`、清单 | 审查 sidecar 生命周期、认领/去重、恢复未明确应答和撤销授权、异步消息边界。进程/回环测试证明新出现的同设备待确认任务有精确 ID/客户标记才找回，旧历史不阻塞 heartbeat；编译 Hooks 检查实际形状的匹配器、一次性票据及错误调用不绑定。 | 未向真实已登录原会话投递，旧正式 broker 缺失场景为条件跳过。 |
| `src/ui/{studio,inline-card,rpc,job-tools,device-queue,media,job-text-output,workflow-*,node-candidate-review,batch-readback,submission-recovery,operator-readback,i18n,icons,styles}` | Chromium 实操范围含队列、模板/参数页、批次、选择输出、文字/媒体、设备与设置；4 项新跨页/关窗/歧义反馈/宿主拆除用例在旧构建均失败，修复后通过。实际调用经模拟宿主与编译 HTML，另测 hook/stdio 路由。 | 不将 Chromium 模拟的宿主、剪贴板或对话身份写成 AGY Desktop 实测。 |
| `src/config/`、`src/scoped/{configure,contracts}`、Windows/PowerShell 入口、`scripts/{build,test,package*,validate-plugin,verify/*,windows/*}`、CI、清单、README、示例/规则/Skill/通知声明 | 同一固定更新输入：基线报告更新成功但管理器随后拒绝校验，新版本通过；模拟最终清单重命名失败后旧文件及清单同归位，未受管文件不被重新认可。检查 CLI 固定提交、防止重复/矛盾参数、两份 ZIP 的一致性、独立解包 MCP 启动、含/不含 watcher 的官方受管安装链和用户使用示例。 | 本轮 Linux，未运行原生 Windows/PowerShell 5.1；较早源码树通过了 [Windows 与两种 Node 的 CI](https://github.com/zhu748/agy-comfyui/actions/runs/48507996421)，不是本轮或真实桌面验收。历史原包和未受管上游夹具仍缺。 |

### 哪一条链真正跑通了？

1. **真实设备／SDK 调用者**：`tests/real/selected-outputs.mjs` 在独立目录启动[官方 ComfyUI 0.48.0](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a)，CPU、禁用自定义节点。插件的 27 个模型分类跨页与 `/api/models` 完全一致；分类回执不能用于 checkpoint 名单；已有音频动态选项查验未排队。实际提交 PNG/FLAC 两个选定输出，排除未选分支，同键只产生原任务。另走 EmptyImage → CreateVideo → SaveVideo，设备记录 H.264 重新编码分支，PyAV 解码出 **3 帧、64×48、6 fps**。停掉后端，插件仍从本地归档按版本拼回 MP4 的 **2,123 字节／5 片**及 **683 字节 PNG、8,890 字节 FLAC**，分别与设备字节逐一比较。用设备声明、文件名或“完成”字样不能替代解码和比对。色卡核验器另核对随机器次／任务与全部像素，调用者仍是 SDK。
2. **AGY 宿主门槛**：官方 Linux CLI 1.5.28 确实把候选发行包装入隔离 profile，清单显示已启用、具备 comfyui MCP。真实 CPU 后端在监听时，把已装包的 `host-proof prepare` 请求交给 `agy --print`。CLI 返回认证错误、0 回合，外层 20 秒限时结束，设备历史 **0 → 0**；没有宿主工具轨迹，不是联合成功。随后只把 SDK 程序指向这同一安装目录，独立完成第 1 项，最后用官方受管入口卸载。没有索取账号凭据。
3. **复验**：带官方 AGY CLI、Chromium 和真实节点声明的 `npm run verify`：Linux Node 24.22.3、Chromium 158、官方 CLI 1.5.28，**608 项，599 通过、0 失败、9 条件跳过**。各入口使用同一生成产物，两个 ZIP 包中的共同文件逐字节相等、每项散列和分别解包握手通过。旧正式发行物、旧 Broker、未受管上游快照不足的检查不算通过。Node 22.15.0 和 GPU 本轮未实测。

```bash
AGY_CLI=/path/to/agy AGY_TEST_CLI=/path/to/agy AGY_REQUIRE_CLI=1 AGY_CHROMIUM=/path/to/chromium AGY_ROUND18_REAL_URL=http://127.0.0.1:PORT npm run verify
AGY_BUNDLE_DIR=/path/to/installed/plugin node tests/real/selected-outputs.mjs /path/to/ComfyUI /path/to/ComfyUI/.venv/bin/python
```

首次整合发现旧待确认记录在重启后可能不再完成最后一次核对。保留原断言并修复生产逻辑；另把故意卡住首个 WS 握手的测试从 40 ms 调到 300 ms，避免满载下误超时健康的第二次握手，仍要求恰好两次。新撤销测试区分“没有证实取消”和“核对动作失败”的具体字段。修订后的隔离运行时 51/51 通过，其中 6 项新用例在重建的基线全部失败。

认证后验收：在自己的已登录 AGY 原对话执行 [host-proof prepare / check](../host/WINDOWS.md#windows--本机真实环境验收)。需同一次对话中插件的连接、预检、提交、等待、取媒体记录，以及设备侧同一 nonce/jobId/promptId 和色卡像素；不需把密码、登录链接、令牌或完整历史交给他人。

---

# 第十八轮：发行包、设备和真实宿主分开验收

基线 `eca280b640fe1d7e3cc89657bf02313bf1752183`。从 295 个跟踪条目盘点入口：92 个 `src/` 项（含库说明）、15 个 `scripts/` 文件、130 个测试／夹具条目、7 个预构建文件，另核对清单、工作流示例和文档。以下是**按调用链的分区审查，既有逐项实测，也有静态抽查**，不等于逐行证明所有分支。独立小组的测试选择重叠，不能将其通过数相加。

### 本轮覆盖矩阵

| 来源 / 控制面 | 检查与验证 | 仍未证明 |
| --- | --- | --- |
| `src/mcp/` 的 server、tools、scoped-registry、scoped-calls、call-scope、ui-bridge、分页与票据；`src/merged/` 的 context、guarded-ui、projection、receipts、submissions、目录和节点策略 | SDK 经编译后的 MCP 入口核对 45 个公开工具、2 个应用资源与原生／旧会话分派。逐项回归 `round18-mcp-{node-choices,legacy-batch,studio-media}`：固定有序选项，变更在页外也拒绝旧标记；不同分支即使选项相同也不能串用；旧批次分别在第二项确定失败、确认不明、预检拒绝时停止（设备 POST 2／2／1），保留查询键。远端缩略图复用文件名但本次历史不符时零 `/view`；原始设备历史恢复才可读取，归档仍可离线读取。 | 兼容仓、原生仓不是同一项分布式事务；设备上相同名称的文件可被外部程序原地覆盖，历史描述无法证明以后每个字节不变。 |
| `src/workflows/`、`src/scoped/library/`、`src/comfyui/discovery.ts` | 检查画布/API 转换、Seed、条件路径、输出裁剪、可连接端口、预设／Skill 往返及发现路由。动态参数专测 `round18-workflow-branch-choices` 覆盖 730 个选项、未知/重名/连线选择器、离线回退、保护旧参数不被就地改写。真实 SaveVideo 声明通过编译 MCP 和 Studio 工具查询得到 MP4/AV1 的两个编码选项与 CRF 上限 63；没有渲染视频来伪造该证据。 | 静态图检查不证明模型可运行；任意自定义节点、V3 动态插槽、GUI 私有序列化和前端脚本不在已验证范围。 |
| `src/comfyui/{client,ws-monitor,queue-readback,system-stats}.ts`、`src/jobs/`、`src/store/`、`src/shared/`、兼容 `src/scoped/engine/` | 核对设备选择、队列/历史、重连、幂等预留、批次暂停、归档锁、文本上限和持久化。新 WS 用例通过真实回环连接检验元数据标识、图像签名、仅一个执行者/多执行者的旧帧；旧引擎读媒体拒绝伪成功页面、空整文件、矛盾或有编码的范围。旧引擎另在官方 CPU 实跑 64×48 PNG：一次历史，373 字节分成 17 段重建一致。 | 这不是 GPU 实际采样预览、逐像素认证所有图像、断电/磁盘损坏恢复或跨片文件版本锁定。 |
| `src/scoped/{service,configure,contracts,hook}`、`src/sidecar/main.ts`、`src/hooks/main.ts`、`src/config/` | 核对旧 Broker 权限、原会话关联、配置写锁、通知票据/回执、可选 Sidecar、更新备份/恢复；经进程夹具走 Sidecar 和 Hooks，编译 Hook 的会话去重与指引回归。更新回滚与保留用户文件有现成故障测试。 | 本轮没有真实 AgentAPI 向原登录对话送达；旧正式包缺失的跨代安装和旧 broker 并存场景不计通过。 |
| `src/ui/`、Studio/inline-card HTML 和资源桥接 | 实际 Chromium 测试失效更新检查、分支和提交固定、权限降级时迟到的撤销回执、旧批次准确查停下条目且不重发。另走已编译 Studio → stdio → 回环 WS，抽查队列、模板分页与修订、预览/输出、文本和恢复。 | Chromium 中宿主由夹具提供，不是 Antigravity 窗口；Windows 剪贴板、文件打开、所有双语文案及无障碍仍未完整人工验收。 |
| `Install.ps1/Uninstall.ps1`、`scripts/{install*,uninstall*,build,test,package*,validate-plugin,windows/*,verify/*}`、清单、CI、`docs/`、`examples/`、`rules/`、`skills/` | 官方 Linux agy 1.5.28 在隔离 profile 对含／不含 watcher 的安装包校验、安装、探测和卸载；回归真实 `/api` 地址和原生数据根绑定。实际打包器遇到源码目录一个未跟踪的合成便笺时退出；预先放置的两个输出哨兵哈希均不变。两 ZIP 共用文件字节、逐项散列、分别解包握手；示例/规则/Skill 与真实工具清单对照。第三方声明仍是 105 个包、82 份去重声明。 | Git 输入检查只在 Git 检出中有效，不能判断已跟踪文件中有没有不应发布的内容；并非两个写入的事务。Windows/PowerShell 5.1 原机安装、真实旧 ZIP 和任意未受管安装仍是条件项。 |

### 三类实际调用者与可重复验证

1. **发行入口 → 官方 ComfyUI 成功，不是 AGY 代理发起。** `tests/real/selected-outputs.mjs` 启动隔离的 [ComfyUI 0.48.0](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a)，CPU、无第三方节点，对照 `/api/object_info/SaveAudioAdvanced`：MP3 首、续页与设备一致，MP3 标记用于 Opus 时明确拒绝，保存模板中 Opus 的五个质量选项逐一相等，设备历史仍为 0。随后真实运行被选取的两条输出支路，核对同键重放不重复、未选分支不在设备记录中；后端停止后读回 **683 字节 PNG／8,890 字节 FLAC**，与先前设备字节一致。另一条标记色卡核实了 `host-proof check` 的设备侧功能；SDK 提交并不是 AGY 提交。
2. **官方 AGY 真实回合尝试：认证前置条件未满足。** 只使用临时 profile 和官方 CLI 安装，从 `agy plugin list --json` 核对启用路径。一个隔离的真实 CPU 后端已监听；已装包的 `prepare` 生成该次随机请求，交 `agy --print` 发起。CLI 返回 `status=ERROR`、认证错误、0 回合；外层限时为 20 秒，设备历史 **0 → 0**。没有宿主工具记录，没有从设备生成内容返回原对话。没有索要或导入账号凭据。随后**单独**指向同一官方已装目录执行上一项 SDK 验证，并卸载临时插件，两者不混作一次成功。
3. **要真正关闭联合验收门槛**：在已安装插件、已登录 AGY 且能访问本机 ComfyUI 的机器执行 [宿主验收准备](../host/WINDOWS.md#windows--本机真实环境验收)，在真实 AGY 对话中使用 `host-proof prepare` 输出的请求。由插件完成连接、在线预检、一次提交、等待和结果媒体回读；再以相同 nonce、`jobId`、`promptId` 只读核对设备记录和像素。**同一回合的工具记录和设备证据都吻合才算通过。** 不能用两种调用者拼出成功；不需提供登录凭据、会话内容或整个设备历史。

**验证记录：** Node 24.22.3，开启 Chromium 158、官方 agy 1.5.28、真实 CPU 节点声明检查的完整 `npm run verify`：**587 项，578 通过、0 失败、9 条件跳过**（旧正式包、旧 Broker 和未受管上游输入未提供）。编译、类型、独立解包校验都通过；本轮没有在 Windows 或最低支持 Node 22.15.0 上重跑全库。首轮整合测试发现旧夹具只塞了一个零字节却声称是 PNG，并假定任务不明时仍会发无主预览。保留并发/重置场景，改用真实 1×1 PNG，断言未知归属的帧根本不分发；相关三份测试 19/19。发行包工作目录分开验证，不把仓库源码直接运行等同安装验收。

```bash
AGY_REQUIRE_CLI=1 AGY_CLI=/path/to/agy AGY_TEST_CLI=/path/to/agy AGY_CHROMIUM=/path/to/chromium npm run verify
node tests/real/selected-outputs.mjs /path/to/ComfyUI /path/to/its/venv/bin/python
# 可选：AGY_ROUND18_REAL_URL 指向本人隔离的 ComfyUI，可在默认测试内复核 SaveVideo 的实际节点声明。
```

---

# 第十七轮：全仓矩阵与联合宿主验收

**已验证**：在基线 `f29b781` 上完成本轮代码审查、修复及复验。Linux Node 24.22.3、Chromium 158、官方 AGY CLI 1.5.28：全量 `npm run verify` 共 **568 项，559 通过，0 失败，9 条件跳过**；含 7 份新测试文件、20 项回归，另有不在默认套件中执行的独立真实 CPU 程序。类型检查、编译、清单、两份 ZIP 的逐项哈希、共同文件字节和独立解包 MCP 握手通过。首次并行集成遇到两处任务身份/兼容状态断言失败，修正后在同一构建上复测，未放宽原断言。

**不能据此宣告**「已登录的真实 AGY → 插件工具 → 真实 ComfyUI → 原对话收到结果」完成。下面三种结果分别记录，没有把不同调用者拼成一个成功案例。

| 实际调用者 / 安装环境 | 路径与观察 |
| --- | --- |
| **官方 AGY 发起真实回合：未通过认证前置条件** | 官方 Linux CLI 在无用户凭据、已安装插件且真实 CPU 后端运行的隔离配置中，以 `agy --print` 发起仅用插件的请求。实际提示需要登录，受限时长内未登录；结构化结果为 `authentication failed or timed out`、0 回合，ComfyUI 历史 0 → 0。没有发出工具调用。CLI 的 `mcp list --tools`、`mcp get` 均非此版本支持的调用入口；安装/列出插件不是执行。没有索取凭据或绕过登录。 |
| **官方 AGY 安装，但直接 stdio 调用** | 本轮候选包由官方 CLI 受管安装，从其插件清单取出**真实安装路径**，运行已装包里的 smoke。连接真实 ComfyUI 0.48.0，导入/预检/提交一次，返回 128×96 PNG；同键找回原任务。最终代码打入 ZIP 后再做一次隔离的官方安装，从清单解析安装路径，并将下行的 SDK 脚本指向该目录；多输出、离线读档及随安装包交付的色卡校验器再次通过。两次卸载仅影响临时配置。这里不是已登录 AGY 代理或桌面 UI 驱动。 |
| **SDK 驱动的独立真实后端测试** | `tests/real/selected-outputs.mjs` 起自己的回环服务和临时目录，官方 [ComfyUI 0.48.0](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a)、Python 3.12.16、PyTorch 2.9.1+cpu，禁用自定义节点。从发行入口经 `/api` 预检五节点图并选择两种输出；设备历史确有四节点和两个输出，未选的另一存图分支不存在。改宽后 PNG 是 96×72，同键重放仍只一条历史。停掉设备后拼回 PNG/FLAC，与先前直接从设备取得的 **683/8,890 字节**一一相等。另发一条独立带随机标记的色卡，核对 `host-proof check` 设备侧检验确实能读取官方后端数据；其调用者仍是 SDK。不是 GPU 性能或画质验收。 |

### 分区覆盖矩阵

按开始时 Git 跟踪的 92 个 `src/` 条目（含库说明）、14 个发行脚本、宿主清单/入口、示例、CI、规则/技能和文档分区。原生/兼容路径、真实进程和前端均在范围内；“无新增改动”表示审查和现有回归没有证实新问题，不表示证明该区域无缺陷。

| 源码与用户入口 | 检查场景、裁决、证据与边界 |
| --- | --- |
| MCP `src/mcp/{server,tools,scoped-registry,scoped-calls,catalog-page,ui-bridge}.ts`、job-text/choice/receipt 助手、`src/scoped/contracts.ts` | 核对 public schema、私有旧 wire、作用域分派、原图/已存图、两种 UI 资源、错误与进度。SDK 注入一次可选通知发送故障，基线在设备接受后错误退出；修复保持原任务。stdio 回归旧输出过滤/分页、媒体图片块限额，单来源直取一页；两库和权限检查保留。没有新增公开写工具。 |
| 工作流及设备发现 `src/workflows/`、`src/scoped/library/`、`src/comfyui/{client,discovery,system-stats}.ts`、`src/merged/{node-policy,projection,workflow-identity}.ts` | 核对 UI/API 转图、子图/槽位、输出裁剪、Seed、别名、节点信任、候选与有界包体。原并列条件追踪、列表输入推荐、根路径返回 SPA、媒体返回网页四项在原基线复现；修复后同协议测试通过。端点选择探测只读；不宣称支持所有模型或第三方节点实现。 |
| 设备队列、任务与存储 `src/comfyui/{ws-monitor,queue-readback}.ts`、`src/jobs/`、`src/store/`、`src/shared/`、`src/merged/{submissions,receipts}.ts` | 查提交预留、稳定键、批次调度/暂停、WS 帧、单任务取消、写盘认领、文字和媒体范围。用重复队列行、矛盾标记、未 ACK 任务、缺字段消息分别核对零误取消、零伪完成。检查已提交但未核实、裁切归档和跨任务读控制；没有实测断电恢复或外部客户端任意竞争。 |
| 兼容引擎、服务、Sidecar、Hooks `src/scoped/{engine,service}/`、`src/sidecar/main.ts`、`src/{hooks/main,scoped/hook}.ts` | 检查 broker 读/写重放、取消的正/负证据、旧档持久化和补读、变更唤醒，以及 Sidecar 认领/回执/重新核权。只以可归属的设备历史和结构有效的队列确认取消，隐藏特定任务媒体后立即唤醒其 watcher。进程/回环夹具覆盖重启、断线、Hook 绑定与通知边界；没有登录态原会话实际收件。 |
| Studio/任务卡 `src/ui/`、`src/merged/{context,guarded-ui,ui-events}.ts` | Chromium 打开编译 HTML，在模拟宿主里操作队列、精确任务、预览/媒体、默认参数编辑、设备、通知目标和内联卡降级/销毁。3 个新增用例在旧产物均失败；修复后及既有 71 项相关回归全部通过。未将模拟宿主算作实际 AGY Desktop。 |
| 配置、包与说明 `src/config/`、`src/scoped/configure.ts`、`src/merged/directory-policy.ts`、`scripts/`、根 PS、清单、`.github/workflows/ci.yml`、`docs/`、`examples/`、`rules/`、`skills/` | 查路径与授权、更新事务/备份、插件/Sidecar 清单、工作流示例、Windows 入口和 CI。4 条回归覆盖过时索引下的并发授权、收据副本、缺 Hook 更新包、嵌套安装目录重定向。105 个依赖包/82 份去重声明核对未变。历史原始 ZIP、旧 broker、未受管上游安装夹具未提供；真实 Windows/PowerShell 5.1、桌面 UI、GPU/权重、自定义 Python 节点与侧车原对话送达仍需实机。 |

### 可复验的下一步

1. 在已登录的 AGY 和真实 ComfyUI **同一台机器**上，从已核对的安装包运行 `node scripts/windows/host-proof.mjs prepare http://127.0.0.1:8188`，端口换为实际回环端口。命令只生成提示，不调用模型、不写设备。
2. 愿意生成一张 128×96 色卡时，在真实 AGY 会话粘贴生成的请求，确认工具轨迹依次使用本插件的连接、校验、生成、等待、列输出及读媒体。只运行一次；不强制放行，也不改用终端或其他客户端提交。
3. 在本机用提示结尾给出的 `check` 命令，填回该会话收到的 `JOB_ID` 和 `PROMPT_ID`。校验器只读取相应历史和输出，核对随机标记、插件任务身份、实际节点/输入、PNG 校验与像素，输出 SHA-256。**同一次宿主工具记录与设备校验同时匹配**才可通过这一项；只要认证、工具调用、原会话读回或文件不一致就仍是待验。无需分享账号密码、登录链接、其他工作流或整个历史。

```bash
AGY_REQUIRE_CLI=1 AGY_CLI=/path/to/agy AGY_TEST_CLI=/path/to/agy AGY_CHROMIUM=/path/to/chromium npm run verify
node tests/real/selected-outputs.mjs /path/to/ComfyUI /path/to/its/venv/bin/python
```

---

# 第十六轮：发行入口与覆盖矩阵

**基线** `d9e6061`。依照 `git ls-files` 把本轮开始时的 92 个 `src/` 条目（含一份库说明）、14 个发行脚本、清单、CI、技能与文档映射到下面的操作面；已构建的 `dist/` 和供应商依赖不重复计作源码。5 个独立分区分别检查并修改；另做跨进程存储和发行入口集成。下表说明审查了什么、哪些行为实际跑过，而不是把全套通过数当作全覆盖。

| 操作面 / 检查位置 | 实际证据、失败和并发边界 |
| --- | --- |
| MCP 协议、宿主入口、权限与分派：`src/mcp`、`src/merged`、`src/scoped/{contracts,configure,hook}.ts` | SDK stdio 列出 45 工具、2 个资源；编译入口与 tsx 源码入口均读取构建出的应用。实测原生/关联旧档、静态拓扑过滤续页、冲突字段、旧任务进度与不支持的实时核对、跨作用域隔离；两个来源同名图像用清单中不同的 jobId/outputId 均可读回。未承诺能获取任意第三方宿主身份。 |
| 图、节点目录与模型：`src/workflows`、`src/scoped/library`、`src/comfyui/discovery.ts` | 检查 UI/API、子图边界、连线与节点槽位、输出裁剪、条件追踪、参数/Seed、局部节点声明、打包及参考资料。真实 stdio 并行校验好/坏图；无节点声明不编造槽位边界。用临时 XDG 状态和回环 HTTP/WS 检查 Linux 端口锁。10 份公共图样本做**离线转换**，4 份转换成功，6 份不支持的代理/提升控件明确要求导出 API 图；未运行其模型。 |
| 连接、原生任务与托管批次：`src/comfyui/{client,ws-monitor,queue-readback,system-stats}.ts`、`src/jobs` | 检查命名空间、只读探测、POST/取消、切换设备、启动恢复、排队次序、早到/迟到事件、批次调度与结果回收。回环夹具覆盖可选别名、HTML、超时/断线、取消与完成竞态、未确认 POST 不重投。另有下述公开后端实跑。 |
| 兼容引擎、Sidecar 与 Hook：`src/scoped/{engine,service}`、`src/sidecar/main.ts`、`src/hooks/main.ts` | 真实进程的启动/停止、读端关闭、接管、通知授权变化、持久化、迟到历史和 marker/client 身份不符；显式取输出能补回迟到文字，普通快照不夹带正文，后续分片不再读设备。测试中的 AgentAPI 是隔离接收端，不是登录会话。 |
| 存储与共享数据：`src/store`、`src/shared` | 两个 stdio 进程同时同名导入，避开遗留裸图与技能包，两者 ID 不同、原文件逐字节保留。移走已开进程的索引后拒绝写，不生成新图；恢复同一文件后可继续。检查已有原子写失败、文字目录/分页、容量和日志测试。并非断电、网络文件系统或磁盘压力验收。 |
| Studio 与任务卡：`src/ui` | Chromium 158 使用沙箱宿主和编译的 HTML，经 stdio/MCP 读取。覆盖陈旧/无版本默认值、只写修改字段、英文/中文反馈、任务切走又切回、部分宿主上下文更新、设备确认、批次、候选节点、分页与媒体回读；完整修订回归检查拒绝后确实显示错误。非原生 Desktop UI。 |
| 更新、安装、打包：`src/config`、`scripts`、根 PS 包装器、清单、`.github/workflows/ci.yml` | 实际 Linux 官方 agy 1.5.28：隔离配置中验证、安装、已装 stdio/UI 探测及卸载。针对性测试含事务内某行损坏、别名并发更新锁、备份清理拒绝、无效具名 Hook；分开验证安装/源码 ZIP 的哈希、共同运行字节和解压握手。新增的 Windows CI 不等于已在 Windows 跑过。 |
| 文档、示例与一致性：`skills/`、`rules/`、`examples/`、`docs/`、`README.md`、架构与构建元数据 | 核对发现/读取/运行/恢复示例，修正旧档核对和结果读取说明；生成实际工具/资源库存并对照宿主注册。随包示例实际运行仅限下述无模型路径；`docs/upstream/collect-licenses.mjs --check` 对照 105 个包、82 份去重声明无变化。 |

**真实 ComfyUI，不是 Mock：** 在隔离目录运行官方 [ComfyUI v0.48.0](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a)，Linux、Python 3.12.16、PyTorch 2.9.1+cpu、禁用自定义节点。运行 `node scripts/windows/smoke.mjs --url http://127.0.0.1:18286 --generate`，HTTP/WS 连接成功、读到 1,119 类节点，通过导入/预检/提交/等待/原键找回/重放和 128×96 PNG 核对。另用真实 SDK 直接连接同一服务的 **`/api` 挂载点**：错误槽位预检返回 `BROKEN_LINK` 且没有新增历史，随后按设备及模板版本运行有效图，使用清单给出的 `jobId,outputId` 读到 80×72 PNG；重放后服务器历史相对该次验收起点只增 1 条。没有安装模型或测试 GPU 图像质量。

**本轮门禁：** Node 24.22.3，带实际 Chromium 和官方 CLI 的 `npm run verify`：548 项，539 通过、9 条件跳过、0 失败。新增 7 个定向测试文件、24 个用例。全套首跑暴露了旧 UI 错误提示夹具没有实际编辑或可核对版本；改成真实改值、核对精确写入体后重跑，而非移除断言。旧 ZIP、旧 broker 和未受管安装原件未提供，9 项未计通过。实际 Windows/PowerShell 5.1 安卸载、GPU 采样、真实登录会话的 Sidecar 通知、任意第三方节点兼容性仍需相应机器、授权或模型。下一步先在 Windows 执行 CI 和两个安装生命周期，再在用户授权的宿主跑模型工作流与通知。

```bash
npm ci
AGY_REQUIRE_CLI=1 AGY_CLI=/path/to/agy AGY_TEST_CLI=/path/to/agy AGY_CHROMIUM=/path/to/chromium npm run verify
node --import tsx --test tests/round16-*.test.mjs  # 先构建；浏览器项需要 AGY_CHROMIUM
```

---

# 第十五轮：发行入口与只读设备回归

**基线：** `525c481`。Linux，Node.js 24.22.3；真实 MCP 客户端通过 stdio 启动仓库的发行入口。Chromium 158.0.8127.0 打开构建出的 HTML，MCP Apps 宿主由测试桥模拟；ComfyUI 响应由回环 HTTP/WS 夹具提供。以下不是 Windows Desktop、GPU 或已登录 AGY 对话的结果。

| 入口 | 本轮核对的行为 |
| --- | --- |
| `comfyui_list_nodes` | 精确查询、按分支取值、续页、搜索未命中和错误路径；含点号的键保持原样，数字和布尔值不转为字符串。只读精确类的目录，不发生成。单测另验全局投影预算、不修改原始定义、超大条目和重复分支。 |
| stdio 校验、导入、运行 | 同类型的错误目标/槽位不会被借线；无效图不存入库，未见上传或 POST /prompt。保留真实扇出语义：两个消费者可从同一输出取值，但各自的线 ID、目标与槽位必须一致。 |
| stdio 连接恢复和按 ID 查任务 | 启动时的队列快照只读一次，按任务读取各自历史；在队列内的项仍有排名，历史已完成项仍返回文本。无队列、无历史不冒称终态。调用单项实时核对后能观测到任务转为运行中。 |
| 发行版 Studio 与任务卡 | `integration-ui-surface.test.mjs` 与 `ui-plan-r6.test.mjs` 共 23 项全部通过。涵盖无设备、确认期间端点变化与切回、明确再确认时只发一次且限定所示端点。 |
| 官方 CLI | 官方 Linux 版 Antigravity CLI 1.5.28 在隔离配置用 `agy plugin validate --strict --json` 查验插件，0 条问题。未登录 Google 账号。 |

**公共画布对照（仅离线转换）**：对固定提交 `122c445307a8af3e48d1e62e95e75b7bfa521ece` 的 [SD 3.5](https://github.com/Comfy-Org/workflow_templates/blob/122c445307a8af3e48d1e62e95e75b7bfa521ece/templates/sd3.5_simple_example.json)、[SDXL Turbo](https://github.com/Comfy-Org/workflow_templates/blob/122c445307a8af3e48d1e62e95e75b7bfa521ece/templates/sdxlturbo_example.json) 和 [Image Channels 子图](https://github.com/Comfy-Org/workflow_templates/blob/122c445307a8af3e48d1e62e95e75b7bfa521ece/blueprints/image_channels.json) 运行转换器，分别产生 7、9、1 个 API 节点，输出与基线一致。含不支持的代理控件或位置映射的样本仍与基线一样要求导出 API 图。这不是模型执行或图像质量验证。

**完整门禁**：类型检查、构建、测试、官方严格清单校验、生成安装/源码 ZIP、逐文件哈希与公共运行文件一致性、两份解包后的 MCP 握手均通过。全套 524 项：514 通过、10 条件跳过、0 失败。随后单独向安装生命周期夹具传入官方 CLI：这 10 项中的一项实际通过，核对到隔离配置下的安装、已装 stdio 握手、工具、UI 资源和卸载。其余 9 项依赖历史原始包、旧 broker 或未受管检出，未作为通过。此次未连接真实 ComfyUI 或 GPU，未验证实际 Windows、PowerShell、账号通知或已登录的原生宿主。

四个定向文件（`mcp-model-reliability`、`node-choice-limits`、`workflow-canvas-link-identity`、`jobs-bulk-reconcile`）共 12 项通过。全套首跑还发现四项旧测试共用的手写正例重复使用了同一根线；保留其预期的两个 CLIP 消费者并补齐第二根线后，重新跑全套。可复验：

```bash
npm ci
AGY_REQUIRE_CLI=1 AGY_CLI=/path/to/agy AGY_TEST_CLI=/path/to/agy AGY_CHROMIUM=/path/to/chromium npm run verify
```

---

# 本轮 AGY 与 ComfyUI 验收 · 基线 `6a970cb`

环境为 Linux，Node.js 24.22.3，Chromium 156.0.8078.79，官方 Antigravity CLI 1.5.28，官方 ComfyUI 0.48.0（`96489a7`，PyTorch CPU）。两个 ComfyUI 实例使用独立的用户和输出目录。验收工作流采用无需模型的本地节点。

| 验收点 | 结果和证据 |
| --- | --- |
| 官方 AGY 安装 | 官方严格校验返回零条问题。安装到隔离配置后，`agy plugin list --json` 显示插件已启用，并登记了 MCP 服务、规则、技能和 Hook。 |
| 已装插件 → 真实 ComfyUI | 从 AGY 安装目录读取清单并启动原生模式的 stdio 服务。握手返回 45 个工具与两个 MCP Apps 资源。验收客户端按宿主协议提供测试会话标识。 |
| 选设备与失败恢复 | 实际连接失败后仍能访问原设备。切至第二个实例后，携带旧地址的运行和清队列请求被拒绝，第二台无新增历史。旧键重放回到原任务，第一台的归档仍可读。 |
| 转图、参数与幂等 | v1 画布导入后将宽修改为 144，并只选输出节点 2。收到 WebSocket 进度与一张 144×96 PNG。用幂等键找回和重放后，设备历史仍只增加一条。 |
| 保存、同步和输入上传 | 将新版本的执行图写入 userdata 中的嵌套 `.JSON` 文件。按 ComfyUI API 回读宽度为 152，并从同一目录同步回来。旧模板版本被拒绝。将原 PNG 上传，再用真实 `LoadImage` 生成 144×96 输出。 |
| 批次与队列 | 托管批次从暂停开始，跳过第二项后恢复，逐项得到「完成、跳过、完成」。从第二台设备的队列取得关联回执，并定向取消仍在等待的外部任务；设备确认该项已移除。 |
| 代理与进度文字 | 用只暴露 `/api/*` 的回环代理访问第一个实际实例。基线的冒烟脚本报告 WebSocket 未连通；修复后经 `/api/ws` 出图、找回原提交键并验得 128×96 PNG。真实 `GetImageSize` 结果可按原任务和节点分片回读。 |
| 媒体 | 真实设备输出 PNG、128×96 VP9 WebM、16 kHz 单声道 1 秒 FLAC。对三种文件的设备原始响应和插件归档分片逐字节比较；使用 ffprobe 确认视频和音频格式。 |
| Studio | 真实 Chromium 通过测试宿主打开已装插件的 Studio。在面板点击「一键运行」，检查发出的设备地址和模板版本，最终在真实 ComfyUI 历史确认一张图。 |

`npm run verify` 共 516 项，507 项通过、9 项条件跳过、0 项失败。跳过项需要未提供的历史安装包、解包目录或未受管上游样本。最终运行文件另通过 48 项定向回归，冒烟命令通过 3 项回归。安装包和源码包均核对逐文件哈希、公共运行文件和解包后的 MCP 握手。

真实 AGY 对话调用等待 Google 登录。CLI 已实机验证安装与清单读取；生成链路由测试客户端从安装目录启动。GPU、Windows Desktop 宿主和 Sidecar 会话通知的验收状态为待测。

可用下列命令复跑完整回归与一张实际无模型色卡。

```bash
AGY_REQUIRE_CLI=1 AGY_CHROMIUM=/usr/bin/chromium npm run verify
node scripts/windows/smoke.mjs --url http://127.0.0.1:8188 --generate
```

---

# agy-comfyui 0.2.2 合入验收

以 `zhu748/agy-comfyui` 的 `9137d60` 为基准，在 Linux 运行仓库的完整 `npm run verify`。165 项测试中 155 项通过、10 项按原测试条件跳过、0 项失败。官方 `agy 1.5.27` 严格校验通过。

新增测试使用实际打包的 stdio MCP 入口、回环 ComfyUI 模拟服务和真实 Chromium 沙箱，覆盖外部任务接管与隔离、迟到的历史、64 位 Seed 实际 HTTP 请求体、选择输出、持久批次控制，以及拒绝提交后的任务 ID 和节点错误。原工作台的旧档恢复与结果浏览链路继续通过。一次原链路测试中，采样到 DOM 为 60 毫秒，完成到 DOM 为 53 毫秒。

Windows GPU、本机 Antigravity App 及真实 Agent 唤醒仍需在目标设备验收。[合并记录](CONTROL-MERGE.md)

---

# agy-comfyui 0.2.1 验收

## 本轮验证了什么

两个真实旧版本的源码和安装包均核对 SHA-256；以旧 MCP 写入资料，再从 GitHub Studio 的普通入口读取、运行、搜索、导出和回退。0.2.0 的通过结果不计入 0.2.1。下方保留原 0.2.0 历史报告供比较。新功能对照与有意不移植项见 [行为矩阵](PARITY-0.2.1.md)。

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
| 单服务的整合 | SDK 读取发行配置启动唯一 MCP；实际 tools/list、resources/list 和入口元数据见 [MCP-INVENTORY.json](../MCP-INVENTORY.json)。全屏与侧栏均打开相同 studio.html，另只有 inline-card.html。普通 API 对同一幂等键只提交一次；恢复旧键后同一列表展示旧和新记录，不扫描其他人的库。 |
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

## 第八轮：大型工作区读取

在已推送的基线 `b510a3a` 上独立验收。最低支持版本 Node 22.15.0 重跑 16 项新核心回归，**16/16 通过**。Node 24.22.3 + Chromium 158.0.8127.0 全库 **384 项：374 通过、0 失败、10 条件跳过**。两个 ZIP 均校验逐文件哈希、运行内容一致性与独立握手，官方 CLI / 旧正式产物及真实 Windows/GPU 的限制不变。验证命令仍为 `npm run typecheck`、`npm run build`、带 `AGY_CHROMIUM` 的 `node scripts/test.mjs`、`npm run package` 与 `node scripts/verify/packages.mjs`。

- `tests/mcp-editor-r8.test.mjs`：真实 stdio 加模拟设备，8 行编辑页 2,232 字节，对照完整详情 809,061 字节；可读第 500 个以后的真实候选，目录或模板版本变化不混页。显式保存只动已编辑键，落盘时核对版本，不触发上传/生成。
- `tests/ui-editor-r8.test.mjs` 和现有 UI 回归：实际 Chromium 编辑跨页数值、精确 Seed、可选目标、归档映射并按原版本保存；去掉最后一个输出需显式确认。旧服务只在操作人点击后读全量，不在打开模板或翻页时触发。
- `tests/jobs-list-r8.test.mjs`、`tests/studio-workflow-row-r8.test.mjs`：合成 48 个批次，热操作的完整计划读取从 19,144,872 降到 0 字节（不含文件属性读取）。2,000 个参数的模板摘要不读取当前值、也不枚举技能文件。
- `tests/scoped/review/r8-bounded-catalog.test.mjs`、`tests/workflow-editor-r8.test.mjs`：旧工作室 110 个任务/3,520 个资源分页，检查顺序、总数、作用域、显式重试的单图读取；只读投影按实际窗口读取当前文本和候选。没有把合成数据结果外推为真实设备耗时。

## 第九轮：文字输出留存和只读分页

本轮在第八轮已封存结果上继续，完整双轮补丁以 `b510a3a` 为基线。最终 Node 24.22.3 + Chromium 158.0.8127.0 全库 **414 项：404 通过、0 失败、10 条件跳过**。最低 Node 22.15.0 无 Chromium 另一次全量 **414 项：364 通过、0 失败、50 条件跳过**。构建、类型检查、运行/源码 ZIP 独立解包、哈希和 MCP 握手均通过。外部官方 CLI、旧正式包、真实 Windows 宿主和 GPU 仍未在本轮验证。

- **真实协议，无额外生成。** `tests/mcp-text-r9.test.mjs`、`tests/integration-mcp-parity.test.mjs` 和兼容引擎专项通过实际 MCP stdio、回环 HTTP/WS 收集文字。检查目录不含正文/图/参数，按原任务和节点读取，跨作用域拒绝，旧 Broker 回全条任务时不转发；读操作不增加设备请求。
- **保留与完整性。** `tests/text-output-core-r9.test.mjs`、`tests/jobs-text-r9.test.mjs` 覆盖长文本、UTF‑16 代理对、20 节点上限、已淘汰/未知、旧记录、实时与历史冲突。相同文本的重复观察不破坏读游标；真实变化会使旧版本失效。无法明确分配给两个活动任务的文字不落入任一任务。
- **旧工作室、故障和关闭。** `tests/scoped/review/r9-text-output.test.mjs` 验证断线恢复、显式和关联读取、校验原请求归属、归档未知、回执不能读正文。首次全库验收暴露重启测试清理顺序问题：删除临时工作区前必须等待恢复引擎停止。产品端现在让并发关闭共享同一持久化等待；终态文字写失败也释放内存。故障回归和关停用例均实际执行，不以增加超时时间替代。
- **UI 与包体。** `tests/ui-text-r9.test.mjs` 在 Chromium 检查精确分页、冲突、界面预览和留存范围区别、旧记录、Unicode 和纯文本渲染；仅进度卡片不读正文。验包时发现为内部只读入口引入完整 schema 库会让 Sidecar 达 1,344,117 字节。拆开公开协议 schema 与内部小型校验后，最终产物是 **589,272 字节**，未捆绑 Zod；与公开输入的校验一致性另有专项测试。第八轮独立快照为 564,393 字节。

## 第十轮：缺失依赖与连接恢复

在 `0f3243d` 上独立验收。Node 24.22.3 + Chromium 158.0.8127.0 全库 **429 项：419 通过、0 失败、10 条件跳过**；最低 Node 22.15.0 的新增非浏览器专项 **13/13**。命令：`npm run typecheck`、`npm run build`、指定 `AGY_CHROMIUM` 的 `node scripts/test.mjs`、`npm run package`、`node scripts/verify/packages.mjs`。本轮验包改为检查两包哈希、运行文件内容一致后，再在**两个不同目录**分别从安装包、源码包启动、读取 MCP 工具及两个 UI 资源。旧记录中“双包独立握手”的表述过强；历史脚本的直接证据是一次安装包启动及两包运行文件字节相等。

- **缺失类证据**：`tests/mcp-node-candidates-r10.test.mjs`、`tests/workflow-node-dependencies-r10.test.mjs` 经真实 stdio、回环设备及本地测试快照，覆盖精确匹配/核心/未知、恶劣元数据过滤、超限、端点混用、离线与旧作用域。不会请求 Manager；不增加上传或任务，不把候选当成授权。
- **原生恢复**：`tests/jobs-startup-r10.test.mjs` 在基线上复现设备首次上线后旧任务未核对。修复后真实 stdio + HTTP/WS 依次观测到启动失败的队列 GET、上线后的队列 GET、指定任务历史 GET；空闲时为零，没有 POST，无需 AI 主动等待或重试。
- **旧作用域和 Studio**：`tests/scoped/review/r10-cancel-boundary.test.mjs` 通过真实 Broker 验证首次/回退前断开不派发，已派发后的失败或断连只读核对，不报伪取消。`tests/ui-device-queue-r10.test.mjs` 用 Chromium 覆盖有限列表、不可用历史、切换设备再切回、关窗/换页、迟到接管和不具名设备。
- **外部限制**：未在真实 Windows Antigravity、GPU、自定义 Python 节点或真实 Manager 上运行；10 项旧发行包、官方 CLI 和外部安装条件测试保持条件跳过。没有将上游文档对照或协议替身记成设备实测。

## 第十一轮：接线证据和队列接管

双轮基线为 `0f3243d`。最终 Node 24.22.3 + Chromium 158.0.8127.0 全库 **446 项：436 通过、0 失败、10 条件跳过**；最低 Node 22.15.0 未启用 Chromium，另次全库 **446 项：391 通过、0 失败、55 条件跳过**。类型检查、构建、插件结构、两种 ZIP 的逐项 SHA/共用运行文件一致性、各自隔离解包的真实 MCP 握手均通过。命令沿用上轮，最终源码与运行包均不含依赖目录或测试用户数据。

- **工作流/MCP**：`tests/workflow-connection-view-r11.test.mjs`、`tests/mcp-connections-r11.test.mjs` 验证输入目录、精确来源槽、环/下游排除、类型未知、过期翻页、并发外部编辑、设备切换和旧范围拒绝。合成模板的完整详情 709,575 UTF‑8 字节，端口页 912 字节；目标端口的一次精确类 GET 与候选的一次目录 GET 分别核对，未上传、未提交。
- **设备队列/持久化**：`tests/jobs-queue-attach-r11.test.mjs` 经真实 stdio 和两个回环设备验证相同任务编号、A→B→A、交叉会话/服务重启、缺少归属、归档时切换。过期回执不读取另一个设备，不自动关联；已经关联则只回原范围任务 ID，不能报成未关联。已取得的指定历史不再重复读取。
- **Studio/兼容设备**：`tests/ui-device-queue-r10.test.mjs` 实际 Chromium 覆盖点击回执行为、主动手输流程、已关联但回读失败、迟到界面响应。`tests/scoped/review/r11-http-readiness.test.mjs` 覆盖重新打开的工作室：HTTP 查询与验证时零 WS 握手/零生成，WS 未连时不提交；恢复后用户显式运行才产生一次 POST。
- **真实环境未验证项**：未把协议设备当真实 GPU、第三方节点实现或 Manager 安装；未在 Windows Antigravity、官方 agy CLI 和历史正式安装包上验收。新连线候选不等于自动修线/授权；旧记录如已将推断端点写死且无来源标记，不可凭今天的数据追溯原始设备。

## 第十二轮：假设连线与队列观察成本

从 `846be4b` 独立验收。Node 24.22.3 + Chromium 158.0.8127.0 整套 **467 项：457 通过、0 失败、10 条件跳过**。最低 Node 22.15.0 的本轮新增非浏览器专项 **19/19**。类型检查、构建、打包、两种 ZIP 的校验和/共用内容相等及分别解包后的独立 MCP 入口均通过。

- `tests/mcp-edge-preview-r12.test.mjs`、`tests/workflow-edge-variant-r12.test.mjs`：实际 stdio、回环设备验证来源/模板/设备变化、分页外但可证明的来源、拒绝旧作用域、源图不变，以及预演能解除目标上的循环。检查零 POST/上传/保存，已经或仍被本地策略阻止可以与插槽匹配同时出现。
- `tests/jobs-queue-readback-r12.test.mjs`：合成 25,000 节点图取节点值 25,000 次 → 10 次，仍精确计数所有键；8,000 行排序键读取 158,470 次 → 8,000 次，前 100 项逐行相同。请求仍是一次队列 GET、按需一次历史 GET；不以 GET 数量推算真实 GPU 延迟。
- `tests/scoped/review/r12-output-evidence.test.mjs`、`tests/ui-node-candidates-r12.test.mjs`：两个 Broker 中已成功但历史尚缺媒体的任务能保留并补齐；实际 Chromium 验证本机候选仅按需出示、换回同地址也不恢复陈旧结果。Sidecar 与通知范围不扩大。
- `tests/package-snapshot-r12.test.mjs` 验证两包共享条目即使在本机变化也保留初次读取字节。额外用相同冻结输入运行旧/新真实打包器：压缩调用 313 → 259，输入 12,616,462 → 7,496,465 字节，安装包和源码包对应结果均用 `cmp` 验证完全相同；不是跨版本包的哈希相等。未验证真实 Windows、GPU/自定义模型、原生宿主或真实 Manager/官方 CLI；历史安装条件跳过未计作通过。

## 第十三轮：新模板的授权与落盘

双轮共同基线为 `846be4b`。最终 Node 24.22.3 + Chromium 158.0.8127.0 整套 **486 项：476 通过、0 失败、10 条件跳过**；最低 Node 22.15.0 未启用 Chromium，另一次全库 **486 项：428 通过、0 失败、58 条件跳过**。类型检查、编译、安装/源码 ZIP 哈希及运行内容一致性均通过；两种 Node 分别在两个 ZIP 的独立解包目录完成真实 stdio 发现。另将安装 ZIP 单独解开，以其二进制运行一条端到端“预演 → 明确另存”的成功用例，不仅测试源码目录。

- **端到端新建**：`tests/mcp-edge-save-r13.test.mjs` 验证在原会话、原设备与固定版本上建成新模板、原始文件字节及源记录不变、成功只含新 ID/版本、未触发上传或 POST。覆盖凭据篡改/过期、设备目录或源版本变化、非可转移媒体授权和同目标重试；成功案例从发布包再跑一次。凭据在读取中途到期也不写入。
- **原子与故障**：`tests/store-edge-variant-r13.test.mjs` 经真实并发写锁验证旧索引、未编目文件、相似大小写/规范化形式、孤立 Skill 目录均不被覆盖。分别验证原始文件创建失败、原始文件出现但索引写入失败、以及已落盘但后续确认出错，保留用户已有信息、不谎报新图已验证。`tests/workflow-edge-draft-r13.test.mjs` 核对必要的图值及 64 位 Seed 精度，同时排除原注解、Skill/媒体回执等外围信息。
- **权限与界面**：`tests/scoped/review/r13-edge-variant-routing.test.mjs` 走 stdio 实际验证匿名、显式旧会话、同名歧义、跨用户上下文和已关联工作区路由；旧库/源图不改，错误作用域不访问设备。`tests/ui-device-queue-r10.test.mjs` 经 Chromium 分开显示设备编号、已知顺序、抽样类和历史上限，不新增设备请求。
- **边界**：所有 ComfyUI 行为由本机协议替身提供。未验证真实 Windows Antigravity、GPU/第三方模型、Manager 现场及官方 agy CLI/历史发行包。兼容引擎 R12 的延迟输出修复不表示原生历史必定完整。

# 第二十七轮：从两个提示词到原设备上的产物

在 `cb9e6ff` 的 356 项 Git 跟踪文件上划分审查范围：99 项 `src/`、20 项 `scripts/`、179 项 `tests/`、7 项 `dist/`，其余为清单、工作流示例、CI、说明、技能与许可。独立分区提交反例和测试，整合后再跑全套和发行包。这是按入口和失败场景审查，不是声称每一行都经真实宿主执行。

| 代码与材料 | 复查场景及证据 |
| --- | --- |
| `src/mcp/` 的 server、tools、scoped 注册/路由、call-scope、各类目录/分页/收据、工作流和 UI bridge；`src/merged/` 的身份、视图、提交、目录/节点许可和媒体投影 | 正常工具与显式旧协议分开；原生重试在校验前、留号后及 HTTP 派发前均检查来源，推测地址与修改的图未送出，单独输出补录仍能重试。旧库统一工具用的短首段与非零偏移不会暴露数据或游标；无归属的客户端拿不到文件信息。旧原生归档和设备 /view 读取中途被隐藏，最终答复不交付此前选中的字节；完成收据仍有效，但不列已隐藏项。覆盖真实 stdio 和受控设备，见 `round27-mcp-{legacy-media,retry-source,native-media-visibility}`。 |
| 全部 `src/workflows/`（图、转换、条件、参数、Seed、类型/选项、输出裁剪、接线、依赖、预设/传输）、`src/comfyui/{discovery,system-stats}`、兼容图形库与五份示例 | 旧版四个新增专项全失败：两个活动正向输入、同节点多文本字段、嵌套边界证据和有实况声明的临时图。修后可逐插口编辑，缺少唯一证据不改；定义表、内外同号边、错误的显式指针、有效旧格式都覆盖。另审查回环发现及 /api 挂载、API/画布导出优先级、模型选择、精确大 Seed、参数分页与预设安全；邻近独立测试 94/94。参照 [ComfyUI 前端子图展开](https://github.com/Comfy-Org/ComfyUI_frontend/blob/main/src/platform/workflow/core/utils/workflowFlattening.ts)和[官方嵌套画布示例](https://github.com/Comfy-Org/workflow_templates/blob/main/templates/image_krea2_turbo_t2i.json)。不以导入成功代替授权或执行成功。 |
| `src/comfyui/{client,queue-readback,ws-monitor}`、`src/jobs/`、`src/store/store.ts`、`src/{sidecar,shared}/` | HTTP 路由/写前检查、二进制帧与 WS 归属、队列优先级、丢回执、恢复、批次/终态、媒体和文字归档、进程间锁、通知授权。新增两组四个旧版反例；带原设备确认的 ID、状态及诊断经另一进程写进度/终态后仍保留；Sidecar 切机不对新端点打听旧作业。邻近测试 57/57。不把文件系统锁说成横跨 HTTP 的事务。 |
| `src/scoped/{contracts,configure,hook,library,engine,service}` | 两个 Broker 的写权限、旧协议、恢复、上传、媒体/路径、文字、Sidecar 绑定及通知。从关停前的所有权读取、已派发取消、旧设备 404 回退到重新打开的结果共六个基线反例；等待图片时隐藏后，完成收据和目录查询不再列出当项。未删除文件、没有重发任务，未调用实际宿主会话。 |
| 全部 `src/ui/`（Studio/内联卡、RPC、设备/批次、工作流/媒体/编辑器、语言与样式）、`src/hooks/main.ts`、`hooks.json` | 实际 Chromium + 测试宿主：两张图重排，确认仍取原图；换页往返，迟到回执不送图；草稿选定的文字按确切插口发给预检。模板删除用两台独立 stdio 客户端：原版本、同名而非 ID、重复删除和不完整回执均不冒充成功。UI/Hook 邻近测试 123/123，通过窗口、权限、Hook 与通知回归；不等同 Windows 桌面或已登录宿主。 |
| `src/config/{paths,updater,bundle-update,bundle-checksums,managed-backup}`、PS/CMD 启动器、`scripts/{windows,verify}/*`、build/package/test/validate、清单、CI、规则/技能及项目文档 | 复核路径重定向、分支与提交锁、ZIP 路径/校验成员、更新事务/备份、安装收据、版本/规则和宿主预检。真实旧版在删掉规则的干净源码副本上仍能安装并报告 recognized，官方 list 实际没有规则。现版提供错名规则或仅含空白的技能均在安装前拒绝；实装的旧收据字节未变但规则名不对，inspect 为 verified + unconfirmed，而不是擅自修复或不能卸载。新增测试在 Windows CI 的便携环节登记；真实规则识别另用 Linux 官方 CLI。 |

**独立 SDK 与真实设备。** 使用[官方 ComfyUI 0.48.0 源码版本](https://github.com/Comfy-Org/ComfyUI/tree/96489a738aa2b10cf8505d63348543d5d9e0595a)启动独立回环 CPU 实例，禁用自定义节点、隔离 HOME/输入输出。两段活动文字使用实际设备声明，通用别名被拒，分别使用 `1.text`、`3.text` 的计划只改指定节点，设备历史仍空；没有加载文本或图像模型。真实保存的小 PNG 为 633 B、大 PNG 为 443,923 B：统一 MCP 和 Studio 均能交付完整小图；大图有限回复不返回未固定的首段，小图只要求前 24 B 也不返回供拼接的片段。另核对真实节点和模型目录、两个同名上传及设备重命名、失败前的 16×16 输出、只删除指定历史、停机后的 PNG/FLAC 和三帧 H.264（2,123 B 分五个版本固定的块读回）。

**定向取消的独立实机反例。** 另一套夹具暂停了取队时机；真实设备取消接口和 WS 未替换。在 `POST /api/jobs/{id}/cancel` 已发后暂缓把应答交还给插件，关闭协调器，释放应答再重开：记录为 cancelled，同键仍查回原编号，没有再次排队，没有请求全局中断。释放 worker 后另一项普通作业成功产生 PNG。这个受控时机检验的是恢复顺序，不是 GPU 调度或吞吐量。

**嵌套画布的执行证明。** 可复跑 `node tests/real/selected-outputs.mjs COMFY_DIR PYTHON`，或用 `AGY_BUNDLE_DIR` 指向已经安装的插件。内层输出误用外层的连线 ID 时验证拒绝、原设备历史不动；修正后，读回的三节点 API 图和设备实际执行图均为 EmptyImage → ImageInvert → SaveImage。创建且只创建一项任务，读取最终 PNG，逐像素验证 64×64 的 4,096 个 RGB 像素全部从黑色变为白色。这验证的是内置 CPU 图转换，不代表外部模型或任意自定义节点。

**宿主边界。** 官方 Linux AGY CLI 1.5.28 在新临时配置从解开的安装 ZIP 实际安装；列表中恰好一项启用的插件，注册唯一 MCP `comfyui`、`AGENTS.md`、`comfyui-events`、`comfyui-studio`；安装收据和已安装运行字节一致，无可选 Sidecar。卸载后列表无此项。设备验证使用独立 SDK 直接启动这份 MCP，不登录或经过 AGY 模型回合。未测真实 Windows AGY、GPU、自定义节点或将通知投递到真实对话。

**完整回归与交付。** Linux、Node 24.22.3、Chromium 158.0.8127.0，`npm run verify`：类型检查、构建、**782 项：774 通过、0 失败、8 条件跳过**，官方严格校验、两包各文件 SHA、共用运行字节相等及两次独立解压 MCP 握手均通过。8 项依赖未提供的历史原版 ZIP，未用重建包顶替。两条旧测试本身要求如今明确禁止的行为（双正向文本任选第一个、旧媒体固定返回前 12 B），已改为检验精确编辑/整文件正例与拒绝歧义/片段反例，不是删除测试。另从解开的源码包启动套件，外置相同锁定依赖，新增的 30 项全部通过。构建目录仍只公布 45 个工具及两项 UI 资源。
