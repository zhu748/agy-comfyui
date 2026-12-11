import fs from "node:fs";
import path from "node:path";
import type { ComfyClient } from "../comfyui/client.js";
import { guessMimeType } from "../config/paths.js";
import { nativeUploadPath, nativeUploadStamp, readNativeUpload } from "../merged/directory-policy.js";
import { safeComfyName } from "../scoped/library/graph.js";
import type { WorkflowParamSpec } from "../shared/types.js";
import type { PluginStore } from "../store/store.js";

export const MAX_LOCAL_LOAD_BYTES = 128 * 1024 * 1024;
export type LocalMedia = { relativePath: string; mime: string };
type LocalFile = { path: string; stamp: string; media: LocalMedia };
type LoadPlan = { key: string; value: string; file?: LocalFile };

export class LoadAreaReferenceConflict extends Error {
  constructor() {
    super("设备给不同的媒体来源返回了相同的输入引用。未提交工作流，请为来源使用不同的文件名。");
  }
}

export function planLoadArea(
  store: PluginStore, base: Record<string, any>, specs: readonly WorkflowParamSpec[],
  requested?: Record<string, string>, retained?: Record<string, unknown>,
) {
  const files = new Map<string, LocalFile>();
  const slots = new Set<string>();
  const pendingImageNodes = new Set<string>();
  const items: LoadPlan[] = [];
  for (const [key, value] of Object.entries(requested ?? {})) {
    const exact = specs.find(spec => spec.key === key);
    const candidates = exact ? [exact] : specs.filter(spec => spec.loadAreaSlot === key ||
      spec.inputName === key || `${spec.nodeId}.${spec.inputName}` === key);
    const spec = candidates[0];
    if (candidates.length !== 1 || !spec.loadAreaSlot || !["image", "audio", "video"].includes(spec.kind))
      throw Error("请为 Load Area 指定唯一的媒体槽位 ID；其他参数使用 params。");
    const node = Object.hasOwn(base, spec.nodeId) ? base[spec.nodeId] : undefined;
    if (node?.class_type !== spec.nodeType || !node.inputs ||
        Object.hasOwn(node.inputs, spec.inputName) && typeof node.inputs[spec.inputName] !== "string")
      throw Error(`媒体槽位 ${spec.loadAreaSlot} 已变化或已连线，请重新核对工作流。`);
    if (retained && !Object.hasOwn(retained, spec.nodeId))
      throw Error(`媒体槽位 ${spec.loadAreaSlot} 不在所选输出分支内。请更正媒体槽位或输出节点。`);
    if (slots.has(spec.loadAreaSlot)) throw Error(`同一媒体槽位 ${spec.loadAreaSlot} 只能指定一次。`);
    slots.add(spec.loadAreaSlot);
    if (!value) continue; // An empty slot preserves its saved value.

    const absolute = path.isAbsolute(value);
    const relativeCandidate = !absolute && (value.includes("/") || value.includes("\\")) && fs.existsSync(value);
    if (!absolute && !relativeCandidate) {
      if (!safeComfyName(value)) throw Error(`媒体槽位 ${spec.loadAreaSlot} 需要有效的 ComfyUI 相对文件名或已授权本机文件。`);
      items.push({ key: spec.key, value });
      continue;
    }

    const file = nativeUploadPath(store, value);
    let entry = files.get(file);
    if (!entry) {
      const stat = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.size < 1n || stat.size > BigInt(MAX_LOCAL_LOAD_BYTES))
        throw Error("仅可选择 1 字节至 128 MiB 的本机普通媒体文件。");
      const relativePath = path.basename(file);
      entry = { path: file, stamp: nativeUploadStamp(stat), media: { relativePath, mime: guessMimeType(relativePath) } };
      files.set(file, entry);
    }
    if (!entry.media.mime.startsWith(spec.kind + "/") && !(spec.kind === "audio" && entry.media.mime.startsWith("video/")))
      throw Error(`文件类型与媒体槽位 ${spec.loadAreaSlot} 不匹配。`);
    if (spec.kind === "image" && spec.inputName === "image") pendingImageNodes.add(spec.nodeId);
    items.push({ key: spec.key, value: entry.media.relativePath, file: entry });
  }
  return {
    items,
    inputs: [...files.values()].map(file => file.media),
    pendingImageNodes,
    overrides: Object.fromEntries(items.map(item => [item.key, item.value])),
  };
}

export async function uploadLoadArea(
  store: PluginStore, client: ComfyClient, plan: ReturnType<typeof planLoadArea>, scope: string,
  check: () => void, beforeUpload: () => void, signal: AbortSignal,
) {
  const uploadedFiles = new Map<LocalFile, string>();
  // Windows can resolve case aliases and both path separators to the same
  // input. One receipt must never bind two different sources in this run.
  const inputIdentity = (name: string) => {
    const normalized = name.replaceAll("\\", "/");
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  };
  const references = new Set(plan.items.filter(item => !item.file).map(item => inputIdentity(item.value)));
  const mapped: Record<string, string> = Object.create(null);
  for (const { key, value, file } of plan.items) {
    if (!file) {
      mapped[key] = value;
      continue;
    }
    let reference = uploadedFiles.get(file);
    if (reference === undefined) {
      check();
      const { bytes } = await readNativeUpload(store, file.path, MAX_LOCAL_LOAD_BYTES, {expectedStamp:file.stamp,signal});
      check();
      const uploaded = await client.uploadMedia(bytes, file.media.relativePath, {
        type: "input", overwrite: false, studioScope: scope, signal, beforeDispatch: beforeUpload,
      });
      reference = uploaded.subfolder ? uploaded.subfolder + "/" + uploaded.name : uploaded.name;
      const identity = inputIdentity(reference);
      if (references.has(identity)) throw new LoadAreaReferenceConflict();
      references.add(identity);
      uploadedFiles.set(file, reference);
    }
    mapped[key] = reference;
  }
  return mapped;
}
