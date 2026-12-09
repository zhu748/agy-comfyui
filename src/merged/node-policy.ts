// Use the same audited local graph rules in the normal native generation path as
// in the older Studio. An installed node, an MCP argument, or an import is NOT an operator grant.
import { promises as fs } from "node:fs";
import path from "node:path";
import locks from "proper-lockfile";
import { atomic, dataHome } from "../scoped/service/common.js";
import {
  LOCAL_NODE_CLASSES,
  record,
  validateWorkflow,
  type ValidationResult,
} from "../scoped/library/graph.js";
import { assertAllowedComfyUrl, isLoopbackUrl } from "../comfyui/discovery.js";
const policyFile = () =>
  path.join(dataHome(), "operator", "native-local-nodes-v1.json");
const validName = (v: unknown): v is string =>
  typeof v === "string" &&
  v.trim() === v &&
  /^[\p{L}\p{N}_][\p{L}\p{N}_ .:()/-]{0,159}$/u.test(v) &&
  !["__proto__", "constructor", "prototype"].includes(v);
type Grants = { version: 1; endpoints: Record<string, string[]> };
async function readGrants(): Promise<Grants> {
  const f = policyFile();
  try {
    const st = await fs.lstat(f);
    if (
      !st.isFile() ||
      st.size > 256 * 1024 ||
      path.relative(path.resolve(f), await fs.realpath(f)) !== ""
    )
      throw Error("本机节点授权文件不可读取。");
    const p = JSON.parse(await fs.readFile(f, "utf8"));
    if (
      p?.version !== 1 ||
      !record(p.endpoints) ||
      Object.entries(p.endpoints).some(
        ([e, n]) =>
          !isLoopbackUrl(e) ||
          !Array.isArray(n) ||
          n.length > 1024 ||
          n.some((x) => !validName(x)),
      )
    )
      throw Error("节点授权文件格式无效，请在本机修复。");
    return p;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      return { version: 1, endpoints: {} };
    throw e;
  }
}
export interface UntrustedNodeDetail {
  classType: string;
  pythonModule?: string;
  nodeIds: string[];
}

export type NativeNodePolicyResult = ValidationResult & {
  untrustedNodes?: UntrustedNodeDetail[];
};

export async function listNativeNodeGrants(endpoint = "http://127.0.0.1:8188") {
  const base = assertAllowedComfyUrl(endpoint, false);
  const p = await readGrants();
  return { endpoint: base, trustedNodes: p.endpoints[base] ?? [] };
}

/** Accessible only via a local operator/CLI, NOT through any MCP tool. */
export async function setNativeNodeTrust(
  className: string,
  trusted: boolean,
  endpoint = "http://127.0.0.1:8188",
) {
  const res = await setNativeNodeTrusts([className], trusted, endpoint);
  return { endpoint: res.endpoint, className, trusted };
}

export async function setNativeNodeTrusts(
  classNames: string[],
  trusted: boolean,
  endpoint = "http://127.0.0.1:8188",
) {
  if (!classNames.length) throw Error("请提供至少一个精确的节点类名。");
  for (const className of classNames) {
    if (!validName(className))
      throw Error("需要精确、有效的节点类名，不能使用通配符。");
  }
  const base = assertAllowedComfyUrl(endpoint, false),
    f = policyFile(),
    dir = path.dirname(f);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (path.relative(path.resolve(dir), await fs.realpath(dir)) !== "")
    throw Error("节点授权目录已改指。");
  const unlock = await locks.lock(dir, {
    lockfilePath: path.join(dir, "native-local-nodes.lock"),
    retries: { retries: 8, minTimeout: 20, maxTimeout: 80 },
    stale: 5000,
  });
  try {
    const p = await readGrants(),
      list = new Set(p.endpoints[base] ?? []);
    for (const className of classNames) {
      if (trusted) list.add(className);
      else list.delete(className);
    }
    if (list.size > 1024) throw Error("设备节点授权数量超限。");
    if (list.size) p.endpoints[base] = [...list].sort();
    else delete p.endpoints[base];
    await atomic(f, p);
    return { endpoint: base, classNames: [...new Set(classNames)], trusted };
  } finally {
    await unlock();
  }
}

export async function checkNativeNodePolicy(
  graph: unknown,
  objectInfo: unknown,
  endpoint: string,
  options: {
    mediaInputs?: ReadonlyArray<{ relativePath: string; mime: string }>;
  } = {},
): Promise<NativeNodePolicyResult> {
  const bad = (errors: string[]): NativeNodePolicyResult => ({
    valid: false,
    liveValidated: false,
    errors,
    warnings: [],
  });
  if (!record(objectInfo) || !Object.keys(objectInfo).length)
    return bad([
      "不能从原 ComfyUI 设备获取 /object_info；离线静态检查不能授权执行。",
    ]);
  let grants: string[] = [];
  try {
    if (isLoopbackUrl(endpoint))
      grants =
        (await readGrants()).endpoints[
          assertAllowedComfyUrl(endpoint, false)
        ] ?? [];
  } catch {
    return bad(["本机节点授权策略无法读取；未提交工作流。"]);
  }
  const result = validateWorkflow(graph, objectInfo, {
    trustedClasses: grants,
    deviceInputMedia: options.mediaInputs,
  });
  if (!record(graph)) return result;
  const enabled = (v: unknown) =>
    v === true ||
    v === 1 ||
    (typeof v === "string" && v.toLowerCase() === "true");
  const untrustedMap = new Map<string, UntrustedNodeDetail>();
  for (const [nodeId, n] of Object.entries(graph)) {
    if (!record(n) || typeof n.class_type !== "string") continue;
    const cls = n.class_type,
      def = Object.hasOwn(objectInfo, cls) ? objectInfo[cls] : undefined;
    if (!record(def)) continue;
    const rawModule = typeof def.python_module === "string" ? def.python_module : undefined;
    const module = String(rawModule ?? "")
      .toLowerCase()
      .replaceAll("\\", "/")
      .replaceAll("/", ".");
    if (
      enabled(def.api_node) ||
      enabled(def.is_api_node) ||
      /(?:^|\.)comfy_api_nodes(?:\.|$)/.test(module)
    ) {
      result.errors.unshift(
        "当前设备将 " +
          cls.slice(0, 160) +
          " 声明为云端/API 节点，任何本地授权均不能放行。",
      );
      break;
    }
    if (
      (!LOCAL_NODE_CLASSES.has(cls) ||
        /(?:^|\.)custom_nodes(?:\.|$)/.test(module)) &&
      !grants.includes(cls)
    ) {
      const existing = untrustedMap.get(cls);
      if (existing) {
        if (!existing.nodeIds.includes(nodeId)) existing.nodeIds.push(nodeId);
      } else {
        untrustedMap.set(cls, {
          classType: cls,
          ...(rawModule ? { pythonModule: rawModule } : {}),
          nodeIds: [nodeId],
        });
      }
    }
  }
  const untrustedNodes = [...untrustedMap.values()];
  if (untrustedNodes.length)
    result.errors.unshift(
      "自定义节点未在此设备获得本机操作人授权：" +
        untrustedNodes.map((u) => u.classType).slice(0, 6).join(", ") +
        "。审核其 Python 实现后，在本机运行 configure.mjs --trust-device-node <精确类名> --device-url <当前地址>；不能通过 MCP 授权。",
    );
  result.errors = result.errors.slice(0, 40);
  result.valid = result.liveValidated && result.errors.length === 0;
  return {
    ...result,
    ...(untrustedNodes.length ? { untrustedNodes } : {}),
  };
}
export async function assertNativeNodePolicy(
  graph: unknown,
  objectInfo: unknown,
  endpoint: string,
  options: {
    mediaInputs?: ReadonlyArray<{ relativePath: string; mime: string }>;
  } = {},
): Promise<void> {
  const r = await checkNativeNodePolicy(graph, objectInfo, endpoint, options);
  if (!r.valid)
    throw Error(
      "工作流未通过本机执行策略，未提交：" + r.errors.slice(0, 8).join("；"),
    );
}
