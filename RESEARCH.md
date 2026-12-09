# Antigravity 与 ComfyUI：证据和边界

本次整合使用上游 GitHub 快照及两份实际交付源码。2026-12-09 复核了 [Google 插件结构](https://antigravity.google/docs/build-plugins/)、[MCP Apps](https://antigravity.google/docs/mcp-apps/) 和 [Sidecars](https://antigravity.google/docs/sidecars/)。[MCP 工具配置](https://antigravity.google/docs/mcp/)和[Hooks](https://antigravity.google/docs/hooks/)是下列宿主适配的依据。详细前期代码研究见[隔离实现研究记录](docs/upstream/SCOPED-RESEARCH.md)、[共享库调研记录](docs/upstream/SHARED-RESEARCH.md)；两文记录的是各自当时的实现，不替代本版说明。

| 能力 | 本次交付如何使用 | 验证边界 |
|---|---|---|
| Manifest、MCP stdio、资源与 Skills | 一个 MCP、原 Studio 与单任务卡两份 UI 资源；无 Apps 也可通过工具操作 | 官方 CLI 严格校验和 SDK/浏览器实测不代表在真实 Windows App 内渲染过 |
| 异步运行与后台等待 | WebSocket 管理进度；一次 background wait 返回结果，无需 Agent 轮询；宿主可将长等待纳入自己的后台机制 | 同步或后台工具返回与“主动插入消息”不是同一机制 |
| Apps 全局/侧栏/内嵌 | 使用 Google 的 entrypoints 和标准 MCP Apps resourceUri；暗/亮主题、本地资源 | 浏览器用宿主协议夹具，实际 App 是否启用、布局和版本以本机为准 |
| Sidecar 与原会话 | 明确授权后用宿主可信 Hook 绑定，Sidecar 可调用官方 agentapi send-message；失败有状态 | 测试替身记录实参；未让真实 Agent 接受消息/消耗额度，不能据此宣称真实原会话已续接 |
| 启动新会话 | 仅用户选择且对应 Sidecar 的 projectId 配置匹配时尝试 | 与恢复原对话不同；默认关闭 |
| Windows Desktop 动态端口 | 回环端口候选与 PID 有效性检查，原生与旧记录兼容路径共用 Desktop 端口锁读取；再验证 Comfy 系统信息与 WS | 回环 mock 和模拟目录通过；用户的真实 Desktop 安装未在开发机访问 |

开源参考：[dsh-comfyui](https://github.com/fandc520/dsh-comfyui) 用作 Harness 调度、工作流转换/参数、二进制预览与资源归档对照；原共享实现的许可在 [NOTICE](NOTICE)。[comfy-mcp](https://github.com/Comfy-Org/comfy-mcp) 是独立服务，不能无缝替代这里的本地用户授权、任务恢复和宿主面板；未捆绑。端点/事件以 [ComfyUI](https://github.com/Comfy-Org/ComfyUI) 的公开实现为依据。没有私有数据库、宿主进程注入或云出图通路。

**0.2.1 进度复核**：[MCP 官方 TypeScript SDK 的进度语义](https://ts.sdk.modelcontextprotocol.io/v2/servers/logging-progress-cancellation)要求同一 token 的进度递增；未知总量不填 total。本插件仍用锁定的 SDK 版本，未升级宿主协议：两个采样节点可分别从 1 开始，真实步数在 message/Studio 呈现，协议序号按请求计数。
