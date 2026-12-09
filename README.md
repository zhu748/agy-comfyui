# agy-comfyui — Google Antigravity 专用 ComfyUI Studio 插件

专为 **Google Antigravity** 与 **Windows ComfyUI Desktop** 打造的实时 WebSocket 驱动插件，彻底告别“每隔 90 秒轮询一次任务状态”的延迟体验。

核心技术栈：**MCP（工具调用）+ MCP Apps（原生交互面板）+ WebSocket（实时进度与预览图）+ 后台任务/Sidecar（完成后即时响应）**。

---

## 核心特性

- **实时 WebSocket 进度（非 90 秒轮询）**
  - 提交前预生成 UUID `prompt_id` 并持久化监听 `/ws?clientId=...`。
  - 精确呈现当前运行节点、采样步数百分比（如 `KSampler · 18/28 Steps (64%)`）及二进制实时预览图；非采样阶段如实显示当前节点，不伪造进度条。
  - 断线指数退避自动重连，重连即刻通过 `/queue` + `/history` 对账恢复未完成任务。
- **同步与异步双模式执行**
  - `mode: "sync"`：快速生图，实时推送 MCP `notifications/progress`，完成后立刻返回图片与路径。
  - `mode: "async"` + `comfyui_wait_job`：配置 Antigravity `background: "always"` 托管等待，适合 Wan 视频/Hunyuan/大图批量生成，期间不耗 Agent Token，完成后立即返回结果并唤醒原会话。
- **Windows ComfyUI Desktop 端口自动发现**
  - 自动读取 `%APPDATA%\Comfy Desktop\port-locks\port-*.json` 并校对活跃进程，默认回环地址保护，零配置即插即用。
- **ComfyUI Studio 原生面板（浅色/深色主题 · 简体中文/英文）**
  - **任务队列**：实时进度条、当前节点、实时采样预览、取消队列/中断运行、一键重跑、发送结果到对话。
  - **工作流管理**：一键导入 ComfyUI UI 或 API 格式 JSON（自动转换、穿透 `Set/Get` 与 `Reroute`、展平 V3 `DynamicCombo`）、参数自动提取、Load Area 媒体槽位管理、工作流校验、`fflate` `.zip` 预设包导入导出（绝不静默覆盖既有文件）、每工作流专属 `SKILL.md`。
  - **生成资产**：图片/视频/音频网格预览与详情播放、模型/工作流/参数记录、打开本地输出目录、复制路径、二次确认安全删除。
  - **设置与诊断**：端口探测、WebSocket 实时状态面板、完成通知开关（默认 `none` 保护隐私与配置）、环状诊断日志。

---

## 目录结构

```text
agy-comfyui/
├── plugin.json                        # Antigravity 官方插件清单
├── mcp_config.json                    # MCP Server 与后台等待工具配置
├── hooks.json                         # 生命周期钩子 (禁用终端轮询提示/状态同步)
├── sidecars/comfyui-watcher/          # 可选常驻 Sidecar 守护进程定义
├── rules/AGENTS.md                    # Agent 精简操作约束
├── skills/comfyui-studio/             # ComfyUI 指导技能包与按需参考手册
├── src/                               # TypeScript 源码 (核心引擎 + Preact UI)
├── dist/                              # 构建产物 (纯独立 ESM + 单文件 HTML)
├── scripts/                           # build / validate / package / Windows 安装卸载脚本
├── tests/                             # Mock ComfyUI HTTP+WS 与 MCP 端到端测试
└── release/                           # 可直接安装的打包目录及 .zip 发行包
```

---

## 快速安装（Windows 11 / 10）

### 前置条件

1. 已安装并启动 **Windows ComfyUI Desktop**（默认监听本机 `8188` 或动态端口）。
2. 已安装 **Node.js 20 或 22 LTS**（用于运行插件自带的独立脚本）。

### 方式一：使用发布包中的 Windows 安装脚本

解压发行包 `agy-comfyui-v0.1.0.zip` 后，右键运行或在 PowerShell 中执行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

或直接双击 `scripts\install.cmd`。

- 若宿主机装有官方 `agy` CLI，脚本会自动执行 `agy plugin validate --strict` 与 `agy plugin install`。
- 否则会复制独立插件bundle至 `%USERPROFILE%\.antigravity\plugins\agy-comfyui`（完整保留其他已安装插件）。
- 若需启用可选后台 **Sidecar 完成自动唤醒**（会在取得您明确确认后更新 `~/.gemini/config/config.json` 并自动备份原配置），可追加参数：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -EnableSidecar
```

### 方式二：从源码构建与验证

```bash
npm install
npm run typecheck
npm test
npm run package
```

打包产物输出在：
- 目录：`release/agy-comfyui/`
- 压缩包：`release/agy-comfyui-v0.1.0.zip`

---

## 卸载指南

在 Windows PowerShell 中运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1
```

卸载脚本会：
1. 移除插件目录或调用 `agy plugin remove agy-comfyui`。
2. 仅从 `~/.gemini/config/config.json` 移除 `agy-comfyui/comfyui-watcher` 条目（保留其他配置与备份）。
3. **默认保留**您保存的工作流与已归档生成资产；如需彻底清理所有缓存文件，请追加 `-PurgeData`。

---

## 安全与稳定性原则

- **绝不修改**现有 ComfyUI 安装目录、PyTorch、CUDA 或 Python 依赖，绝不擅自下载大模型。
- **默认仅连本机回环**（`127.0.0.1` / `localhost`），禁止对外网暴露本地接口，不上传任何图片、提示词或工作流。
- 导入与保存工作流/文件不静默覆盖既有内容；删除生成资产必须用户明确二次确认。

---

## 许可证与开源声明

本项目基于 [MIT License](LICENSE) 开源。工作流图解析、参数提取、`DynamicCombo` 展平、Load Area 槽位及每工作流 Skill 包机制参考了 MIT 开源项目 [dsh-comfyui](https://github.com/fandc520/dsh-comfyui)（完整归属说明见 [NOTICE](NOTICE)）。未复制任何 AGPL 许可代码。
