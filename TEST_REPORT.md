# TEST_REPORT.md — agy-comfyui 自动化测试与验证报告

## 一、测试环境说明

- **执行环境**：Linux x86_64 开发容器（Node.js `v22.23.5`、npm `12.2.2`、TypeScript `5.8.2`、`esbuild 0.25.12`）。
- **Mock 与真实边界**：当前容器未安装 **Google Antigravity 桌面端 / `agy` CLI** 及 **Windows ComfyUI Desktop 本机 GPU 实例**。因此协议、WebSocket、二进制预览解码、MCP Stdio 握手、`notifications/progress`、Hooks 与 Sidecar 分发由自研 RFC 6455 HTTP+WebSocket Mock Server（`tests/mock-comfyui.mjs`）及真实独立子进程执行端到端测试；Windows 实机端口锁、真实 GPU 采样以及 Antigravity UI 视觉交互标注为待用户本机实测验收项。

---

## 二、测试结果汇总（`npm run typecheck && npm run build && node --test --test-reporter=spec tests/*.test.mjs && npm run package`）

- **类型检查（`tsc --noEmit`）**：通过（0 错误）。
- **构建产物体积**：
  - `dist/mcp-server.mjs`：`1509.7 KB`（单文件自包含 ESM）
  - `dist/sidecar.mjs`：`67.0 KB`
  - `dist/hook.mjs`：`4.5 KB`
  - `dist/ui/studio.html`：`601.1 KB`（严格低于 10 MiB 上限，零外链与 `localStorage`）
  - `dist/ui/inline-card.html`：`582.4 KB`
- **自动化测试结果**：**3 个测试套件、14 项测试全部通过（14 pass / 0 fail / 0 cancelled）**，耗时 `3.26s`。

### 测试用例明细与实测表现

| 序号 | 测试项（对应验收要求） | 测试方式 | 实测耗时 | 结果 |
| --- | --- | --- | --- | --- |
| 1 | 默认强制回环地址（禁止连接非 `127.0.0.1/localhost`） | `node:test` 单元测试 | 2.7 ms | PASS |
| 2 | 通过 Windows Comfy Desktop `port-locks/port-*.json` 自动发现端口并过滤僵死 PID | 临时 `port-locks` + Mock HTTP `/system_stats` | 46.3 ms | PASS |
| 3 | WebSocket 实时采样进度、诚实非采样节点不确定态、二进制预览图（Frame Type 1 & 4）及完成即返回 | Mock HTTP+WS 真实流转（非 90s 轮询） | 141.2 ms | PASS |
| 4 | 多会话并行提交与排队互不串台（`conv-A` vs `conv-B`） | 双并发任务与独立 `prompt_id` | 234.9 ms | PASS |
| 5 | WebSocket 运行中断线后指数退避重连，并自动调用 `/queue` + `/history` 恢复已完成输出 | 强杀所有 Mock WS 连接后恢复 | 601.8 ms | PASS |
| 6 | 运行失败（Simulated CUDA OOM）、精准取消排队任务而不误杀正在执行任务、靶向中断、以及 `retryJob` 重试 | Mock `/queue` delete vs `/interrupt` | 235.8 ms | PASS |
| 7 | 插件 Manifest 严格校验（`plugin.schema.json`、`mcp_config.json`、`hooks.json`、`sidecars/`、`skills/`、`rules/`、HTML CSP） | `scripts/validate-plugin.mjs` | 7.7 ms | PASS |
| 8 | 打包后 `dist/mcp-server.mjs` 通过真实 Stdio MCP 握手，暴露 17 个模型工具 + App 专属工具与 `ui://` 资源，执行异步提交并由 `comfyui_wait_job` 实时触发 `notifications/progress` 与内联 `ImageContent` 返回 | 官方 `@modelcontextprotocol/sdk` `Client` + `StdioClientTransport` | 505.5 ms | PASS |
| 9 | Sidecar 后台通知策略：默认 `notifyMode="none"` 绝不启动 `agentapi`；用户开启后单次去重触发 `agentapi send-message` | `ComfySidecarDaemon` + Mock 可执行脚本 | 68.3 ms | PASS |
| 10 | `dist/hook.mjs` 输出规范 camelCase protojson（拦截终端轮询 `curl`、注入待唤醒任务、畸形输入 fail-open 返回 `{}`） | 子进程 `stdin`/`stdout` | 230.9 ms | PASS |
| 11 | ComfyUI UI 图转 API（穿透 `Set/Get`、`Reroute`、`PrimitiveNode`、跳过 `control_after_generate`、V3 `DynamicCombo` 展平） | 复杂多分支 UI JSON | 3.2 ms | PASS |
| 12 | 正/反向提示词识别、Load Area (`image_1`) 分配、`INT` 取整、`seed: -1` 安全随机化、原工作流不篡改 | `extractWorkflowParams` + `applyWorkflowParams` | 3.0 ms | PASS |
| 13 | 工作流缺失节点与缺失模型校验、Broken Link 检测、连通子图拆分 | 模拟缺失自定义节点及模型清单 | 1.5 ms | PASS |
| 14 | 非静默覆盖导入、`.zip` 预设导入导出、ZipSlip 拦截、`SkillPack` 路径穿越拦截、`deleteAsset` 二次确认保护 | 安全越界断言 | 40.8 ms | PASS |
| 15 | 独立无 `node_modules` 隔离环境冒烟测试（将 `release/agy-comfyui` 拷贝至临时目录执行 `initialize` 与 Hook） | 临时隔离沙箱 | <2 s | PASS |

---

## 三、待在 Windows 真实宿主机验收的清单

以下项目受限当前无 Windows GPU / Desktop 环境，请在安装完成后核验：

1. 运行 `powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1`，确认 `agy plugin validate --strict` 与安装成功（如已装 `agy` CLI）。
2. 启动本地 Windows ComfyUI Desktop，调用 `comfyui_connect` 确认自动识别 `%APPDATA%\Comfy Desktop\port-locks\port-*.json` 并建立持久 WebSocket 连接。
3. 在 Antigravity 对话中使用内置模型运行真实文生图与视频工作流，核验 MCP App `ComfyUI Studio` 侧边栏与行内卡片进度条、实时采样预览、浅/深色主题渲染以及输出图片/视频播放。
4. 如需 Sidecar 完成唤醒功能，运行 `-EnableSidecar` 并在设置中选择通知策略后验收真实 `agentapi` 唤醒，最后通过 `scripts\uninstall.ps1` 测试无损卸载。
