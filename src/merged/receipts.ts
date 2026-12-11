import { deviceOutputFile } from "./directory-policy.js";
import { ComfyClient, ComfyResponseTooLargeError } from "../comfyui/client.js";
import { assertAllowedComfyUrl } from "../comfyui/discovery.js";
import { extractMediaRefsFromOutputMap } from "../jobs/job-manager.js";
// Project-owned MCP capabilities for an existing native job. Receipts contain no
// Studio session key, MCP credentials, file path, prompt, or mutation capability.
import { createHash, randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import type { PluginStore } from "../store/store.js";
import type { ComfyJob, JobOutputMedia } from "../shared/types.js";
import { assertPathAuthorized } from "../config/paths.js";
import { dataHome } from "../scoped/service/common.js";
import { safePart, mediaMime } from "../scoped/engine/transport.js";
import { validHostId } from "../scoped/service/operator.js";

export type NativeScope =
  | string
  | { contextId?: string; conversationId?: string };
type MediaReadOptions = { offset?: number; limit?: number; mediaRevision?: string; signal?: AbortSignal };
export class NativeMediaContinuationError extends Error {
  constructor(public readonly code: "MEDIA_REVISION_REQUIRED" | "MEDIA_CONTINUATION_UNVERIFIED", public readonly total?: number) {
    super(code === "MEDIA_REVISION_REQUIRED"
      ? "读取后续原生媒体片段须提供首块返回的 mediaRevision；请从首块重新读取。"
      : "当前设备不提供可核实的媒体版本；未返回不能安全续读的片段。请使用原任务的完整本机输出或归档。");
  }
}
const MAX_CHUNK = 384 * 1024,
  INLINE = 320 * 1024,
  LIFETIME = 48 * 3600 * 1000;
const hex = (v: string | Buffer) =>
  createHash("sha256").update(v).digest("hex");
const idOK = (id: unknown): id is string =>
  typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id);
const terminal = (j: ComfyJob) =>
  ["completed", "failed", "canceled"].includes(j.status);
const denied = (): never => {
  throw new Error("没有此工作室任务的读取权限，或该记录不存在。");
};
const noReceipt = (): never => {
  throw new Error("回执无效或已过期。");
};
function owner(j: ComfyJob) {
  return j.studioScope
    ? "studio:" + j.studioScope
    : validHostId(j.conversationId)
      ? "chat:" + j.conversationId
      : undefined;
}
function ownJob(store: PluginStore, id: string, scope: NativeScope) {
  if (!idOK(id)) return denied();
  store.syncIfModifiedExternally();
  const j = store.getJob(id);
  if (!j || j.id !== id) return denied();
  const c = typeof scope === "string" ? { contextId: scope } : scope;
  if (
    !c ||
    (j.studioScope
      ? c.contextId !== j.studioScope
      : !validHostId(j.conversationId) || j.conversationId !== c.conversationId)
  )
    return denied();
  return j;
}
function identity(j: ComfyJob) {
  return hex(JSON.stringify([j.id, j.promptId, j.createdAt, owner(j)]));
}
function location(store: PluginStore) {
  return path.join(
    dataHome(),
    "operator",
    "native-receipts-v1",
    hex(path.resolve(store.paths.dataDir)),
  );
}
function receiptSummary(j: ComfyJob, outputs: JobOutputMedia[]) {
  return {
    id: j.id,
    status:
      j.status === "completed"
        ? "succeeded"
        : j.status === "canceled"
          ? "cancelled"
          : j.status,
    nativeStatus: j.status,
    finishedAt: j.completedAt ? Date.parse(j.completedAt) : undefined,
    elapsedMs: j.durationMs,
    outputs: outputs.map((o) => ({
      kind: o.kind,
      mime: mediaMime(o.filename),
    })),
  };
}
function visible(store: PluginStore, j: ComfyJob) {
  return j.outputs.filter((o) => {
    const a = store.getAsset(o.id);
    return (
      a &&
      a.jobId === j.id &&
      a.promptId === j.promptId &&
      a.filename === o.filename &&
      safePart(o.filename) &&
      ["audio", "image", "video"].includes(o.kind ?? "") &&
      mediaMime(o.filename).split("/")[0] === o.kind
    );
  });
}
export function sameNativeJobForMedia(job: ComfyJob, current: ComfyJob) {
  return identity(current) === identity(job) && current.comfyUrl === job.comfyUrl &&
    current.comfyEndpointInferred === job.comfyEndpointInferred && current.origin === job.origin;
}
export function sameVisibleOutput(store:PluginStore,job:ComfyJob,output:JobOutputMedia,current:ComfyJob|undefined) {
  const asset=current && sameNativeJobForMedia(job,current)
    ? visible(store,current).find(o=>o.id===output.id) : undefined;
  const identityFields=(o:JobOutputMedia)=>JSON.stringify([o.filename,o.subfolder,o.type,o.kind,o.localPath,
    o.nodeId,o.nodeIds]);
  return !!asset && identityFields(asset)===identityFields(output);
}
function requireSameVisibleOutput(store:PluginStore,job:ComfyJob,output:JobOutputMedia) {
  store.syncIfModifiedExternally();
  if(!sameVisibleOutput(store,job,output,store.getJob(job.id)))
    throw Error("此媒体已移除或归属发生变化；未返回数据。");
}
function rawOutput(store: PluginStore, j: ComfyJob, id: string) {
  const o = visible(store, j).find((v) => v.id === id);
  const a = o ? store.getAsset(o.id) : undefined;
  if (!o || !a || !o.localPath || o.localPath !== a.localPath)
    throw Error("未找到此任务的本机归档媒体。");
  const jobDir = path.join(store.paths.outputsDir, j.id),
    candidate = path.resolve(o.localPath);
  // Old records supply metadata, never a grant to read arbitrary files. Check the
  // manager-owned job directory rather than merely allowing the entire archive.
  if (
    path.dirname(candidate) !== jobDir ||
    assertPathAuthorized(jobDir, [store.paths.outputsDir]) !== jobDir ||
    assertPathAuthorized(candidate, [jobDir]) !== candidate
  )
    throw Error("归档路径已移动或不属于此任务。");
  return { o, candidate };
}
function range(total: number, opts: { offset?: number; limit?: number }, maximum = MAX_CHUNK) {
  const offset = opts.offset ?? 0,
    limit = opts.limit ?? MAX_CHUNK;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= total ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > maximum
  )
    throw Error("无效媒体分片范围。");
  const end = Math.min(total, offset + limit);
  return { offset, end, nextOffset: end < total ? end : undefined };
}
function raster(b: Buffer, mime: string) {
  return (
    (mime === "image/png" &&
      b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) ||
    (mime === "image/jpeg" && b[0] === 255 && b[1] === 216 && b[2] === 255) ||
    (mime === "image/gif" &&
      /^GIF8[79]a$/.test(b.subarray(0, 6).toString("ascii"))) ||
    (mime === "image/webp" &&
      b.subarray(0, 4).toString() === "RIFF" &&
      b.subarray(8, 12).toString() === "WEBP")
  );
}
async function readArchive(
  store: PluginStore,
  j: ComfyJob,
  id: string,
  opts: MediaReadOptions & { requireWholeFile?: true; inlineLimit?: number },
) {
  opts.signal?.throwIfAborted();
  const { o, candidate } = rawOutput(store, j, id);
  requireSameVisibleOutput(store,j,o);
  const handle = await fs.open(
    candidate,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const [st, named] = await Promise.all([handle.stat({bigint:true}), fs.lstat(candidate,{bigint:true})]);
    if (
      !st.isFile() ||
      !named.isFile() ||
      st.nlink !== 1n ||
      named.ino !== st.ino ||
      named.dev !== st.dev ||
      assertPathAuthorized(candidate, [
        path.join(store.paths.outputsDir, j.id),
      ]) !== candidate
    )
      throw Error("归档文件发生变化。");
    const mediaRevision = hex(JSON.stringify(["archive", j.id, id, st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].map(String)));
    if (opts.mediaRevision !== undefined && opts.mediaRevision !== mediaRevision)
      throw Error("归档媒体版本已变化；请从首块重新读取。");
    const total = Number(st.size);
    if (!Number.isSafeInteger(total)) throw Error("无效归档媒体大小。");
    const { offset, end, nextOffset } = range(total, opts, opts.inlineLimit);
    if (opts.requireWholeFile && (offset!==0 || nextOffset!==undefined))
      throw new ComfyResponseTooLargeError(opts.limit??MAX_CHUNK,total);
    const b = Buffer.alloc(end - offset);
    for (let pos = 0; pos < b.length; ) {
      const r = await handle.read(b, pos, b.length - pos, offset + pos);
      if (!r.bytesRead) throw Error("媒体文件读取不完整，请从首块重试。");
      pos += r.bytesRead;
    }
    const [after, current] = await Promise.all([handle.stat({bigint:true}), fs.lstat(candidate,{bigint:true})]);
    opts.signal?.throwIfAborted();
    if (!current.isFile() || after.nlink !== 1n || current.ino !== st.ino || current.dev !== st.dev ||
        after.size !== st.size || after.mtimeNs !== st.mtimeNs || after.ctimeNs !== st.ctimeNs)
      throw Error("归档文件在读取期间发生变化；请从首块重试。");
    requireSameVisibleOutput(store,j,o);
    return {
      data: b.toString("base64"),
      mime: mediaMime(o.filename),
      filename: o.filename,
      total,
      offset,
      nextOffset,
      mediaRevision,
    };
  } finally {
    await handle.close();
  }
}
async function inline(store: PluginStore, j: ComfyJob, outs: JobOutputMedia[]) {
  let attempts=0;
  for (const o of outs) {
    if (o.kind !== "image") continue;
    if (++attempts>4) break;
    try {
      const b = await readArchive(store, j, o.id, { limit: INLINE,requireWholeFile:true });
      if (
        b.total <= INLINE &&
        b.data &&
        raster(Buffer.from(b.data, "base64"), b.mime)
      )
        return { output:o, image:{data:b.data,mimeType:b.mime} };
    } catch {
      /* missing/oversized/not archivable: do not disclose a path or fallback to a remote URL */
    }
  }
  return undefined;
}

/** Known catalog records may expose a small inline raster, never a remote fetch. */
export async function readNativeCatalogImage(
  store:PluginStore,
  job:ComfyJob,
  outputId:string,
  limit:number,
  signal?:AbortSignal,
) {
  if(!Number.isSafeInteger(limit)||limit<1||limit>INLINE)return;
  const image=await readArchive(store, job, outputId, {limit,signal,requireWholeFile:true});
  if(image.nextOffset===undefined&&raster(Buffer.from(image.data,"base64"),image.mime))return image;
}

export async function getNativeOutputs(
  store: PluginStore,
  jobId: string,
  scope: NativeScope,
  opts: { includeImage?: boolean } = {},
) {
  const j = ownJob(store, jobId, scope);
  const candidate=opts.includeImage ? await inline(store,j,visible(store,j)) : undefined;
  const current=ownJob(store,jobId,scope);
  if(identity(current)!==identity(j))return denied();
  const image=candidate && sameVisibleOutput(store,j,candidate.output,current) ? candidate.image:undefined;
  return {
    jobId,
    outputs: visible(store,current).map((o) => ({
      id: o.id,
      kind: o.kind,
      filename: o.filename,
      mime: mediaMime(o.filename),
      sizeBytes: o.sizeBytes,
    })),
    ...(opts.includeImage ? { _image:image } : {}),
  };
}
export async function getNativeMedia(
  store: PluginStore,
  jobId: string,
  scope: NativeScope,
  opts: MediaReadOptions & { outputId: string; device?: ComfyClient },
) {
  const j = ownJob(store, jobId, scope),
    o = visible(store, j).find((x) => x.id === opts.outputId);
  if (!o) throw Error("未找到此任务的媒体。");
  if ((opts.offset ?? 0) > 0 && opts.mediaRevision === undefined)
    throw new NativeMediaContinuationError("MEDIA_REVISION_REQUIRED");
  if (o.localPath) {
    try {
      return await readArchive(store, j, opts.outputId, opts);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  const part = await withVerifiedNativeDeviceOutput(store,j,o,opts,(client,signal)=>
    client.viewOutputRange(o,opts.offset,opts.limit,{mediaRevision:opts.mediaRevision,signal}));
  if (part.nextOffset !== undefined && part.mediaRevision === undefined)
    throw new NativeMediaContinuationError("MEDIA_CONTINUATION_UNVERIFIED", part.total);
  return part;
}

/** Studio's inline archive follows the same exact-record and inode rules as
 * canonical media readback. The larger app-only cap never expands chunk RPCs. */
export async function readNativeArchiveInlineMedia(
  store:PluginStore, job:ComfyJob, outputId:string, limit:number, signal?:AbortSignal,
) {
  if(!Number.isSafeInteger(limit)||limit<1||limit>700*1024)throw Error("无效的工作室内联媒体读取大小。");
  return readArchive(store,job,outputId,{limit,signal,inlineLimit:limit,requireWholeFile:true});
}

/** Studio's bounded full-file fallback carries the same history evidence as
 * the model-facing chunked reader. The caller already authorizes the job. */
export async function readNativeDeviceInlineMedia(
  store:PluginStore, job:ComfyJob, outputId:string, device:ComfyClient, maxBytes:number, signal?:AbortSignal,
) {
  const output=visible(store,job).find(o=>o.id===outputId);
  if(!output)throw Error("未找到属于此任务的本机设备输出。");
  return withVerifiedNativeDeviceOutput(store,job,output,{device,signal},
    (client,selected)=>client.viewMedia(output,maxBytes,selected));
}

export async function readNativeDeviceImage(
  store: PluginStore, job: ComfyJob, outputId: string, device: ComfyClient, limit: number, signal?: AbortSignal,
) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > INLINE) return;
  const { buffer, mimeType } = await readNativeDeviceInlineMedia(store, job, outputId, device, limit, signal);
  if (!raster(buffer, mimeType)) return;
  return { data: buffer.toString("base64"), mime: mimeType, total: buffer.length };
}

async function withVerifiedNativeDeviceOutput<T>(
  store:PluginStore, j:ComfyJob, o:JobOutputMedia,
  opts:{device?:ComfyClient;signal?:AbortSignal},
  read:(client:ComfyClient, signal:AbortSignal|undefined)=>Promise<T>,
):Promise<T> {
  // Only the original local device and a history-confirmed formal output;
  // input/temp files and a matching filename alone never authorize fallback.
  const currentUrl = () => {
    if (opts.device) return opts.device.getBaseUrl();
    store.syncIfModifiedExternally();
    return store.getSettings().comfyUrl;
  };
  const selected = currentUrl();
  if (
    !j.comfyUrl ||
    j.comfyEndpointInferred ||
    o.type !== "output" ||
    assertAllowedComfyUrl(j.comfyUrl, false) !==
      assertAllowedComfyUrl(selected, false)
  )
    throw Error("请先连接生成此媒体的原本机设备。");
  const signals = [opts.signal, opts.device?.getEndpointSignal()].filter((signal): signal is AbortSignal => !!signal);
  const signal = signals.length ? AbortSignal.any(signals) : undefined;
  const assertSelected = () => {
    signal?.throwIfAborted();
    if (currentUrl() !== selected)
      throw Error("读取媒体时已切换 ComfyUI 设备；请重新打开原设备的输出。");
  };
  assertSelected();
  requireSameVisibleOutput(store,j,o);
  const client = opts.device ?? new ComfyClient(j.comfyUrl),
    entry = (await client.getHistory(j.promptId,undefined,signal))?.[j.promptId];
  assertSelected();
  const tuple = entry?.prompt,
    metadata = Array.isArray(tuple) ? tuple[3] : undefined;
  const knownNodes = new Set(o.nodeIds ?? (o.nodeId === undefined ? [] : [o.nodeId]));
  if (
    (Array.isArray(tuple) && tuple[1] !== j.promptId) ||
    (j.origin !== "external" && metadata?.agy_job_id && metadata.agy_job_id !== j.id) ||
    (metadata?.client_id && metadata.client_id !== j.clientId) ||
    !extractMediaRefsFromOutputMap(entry?.outputs || {}).some(
      (r) =>
        r.type === o.type &&
        r.filename === o.filename &&
        r.subfolder === o.subfolder &&
        (!knownNodes.size || (r.nodeIds ?? [r.nodeId]).some(id => id !== undefined && knownNodes.has(id))),
    )
  )
    throw Error("原设备的历史未确认此任务输出。");
  requireSameVisibleOutput(store,j,o);
  const part = await read(client, signal);
  assertSelected();
  requireSameVisibleOutput(store,j,o);
  return part;
}
export async function nativeOutputPath(
  store: PluginStore,
  jobId: string,
  scope: NativeScope,
  opts: { outputId: string; device?: ComfyClient; signal?: AbortSignal },
) {
  const j = ownJob(store, jobId, scope), o=visible(store,j).find(x=>x.id===opts.outputId);
  if(!o) throw Error("未找到此任务的本机输出。");
  if(o.localPath){
    const {candidate}=rawOutput(store,j,opts.outputId);
    try{if(!(await fs.lstat(candidate)).isFile())throw Error("不是普通归档文件。");
      requireSameVisibleOutput(store,j,o);
      return {path:candidate};
    }catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e;}
  }
  // Directory grant is for locating an owned, known formal output only; no
  // arbitrary pathname argument, media read, temp/input, upload, or removal.
  return withVerifiedNativeDeviceOutput(store,j,o,opts,async()=>({path:deviceOutputFile(store,o)}));
}
export function forgetNativeAsset(
  store: PluginStore,
  jobId: string,
  scope: NativeScope,
  opts: { outputId: string; confirm: boolean },
) {
  if (opts.confirm !== true) throw Error("需要用户明确确认才能移除资产索引。");
  const j = ownJob(store, jobId, scope);
  if (!store.forgetJobAsset(j, opts.outputId))
    throw Error("没有可移除的本任务资产索引。");
  return { forgotten: true, deletedFile: false };
}

const frameCache = new Map<
  string,
  { bytes: Buffer; at: number; mime: string }
>();
export function getNativePreview(
  store: PluginStore,
  jobId: string,
  scope: NativeScope,
  opts: { frameId?: string; offset?: number; limit?: number } = {},
) {
  const j = ownJob(store, jobId, scope),
    key = hex(path.resolve(store.paths.dataDir) + ":" + identity(j)) + ":";
  if ((opts.offset ?? 0) > 0 && !opts.frameId)
    throw Error("预览分片必须提供首块返回的 frameId。");
  let bytes: Buffer, mime: string, frameId: string;
  if (opts.frameId) {
    const hit = /^[0-9a-f]{64}$/.test(opts.frameId)
      ? frameCache.get(key + opts.frameId)
      : undefined;
    if (!hit || hit.at < Date.now() - 30000)
      throw Error("预览帧已过期，请从首块重读。");
    ({ bytes, mime } = hit);
    frameId = opts.frameId;
  } else {
    const p = j.preview;
    if (
      !p ||
      p.promptId !== j.promptId ||
      !p.dataUrl ||
      p.dataUrl.length > 1_400_000
    )
      throw Error("本任务当前没有可用预览。");
    const match =
      /^data:(image\/(?:png|jpeg|gif|webp));base64,([a-zA-Z0-9+/]+=*)$/.exec(
        p.dataUrl,
      );
    if (!match || p.mimeType !== match[1]) throw Error("预览格式不支持。");
    bytes = Buffer.from(match[2], "base64");
    mime = match[1];
    frameId = hex(bytes);
    if (bytes.length > 1024 * 1024 || !raster(bytes, mime))
      throw Error("预览格式不支持。");
  }
  const { offset, end, nextOffset } = range(bytes.length, opts);
  if (nextOffset !== undefined && !opts.frameId) {
    frameCache.set(key + frameId, { bytes, mime, at: Date.now() });
    while (frameCache.size > 4)
      frameCache.delete(frameCache.keys().next().value!);
  }
  return {
    frameId,
    mime,
    filename: "preview",
    offset,
    total: bytes.length,
    nextOffset,
    data: bytes.subarray(offset, end).toString("base64"),
  };
}

type Receipt = { v: 1; id: string; fingerprint: string; expiresAt: number };
async function checkPrivateDir(dir: string) {
  if (path.resolve(await fs.realpath(dir)) !== path.resolve(dir))
    throw Error("本机回执目录已移位。");
}
const nextSweep = new Map<string, number>();
async function reap(dir: string, now: number) {
  if ((nextSweep.get(dir) ?? 0) > now) return;
  nextSweep.set(dir, now + 3600000);
  if (nextSweep.size > 32) nextSweep.delete(nextSweep.keys().next().value!);
  const handle = await fs.opendir(dir);
  let inspected = 0;
  for await (const ent of handle) {
    if (++inspected > 1000) break;
    if (!ent.isFile() || !/^r-[a-f0-9]{64}\.json$/.test(ent.name)) continue;
    const file = path.join(dir, ent.name),
      st = await fs.lstat(file);
    if (!st.isFile() || st.size > 1024 || st.mtimeMs > now - LIFETIME) continue;
    try {
      const r = JSON.parse(await fs.readFile(file, "utf8"));
      if (
        r.v === 1 &&
        idOK(r.id) &&
        /^[a-f0-9]{64}$/.test(r.fingerprint) &&
        Number.isSafeInteger(r.expiresAt) &&
        r.expiresAt <= now
      )
        await fs.unlink(file);
    } catch {
      /* not a managed expired grant */
    }
  }
}
export async function issueNativeReceipt(
  store: PluginStore,
  jobId: string,
  scope: NativeScope,
) {
  const j = ownJob(store, jobId, scope);
  if (!terminal(j)) throw Error("仅可为已确认终态的任务签发回执。");
  const now = Date.now(),
    expiresAt = now + LIFETIME,
    dir = location(store),
    receipt = randomBytes(24).toString("hex");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await checkPrivateDir(dir);
  const record: Receipt = {
    v: 1,
    id: j.id,
    fingerprint: identity(j),
    expiresAt,
  };
  if (!store.retainForReceipt(j, expiresAt)) return denied();
  await fs.writeFile(
    path.join(dir, "r-" + hex(receipt) + ".json"),
    JSON.stringify(record),
    { flag: "wx", mode: 0o600 },
  );
  await reap(dir, now).catch(() => {});
  return { receipt, expiresAt };
}
export async function readNativeCompletion(
  store: PluginStore,
  receipt: string,
  includeImage = false,
) {
  if (typeof receipt !== "string" || !/^[a-f0-9]{48}$/.test(receipt))
    return noReceipt();
  const dir = location(store);
  let r: Receipt;
  try {
    await checkPrivateDir(dir);
    const file = path.join(dir, "r-" + hex(receipt) + ".json"),
      st = await fs.lstat(file);
    if (!st.isFile() || st.size > 1024) return noReceipt();
    r = JSON.parse(await fs.readFile(file, "utf8")) as Receipt;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    return noReceipt();
  }
  if (
    r.v !== 1 ||
    !Number.isSafeInteger(r.expiresAt) ||
    r.expiresAt <= Date.now() ||
    !idOK(r.id)
  )
    return noReceipt();
  store.syncIfModifiedExternally();
  const j = store.getJob(r.id);
  if (!j || !owner(j) || !terminal(j) || identity(j) !== r.fingerprint)
    return noReceipt();
  const candidate=includeImage ? await inline(store,j,visible(store,j)) : undefined;
  store.syncIfModifiedExternally();
  const current=store.getJob(r.id);
  if(!current || !owner(current) || !terminal(current) || identity(current)!==r.fingerprint || r.expiresAt<=Date.now())
    return noReceipt();
  const image=candidate && sameVisibleOutput(store,j,candidate.output,current) ? candidate.image:undefined;
  return {
    expiresAt: r.expiresAt,
    job: receiptSummary(current, visible(store,current)),
    ...(includeImage ? { _image:image } : {}),
  };
}
