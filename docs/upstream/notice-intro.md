# 第三方组件与参考项目 / Third-party notices

agy-comfyui 是独立开发的非官方插件。它不打包 ComfyUI、Google Antigravity、comfy-cli、上游 comfy-mcp 或 DeepSeek Harness。项目自己的许可证见 [LICENSE](LICENSE)；下列组件仍受各自许可证约束。品牌、模型和用户已有资源不因安装本插件而重新授权。

## 研究参考与来源归属

- 仓库原有共享工作流图处理模块的改编与 MIT 授权见根目录 [NOTICE](NOTICE)；隔离工作室实现参考运行机制，不分发原 Harness。
- [fandc520/dsh-comfyui，固定快照](https://github.com/fandc520/dsh-comfyui/tree/1e10d0e2596956e9dffd85ff7f344151e57c34e0)：参考工具、队列、媒体和每工作流 Skill 的思路。[MIT](https://github.com/fandc520/dsh-comfyui/blob/1e10d0e2596956e9dffd85ff7f344151e57c34e0/LICENSE)，Copyright (c) 2026 dsh-comfyui contributors。不分发其 DSH 插件、图标或前端。
- [Comfy-Org/comfy-mcp，固定快照](https://github.com/Comfy-Org/comfy-mcp/tree/42cf0d1ccec128c9c4c2056b8efa0317d30dc73e)：仅作功能与部署方案对照。Copyright (c) Comfy Org，[AGPL-3.0-or-later OR LicenseRef-Comfy-Commercial](https://github.com/Comfy-Org/comfy-mcp/blob/42cf0d1ccec128c9c4c2056b8efa0317d30dc73e/LICENSE)，另见 [NOTICE](https://github.com/Comfy-Org/comfy-mcp/blob/42cf0d1ccec128c9c4c2056b8efa0317d30dc73e/NOTICE)。本包不包含其代码，不需要安装它。
- [Comfy-Org/ComfyUI，固定快照](https://github.com/Comfy-Org/ComfyUI/tree/40a0d32dbfa7ff33b681854dd58e11591a93f401)：依据公开 HTTP/WS 协议实现独立客户端；服务端另由用户安装，受其 [GNU GPL v3](https://github.com/Comfy-Org/ComfyUI/blob/40a0d32dbfa7ff33b681854dd58e11591a93f401/LICENSE) 约束；另核读了 [Desktop 的回环端口配置](https://github.com/Comfy-Org/desktop/blob/e2d964b7456cea8423c7b9d3371c612313c06baa/src/constants.ts#L159)。
- [Google Antigravity 插件规范](https://antigravity.google/docs/build-plugins/) 与 [MCP 规范](https://modelcontextprotocol.io/specification/versioning) 为接口依据，不随本包分发这些网站的文档、SDK 可执行程序或商标资产。实际打入 JS 的 MCP TypeScript SDK 和 MCP Apps SDK 分别保留以下 npm 包的许可证。

## 发布依赖权利声明

下面的完整声明来自构建时已安装、且版本与 package-lock.json 对应的包；保守覆盖所有生产依赖（即使 tree shaking 未将其全部打入产物），以及生成少量打包辅助代码的 esbuild。多个包若包含完全相同的文件，以同一份原文列出，但保留每个包名、版本和原文件名。未随插件分发的 Node、Windows、浏览器及 Comfy 模型不在此表。更新锁文件后在源码根目录运行：
