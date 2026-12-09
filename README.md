# agy-comfyui — Google Antigravity 专用 ComfyUI Studio 插件

专为 **Google Antigravity** 与 **Windows ComfyUI Desktop** 打造的实时 WebSocket 驱动插件，彻底告别“每隔 90 秒轮询一次任务状态”的延迟体验。

核心技术栈：**MCP（工具调用）+ MCP Apps（左侧栏全屏与对话侧边栏交互面板）+ WebSocket（实时进度、显存监控与二进制预览）+ 后台任务 / Sidecar（完成后即时响应）**。

---

## 一键安装（推荐直接让 Antigravity 自己安装）

本仓库已直接附带零依赖自包含构建产物（`dist/`），**无需手动安装依赖或本地编译**，Antigravity 会使用内置 Node.js 运行时直接拉起插件。

### 方式一：让 Antigravity 直接从 GitHub 安装（最简单）

在终端运行：

```bash
agy plugin install https://github.com/zhu748/agy-comfyui
```

或者直接在 Antigravity 对话中发送：

> 「帮我运行 `agy plugin install https://github.com/zhu748/agy-comfyui` 安装 ComfyUI Studio 插件，然后重启插件 MCP 服务。」

安装完成后，在 Antigravity App 中打开面板：
- **左侧导航栏入口**：展开左侧栏 **Plugins（插件）** 折叠区，直接点击 **ComfyUI Studio** 即可打开全屏工作台（由 `_meta["com.google.antigravity/ui"].entrypoints` 的 `global` 入口自动注册）。
- **对话右侧边栏入口**：在任意对话右上角 **Overview > Plugins**、侧边栏 **`+` 新标签页** 或直接让 Agent 调用 `comfyui_open_panel`，即可在对话旁并行操作 ComfyUI Studio（`aux_pane`）。
- **对话内嵌进度卡片**：当 Agent 调用生成与等待工具时，对话中自动内嵌实时进度与预览卡片。

### 方式二：使用 Windows PowerShell 安装脚本（支持可选启用 Sidecar）

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

如需同时授权在 `~/.gemini/config/config.json` 中启用后台常驻 **Sidecar（`agy-comfyui/comfyui-watcher`）**（脚本会先询问确认并自动备份原配置）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -EnableSidecar
```

### 方式三：手动复制安装（无 `agy` CLI 环境）

将本仓库目录直接复制到 Antigravity 官方全局插件目录并重启 Antigravity：
- Windows：`%USERPROFILE%\.gemini\config\plugins\agy-comfyui`
- macOS / Linux：`~/.gemini/config/plugins/agy-comfyui`

---

## 核心功能亮点

- **实时 WebSocket 进度与外部任务感知（非 90 秒轮询）**
  - 提交前预分配 UUID `prompt_id`，持久监听 `/ws?clientId=...` 与二进制预览帧（Type 1 / 4）。
  - 采样阶段精确显示 `KSampler · 18/28 Steps (64%)`，非采样节点如实显示当前运行节点，绝不伪造百分比；即使是在 ComfyUI Desktop 原生界面手动触发的任务也会在面板中实时显示并支持一键中断。
  - WebSocket 断线指数退避自动重连，重连即刻通过 `/queue` + `/history` 对账恢复。
- **全面掌控本地 ComfyUI**
  - **硬件与队列控制**：顶部实时 GPU 型号与 **VRAM 显存占用条**，支持模型工具 `comfyui_control` 与 UI 一键 **释放显存**、**卸载模型**、**中断当前任务**、**清空排队**、**重连 WS**。
  - **一键同步 ComfyUI 工作流**：通过 `comfyui_control({ action: "sync_userdata_workflows" })` 或面板「从 ComfyUI 同步」按钮，直接读取 ComfyUI Desktop 里已保存的 `.json` 工作流，自动转 API 格式、提取可调参数与 Load Area 槽位。
  - **多图连出与 Load Area 直接上传**：支持 `batchCount`（1~8 张自动随机种子连出），支持在工作流面板中直接选择本地图片/视频/音频上传至 ComfyUI `input/`。
- **同步 + 后台异步双模式**
  - `mode: "sync"`：快速出图，实时流式推送 `notifications/progress` 并在完成瞬间返回。
  - `mode: "async"` + `comfyui_wait_job`（已配置 `background: "always"`）：适合 Wan / Hunyuan 视频或大分辨率批量生成，Agent 释放且不消耗轮询 Token，完成后即时唤醒原对话返回图片与路径。
- **工作流 Skill 包与资产管理**
  - 导入工作流不覆盖既有文件；支持 `fflate` `.zip` 预设导入导出与每工作流独立 `SKILL.md`。
  - 生成资产支持图片/视频/音频预览、一键「复用参数」、在 Antigravity 侧栏直接打开输出文件、打开本地目录、二次确认安全删除。

---

## 卸载指南

```bash
agy plugin uninstall agy-comfyui
```

或在 Windows PowerShell 中运行（保留用户原有其他配置与工作流/资产缓存，彻底清理可追加 `-PurgeData`）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall.ps1
```

---

## 开发、测试与打包

```bash
npm install
npm run typecheck
npm test
npm run package
```

详细文档：
- 调研与 Antigravity 能力分级：[RESEARCH.md](RESEARCH.md)
- 系统架构与时序设计：[ARCHITECTURE.md](ARCHITECTURE.md)
- 自动化测试与验证报告：[TEST_REPORT.md](TEST_REPORT.md)

---

## 许可证与开源声明

本项目基于 [MIT License](LICENSE) 开源。工作流图解析、参数提取、`DynamicCombo` 展平、Load Area 槽位及每工作流 Skill 包机制参考了 MIT 开源项目 [dsh-comfyui](https://github.com/fandc520/dsh-comfyui)（完整归属说明见 [NOTICE](NOTICE)）。未复制任何 AGPL 许可代码。
