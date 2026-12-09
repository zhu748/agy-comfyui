# 工作流库维护说明

此模块只处理本地 JSON、当前工作区私有数据和调用者传入的 ComfyUI 节点声明；本身不发网络请求、不执行工作流、不修改 ComfyUI。文件包括：

- `graph.ts`：导出格式识别、API prompt 解析、根据图中的 conditioning 连线区分正/负提示词、参数覆盖、节点及连线校验。
- `index.ts`：工作流库目录、不可变导入、按 ID 读取、按需的独立 Skill 和参考文档。一条记录一个随机目录，最后写入 `metadata.json` 作为完整标记；不完整包只报告并跳过。

## 调用约束

导入时可离线，不会把“能存入库”当作“可以执行”。提交前，对实际使用的每一种 `class_type` 取得当前 ComfyUI 的 `/object_info/{class_type}`。传给 `applyOverrides(graph, overrides, objectInfo, policy)` 后再调用 `validateWorkflow(result, objectInfo, policy)`，只提交 `valid && liveValidated`。或者直接用 `WorkflowLibrary.prepare(...)` 完成这两步。

`policy` 由工作室运行时提供，而不是 MCP 客户端提交的任意 JSON。`trustedClasses` 只来自本机操作人授权；API 节点即使在该清单中也不能过关。`uploadedMedia` 是当前工作室、当前连接端点的成功上传回执，不能跨项目或端点重用。内置 LoadImage/LoadAudio/LoadVideo 的下拉列表在部分版本只枚举 `input/` 的直接子项；对工作室私有子目录，仅凭匹配类型、规范相对名字和已确认回执放行。

纯 UI/画布 JSON 需要由 ComfyUI 自己导出 API 格式。含有完整 API 图的 `{ output, workflow }` 等组合导出直接使用 API 图，不从画布猜测。这里不会按控件位置猜测自定义节点参数，不展开未支持的结构化 widget，不把二进制模型当作可验证的安全代码。`/object_info` 只能检查常见类型、连线、范围、选项和输出，不能代替上游运行时的自定义 `VALIDATE_INPUTS`、显存或模型架构兼容校验。

## 扩展受支持节点

1. 先读上游节点的实现，确认数据来源、读写位置、是否属于联网计费 API 节点，以及需要的模型/用户输入。不要因为节点出现在市场或本机列表中就自动准入。
2. 仅给受审的离线节点增加 `LOCAL_NODE_CLASSES`；需要模型/文件的固定输入同时加入 `pathClasses`，补充参数分类和必要的保守输入边界。路径输入只接收静态的已授权相对名称，不接受动态连线。
3. 若是 V3 动态控件，根据实际 API 导出与上游 `comfy_api/latest/_io.py` 实现处理：当前支持 `COMFY_DYNAMICCOMBO_V3` 的选定分支与其扁平点号键，如 `format.codec`。未选分支、错类型、任意嵌套对象和伪造字段应拒绝，不能把未知控件改为“全部允许”。
4. 用实际 schema 形状补充 `tests/scoped/library/workflows.test.ts`；从仓库根目录运行 `node --import tsx --test tests/scoped/library/workflows.test.ts`，并运行项目的类型检查。用无模型色卡与用户已有本地模型在目标 Desktop 另做端到端验收。

本次校对的上游：[ComfyUI 内置节点](https://github.com/Comfy-Org/ComfyUI/blob/40a0d32dbfa7ff33b681854dd58e11591a93f401/nodes.py)、[SaveVideo](https://github.com/Comfy-Org/ComfyUI/blob/40a0d32dbfa7ff33b681854dd58e11591a93f401/comfy_extras/nodes_video.py)、[V3 输入声明](https://github.com/Comfy-Org/ComfyUI/blob/40a0d32dbfa7ff33b681854dd58e11591a93f401/comfy_api/latest/_io.py)。


## Windows 与 V3 的执行预检

- 上游 `folder_paths.recursive_search` 使用宿主的 `os.path.relpath`。执行副本中的模型名只在当前 `/object_info` 存在原名，或仅目录分隔符不同且唯一时选用该条目。保留原模板和参数记录；不做 Unicode/大小写折叠、基名搜索或目录探测。若已知模型/媒体输入只声明自由字符串，不能据此验证文件存在；已确认且绑定同工作室的媒体回执是例外。
- 多项覆盖先统一应用，再看活跃的 V3 动态分支。明确切换父级选择器时只裁掉原分支曾被服务端声明、现已失效且调用方未指定的字段。主动覆盖失效字段会报错，从未声明过的参数不会被静默洗掉。需新增未在模板公开的必填字段时，应另导出符合目标版本的 API 工作流，不会编造值。
- 平常枚举选项不是任意数据的插槽。IMAGE 不能驱动普通 COMBO；联合插槽按声明的类型交集检查。检查：`node --import tsx --test tests/scoped/library/*.test.ts`。这些是跨平台协议回归，不是 Windows GPU 实机验收。

依据：[本地文件清单的上游实现](https://github.com/Comfy-Org/ComfyUI/blob/40a0d32dbfa7ff33b681854dd58e11591a93f401/folder_paths.py)、[ComfyUI 连线类型验证](https://github.com/Comfy-Org/ComfyUI/blob/40a0d32dbfa7ff33b681854dd58e11591a93f401/comfy_execution/validation.py)、[Microsoft：Windows 文件名与保留设备名](https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file)。
