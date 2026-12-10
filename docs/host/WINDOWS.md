# Windows 安装、升级和本地验收（0.0.1）

适用场景：保留现有 Antigravity、ComfyUI Desktop、Python/CUDA、模型和输出。只需要 Node.js ≥22.15，推荐受支持的 LTS；管理安装还需官方原生 Antigravity CLI（`agy.exe --version`）。没有 npm 安装、模型下载或开机服务。不要从未知来源运行脚本。按发布提供的外部 SHA256 核验 ZIP，解压到空目录，使用 PowerShell 5.1/7。中文路径可用；Linux 测试不能代替真实 Windows 与桌面宿主验收。

## 首次安装

```powershell
Get-FileHash .\agy-comfyui-0.0.1.zip -Algorithm SHA256
# 在完整解压包或预构建仓库根目录
.\Install.ps1 -ValidateBundle   # 官方严格校验 + 发行包真实 MCP/Studio 与任务卡两个 UI 资源的离线握手
.\Install.ps1 -CheckOnly       # 检查目标；不写入配置或安装插件
.\Install.ps1                  # 默认不安装 Sidecar 定义
.\Install.ps1 -InspectInstalled
```

重载 Antigravity。只打开原仓库的 ComfyUI Studio：同一队列、工作流、资产列表与设置。任务卡可内联呈现，但不是另一个入口。已有源码克隆的 dist 是可用的，不必执行构建。也可按上游方式用 Antigravity 的 GitHub/本地目录安装：这属于**宿主自行管理**的无收据安装，不要混用受管卸载脚本。无收据的目录，受管安装器**不会覆盖，卸载器不会删除**。

### 已有桌面宿主、没有 CLI：离线手工路径

优先使用上面的受管安装。若不能安装 CLI，但桌面宿主支持全局插件目录，先从可信来源核对并完整解压预构建安装 ZIP；退出宿主，在解压目录运行以下 PowerShell。**仅创建此前不存在的目录；发现哪怕是空的同名目录也停止，不复用、不覆盖。** 第一次引入这个插件时先不要复制 `sidecars`，避免历史宿主开关恢复后台进程。

```powershell
$ErrorActionPreference = 'Stop'
$src = (Get-Location).Path
if (-not (Test-Path -LiteralPath (Join-Path $src 'SHA256SUMS.txt') -PathType Leaf)) { throw '请使用已核验的完整安装 ZIP。' }
$parent = Join-Path $env:USERPROFILE '.gemini/config/plugins'
if (-not (Test-Path -LiteralPath $parent -PathType Container)) { throw '未识别宿主的全局插件目录，请先确认此桌面宿主支持该路径。' }
$dest = Join-Path $parent 'agy-comfyui'
if (Test-Path -LiteralPath $dest) { throw '已有同名项目，未复制，请先按升级章节核对。' }
New-Item -ItemType Directory -Path $dest -ErrorAction Stop | Out-Null
foreach ($n in @('plugin.json','mcp_config.json','hooks.json','dist','rules','skills','assets','examples','docs','scripts','LICENSE','NOTICE','THIRD_PARTY_NOTICES.md','README.md')) {
  Copy-Item -LiteralPath (Join-Path $src $n) -Destination $dest -Recurse -ErrorAction Stop
}
```

此路径不登记受管收据、**不运行官方 CLI 校验，也不保证每种宿主自动发现**。重载宿主，从插件列表确认出现 ComfyUI Studio；没有发现时保留现状并改用官方安装。复制若中断，勿在原目标重跑。卸载/回退前先停用与退出宿主，备份两处数据并手工将**这一个已核对路径**完整移到新的备份位置。受管卸载器会拒绝删除这种布局。

### 目录和任务的可见范围

有官方根会话元数据时，原会话及其子代理使用同一本机任务作用域；插件重启后可恢复该范围的原生任务。宿主没有提供根会话的全屏视图改用面板生成的临时随机凭据；只有仍持有**同一**凭据的面板重连才能识别该视图任务，新打开的面板不会继承旧私有权限。若希望关窗后继续，在 Studio 设置中主动保管本视图恢复码；下次在同一台电脑恢复。也可用本机命令 `node dist/scoped/configure.mjs --new-view-code` 生成不写入数据的强随机恢复码，再交给本机程序作为每次 MCP 请求的 `_meta["agy-comfyui/view-capability"]`（或填入 Studio 设置）。恢复码只恢复属于那个面板的原生任务，不携带另一次显式授权的旧工作室；要访问旧数据，仍需在新面板设置中重新关联原会话键。不要复用聊天名或自选短码，也不要分享这个可读取所属任务的凭据。声明为原生宿主、却既不传根会话又不传视图凭据的客户端不能提交私有任务，避免创建之后找不回的生成。普通 stdio 客户端如无这两种标识，则仅在其连接期间识别所属私有任务；不要以普通客户端自报的对话名代替身份。对于长时间生成，优先从带宿主会话身份的原对话提交，或预先明确授权完成通知，收到单任务回执后妥善保存。任何客户端都不会因为提供一个旧聊天名称而取得其他人的旧会话键。宿主启动环境及保留的根会话元数据是本机集成约定，不是跨用户密码或远程租户认证；不要把 stdio 转发给其他用户或网络。

### 传统工作流中的本地自定义节点

原有工作流与技能不会因为升级被删除。首次运行若报告未知/未授权节点，请先在本机核对**实际安装的 Python 实现、来源及节点类名**。只向具体设备明确授权所需的类，不能由 Agent 工具替自己授权：

```powershell
node dist/scoped/configure.mjs --trust-device-node MyReviewedNode --device-url http://127.0.0.1:8000
# 撤销同一设备上的相同授权
node dist/scoped/configure.mjs --untrust-device-node MyReviewedNode --device-url http://127.0.0.1:8000
```

省略地址时仅对默认 `http://127.0.0.1:8188` 有效。切换 ComfyUI 设备或端口不继承旧授权。该操作不安装节点/依赖，不是 Python 沙箱；不要批准自己尚未检查的第三方代码。已知云端节点不会因这个授权变为本地节点。

### 可选的后台任务及通知

只有确实希望持久监听才选 `.\Install.ps1 -WithSidecar`。它**只包含定义**，不改用户配置。宿主的 Sidecar 针对 `agy-comfyui/comfyui-watcher` 启用；本插件只有这一个后台进程。Git/手工安装自带定义：若上游同名 watcher 已经在宿主启用，升级前先停用它，以免恢复旧授权。0.1.0/0.1.1 独立版的 `agy-comfyui/studio` **不是新 ID**，不会自动沿用或重写；手动核对新 ID 及希望使用的项目。不要把已有配置文件替换成示例 JSON。旧的 `scripts/install.ps1 -EnableSidecar` 只请求包含定义，也不会修改宿主设置。无 Sidecar 时 MCP 活着仍能监听及同步等待；关闭所有客户端后不保证持续实时接收，重连时尝试恢复。

- **原会话通知**：本人在解压目录的本地终端运行 `node dist/scoped/configure.mjs --bind-current`。将短时一次性票据仅用于目标对话的 `comfyui_bind_chat({ticket})`，再在同一个 Studio 的设置中选择原会话通知。绑定依赖成功的宿主 PostToolUse 事件，不从不受信的 MCP 参数取得会话身份。
- **可选的新会话**：本人执行 `node dist/scoped/configure.mjs --new-project <宿主项目ID>`，并在宿主为 `agy-comfyui/comfyui-watcher` 指定**同一** projectId，再显式选择新会话通知。默认不会另外启动对话。关闭用 `node dist/scoped/configure.mjs --disable-notifications`，并关闭面板通知。旧设置单独存在时不会授权发送。
- 签发的回执最多授权指定的一个已结束任务，不是整个工作室的访问权。只为建立本机授权以后创建且符合绑定条件的任务发送。成功交给 agentapi 表示宿主命令接受，不等于已看到消息或 Agent 回复；遇到模糊结果不会自动重投。普通会话 Hook 也可以在该会话**已有**调用时提示新状态，不会主动唤醒休眠会话。
- 对于旧发行版遗留、尚未完成的任务，原会话键与原本机授权仍属于该历史数据；如需撤销它的旧通知或目录授权，保留兼容命令 `node dist/scoped/configure.mjs --session <原会话键> --disable-notifications`。这个路径是本机授权辅助程序，不是第二个 Studio。

**通知规则。** 本机路线和界面通知必须在**提交任务时**均已授权；之后开启、关闭再开启，或重新绑定，都不会补发更早任务。更早创建而没有逐任务授权记录的原生任务仍能查看，但不会仅凭当前开关自动发送。符合条件的成功、失败、已确认取消任务均可通知。安装并启用的 Sidecar 通过本地存储变更事件识别提交进程记录的终态；文件系统不支持事件时才依赖维护时钟。任务数据中的 `notificationDelivery` 只记录动作或宿主返回值：`attempted` 已保留一次尝试，`accepted` 为外部命令正常退出，`not_sent` 为明确未执行（如未找到 agentapi），`unknown` 为超时/非零退出等不确定结果。任何一种都不保证真实 GUI 已展示、Agent 已回复；不为模糊结果重投。

## 配置本机目录（普通 Studio，无须旧会话键）

只有本机操作人可以授权；面板仅展示当前选择。无需重新安装、复制或递归扫描模型。在能读取当前插件运行目录指针的本机执行（手动使用独立 profile 时先设置相同的 `AGY_COMFYUI_DATA_DIR`）。

```powershell
node dist/scoped/configure.mjs --models-dir "D:\ComfyUI\models" --workflows-dir "D:\ComfyUI\user\default\workflows" --output-dir "D:\ComfyUI\output"
# 只撤销所选用途；不移除文件：
node dist/scoped/configure.mjs --revoke-models-dir --revoke-workflows-dir --revoke-output-dir
```

默认模型列表仍来自 ComfyUI；显式调用 `comfyui_list_models({fromDirectory:true,type:"checkpoints",limit:25})` 才列本机该分类下的模型文件名，不读取模型内容。每次最多检查一层 4096 项，响应 `truncatedScan` 会标记截断。工作流目录只允许用 `comfyui_import_workflow({filePath:"…json"})` 导入指定的 ≤8 MiB JSON；不会自动导入。输出目录只用于自己任务已有记录的正式媒体：归档可用时先返回归档，否则在原本机设备仍被选中时定位已知输出。能定位文件不等于能通过插件读取任意路径、上传模型或删除原文件。不同用途目录不能互相重叠；拒绝网络共享、宿主/插件私有数据、上级根及已改指的目录。旧 GitHub 设置中安全的同名字段继续按原用途读取，不再视为通用上传授权。旧的已关联资料仍使用其独立的操作人授权。

## 升级 / 回退与数据迁移

1. 完成现有生成；记录工作室会话键，停止 MCP/Sidecar，退出宿主。备份旧包和**两个不同数据根**，不要发给第三方。GitHub 仓库的数据根以旧 `%USERPROFILE%\.gemini\agy-comfyui\runtime-dir.json` 中的 dataDir 或显式 `AGY_COMFYUI_DATA_DIR`/宿主 PLUGIN_DATA 为准；无指针时默认 `%USERPROFILE%\.gemini\agy-comfyui\data`。此前旧数据若保存在 `AGY_COMFY_HOME` 或 `%LOCALAPPDATA%\agy-comfyui`，不要手工拼接目录或覆盖文件。新 Studio 不会扫描旧会话键，也不自动公开旧图库；已知原会话键的本人可在唯一 Studio 中显式关联数据。手工更换安装/工作区时应继续使用原数据根。
2. 在旧插件仍在时，先用新解压包 `.\Install.ps1 -ValidateBundle`（有后台需求时也可加 `-WithSidecar`），不影响旧插件，然后 `.\Install.ps1 -InspectInstalled`。识别受管的 v1/v2/v3 收据并逐文件验证。缺少收据验证失败是保护措施，不是让你删除目录。
3. **已有受管旧版本**：在其原始、匹配版本的解压包运行 `.\Uninstall.ps1 -CheckOnly`，再运行 `.\Uninstall.ps1`。新版不会替旧版本执行卸载，也不会删除额外文件。如果旧安装目录有自定义文件或符号链接，先单独备份和核对，不要强制删除。保留用户数据与副本；宿主可能单独管理 PLUGIN_DATA，操作后确认备份仍存在。
4. **GitHub 上游或手工复制的无收据安装**：记录 `agy plugin list --json` 的准确目录（旧版可自定义），在新位置完整备份该目录和数据，确认其他插件不在里面。使用原来管理该插件的宿主界面/CLI 卸载**该插件**；对不在宿主登记的手工目录，在宿主退出后手工**移到新的备份位置**而不是删除。不要运行上游旧的可递归删除自选目录的 `-TargetDir` / `-PurgeData` 脚本。新版不删除不明安装或代你编辑配置。
5. 在新的解压目录执行 `.\Install.ps1 -CheckOnly`、`.\Install.ps1`，再重载宿主。先从同一个 Studio 确认原有工作流；如需关联历史独立数据，在同一个「设置」页用已知原会话键显式关联。之后旧工作流、任务和结果可在对应的原有列表查看，不必再打开另一个面板。关联仅限当前连接和会话；重启后若需要旧数据，请再次明确关联。若原数据未出现，停止，核对数据根和旧副本，不要重复提交生成。需要后台时明确使用 `-WithSidecar` 和相应宿主开关。
6. **回退**：停止所有进程，用 `0.0.1` 解压目录匹配的 `.\Uninstall.ps1 -CheckOnly` 再 `.\Uninstall.ps1`，再用原包/原途径重装。新版本可能产生旧版不认识的数据；需要严格回退时用自己升级前的私有备份，另存新数据，勿覆盖。没有自动回滚。旧版与新版的不同 coordinator 不能同时监听同一隔离数据根。

## Windows / 本机真实环境验收

启动已安装的 ComfyUI Desktop；先只读运行：

```powershell
node scripts/windows/smoke.mjs --url http://127.0.0.1:8188
# 仅在同意创建一张小图后执行。不下载模型，输出保留在 ComfyUI 目录：
node scripts/windows/smoke.mjs --url http://127.0.0.1:8188 --generate
```

脚本只接受本机回环，端口以 Desktop 实际地址为准。使用发行包的统一 stdio 和一次性测试数据目录，验证最小色卡图，不等于验证真实 GPU 扩散/模型。在宿主内另行验证唯一 Studio 与内联任务卡、预览、视频/音频、启用的 Agent 通知和宿主 UI 续接。如被企业执行策略阻止，使用企业允许的签名或受信流程；也可在已审核的完整包直接调用 `node scripts/windows/manage.mjs validate|install|inspect|uninstall`（只选其中一个命令）。不应全局绕开脚本策略。并发管理安全锁残留时先确认进程全部关闭，核对报错中的临时锁目录后再手工移走**该空目录**，不要删除插件或用户数据。

**如何核对真实 AGY 会话，而不只是 stdio 冒烟。** 在已登录 Antigravity 且已安装插件的同一台机器上，从本次安装包运行：
```powershell
node scripts/windows/host-proof.mjs prepare http://127.0.0.1:8188
```
这一步只打印一次性测试请求。愿意生成一张小色卡时，把请求贴到真实 AGY 对话，保留该轮连接、校验、运行、等待及取回媒体的插件工具记录。不要用终端代为发送生成。拿原对话返回的 JOB_ID、PROMPT_ID 代入输出末尾的 `check` 命令。它只读这一个任务，核对标记、图、PNG 像素和散列。**同一宿主回合和设备两边证据都对上**才算通过；安装成功、stdio 单独出图或脚本校验成功本身都不等于已通过。无需分享账号、令牌或其他任务历史。

官方依据：[插件构建](https://antigravity.google/docs/build-plugins/) · [Hook 协议](https://antigravity.google/docs/hooks/) · [Sidecar 启用与项目](https://antigravity.google/docs/sidecars/)。
