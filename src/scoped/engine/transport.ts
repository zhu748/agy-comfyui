import { isCompleteQueueReply, isLegacyQueueAck } from '../../comfyui/queue-evidence.js';
import { createHash } from 'node:crypto';
import type { OutputRef, BytesMedia, MediaKind } from './types.js';

export function loopbackBase(input: string): string {
  if (
    typeof input !== 'string' ||
    input.length > 250 ||
    !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?\/?$/i.test(input)
  )
    throw Error('Use an HTTP loopback URL (127.0.0.1, localhost or [::1]) with an optional port.');
  const u = new URL(input);
  if ((!u.port && /:0(?:\/|$)/.test(input)) || u.port === '0') throw Error('Bad port.');
  // Pin localhost rather than relying on a name lookup.
  if (u.hostname === 'localhost') u.hostname = '127.0.0.1';
  return u.origin;
}
export const isObj = (x: unknown): x is Record<string, any> =>
  !!x && typeof x === 'object' && !Array.isArray(x);
export function safePart(s: unknown): s is string {
  return (
    typeof s === 'string' &&
    s.length > 0 &&
    s.length <= 240 &&
    !/[<>:"/\\|?*\x00-\x1f\x7f]/.test(s) &&
    !/[. ]$/.test(s) &&
    s !== '.' &&
    s !== '..' &&
    !/^\s/.test(s) &&
    !/^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(s)
  );
}
export function safeSub(s: unknown): s is string {
  return (
    typeof s === 'string' &&
    (s === '' || (s.length < 1100 && s.split('/').length <= 16 && s.split('/').every(safePart)))
  );
}
const mimes: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  m4v: 'video/mp4',
  wav: 'audio/wav',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
};
export const mediaMime = (n: string): string => {
  const extension = n.toLowerCase().split('.').pop() ?? '';
  return Object.hasOwn(mimes, extension) ? mimes[extension] : 'application/octet-stream';
};
function normalizedOutputFolder(v: unknown) {
  // Windows Desktop may serialize os.path.dirname() with backslashes.
  return typeof v === 'string' ? v.replaceAll('\\', '/') : (v ?? '');
}
/** A malformed known media field cannot prove that terminal history is complete.
 * Other keys may be third-party UI/text data; do not invent a media schema for them. */
export const STANDARD_MEDIA_COLLECTIONS = ['images', 'gifs', 'videos', 'audio', 'audios'];

export function coherentMediaFields(ui: Record<string, unknown>,
  { allowImplicitOutputType = false, maxItems = 256 } = {}): boolean {
  return STANDARD_MEDIA_COLLECTIONS.every(key => {
    if (!Object.hasOwn(ui, key)) return true;
    const descriptors = ui[key];
    return Array.isArray(descriptors) && descriptors.length <= maxItems && descriptors.every((v: unknown) =>
      isObj(v) && safePart(v.filename) && safeSub(normalizedOutputFolder(v.subfolder)) &&
      (['output', 'temp', 'input'].includes(v.type) || allowImplicitOutputType && v.type == null));
  });
}
export function outputs(nodeId: string, data: unknown): OutputRef[] {
  if (!isObj(data)) return [];
  const out: OutputRef[] = [];
  for (const vals of Object.values(data)) {
    if (!Array.isArray(vals)) continue;
    for (const v of vals.slice(0, 256)) {
      if (!isObj(v) || !safePart(v.filename) || (v.type !== 'output' && v.type !== 'temp')) continue;
      // Windows Desktop may serialize os.path.dirname() with backslashes. Canonicalize first,
      // then check every component; UNC, drive names and either form of traversal stay invalid.
      const subfolder = normalizedOutputFolder(v.subfolder);
      if (!safeSub(subfolder)) continue;
      const mime = mediaMime(v.filename);
      if (mime === 'application/octet-stream') continue;
      const kind = mime.split('/')[0] as MediaKind;
      const id = createHash('sha256')
        .update(JSON.stringify([nodeId, v.filename, subfolder, v.type]))
        .digest('hex')
        .slice(0, 24);
      if (!out.some((x) => x.id === id))
        out.push({ id, filename: v.filename, subfolder, type: v.type, nodeId, kind, mime });
      if (out.length >= 256) return out;
    }
  }
  return out;
}
export class HttpError extends Error {
  constructor(
    public httpStatus: number,
    public path: string,
    detail = '',
  ) {
    super('ComfyUI HTTP ' + httpStatus + ' ' + path + (detail ? ': ' + detail : ''));
  }
}
export function safeError(value: unknown): string {
  return (typeof value === 'string' || typeof value === 'number' ? String(value) : '')
    .replace(/[A-Za-z]:[\\/][^\s]+/g, '[path]')
    .replace(/(?:bearer\s+|(?:api[_-]?key|token|secret|password)\s*[:=]\s*)[^\s,;}]+/gi, '[redacted]')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .slice(0, 400);
}
const errorIdentifier = (x: unknown): x is string =>
  typeof x === 'string' && /^[a-z0-9_.:-]{1,64}$/i.test(x);
function promptErrorSummary(v: unknown): string {
  if (!isObj(v)) return 'Invalid workflow';
  const issues: string[] = [];
  if (isObj(v.node_errors)) {
    for (const [id, item] of Object.entries(v.node_errors).slice(0, 12)) {
      if (!errorIdentifier(id)) continue;
      let nodeIssue = false;
      for (const e of Array.isArray(item?.errors) ? item.errors.slice(0, 3) : []) {
        if (!isObj(e) || !errorIdentifier(e.type)) continue;
        const input = e.extra_info?.input_name;
        issues.push(id + (errorIdentifier(input) ? '.' + input : '') + ': ' + e.type);
        nodeIssue = true;
      }
      if (!nodeIssue) issues.push(id);
      if (issues.length >= 4) break;
    }
  }
  // Use only diagnostic identifiers; details and the rest of extra_info can
  // contain input values, prompt text, model locations, or a traceback.
  const summary = safeError(v.error?.message || v.error?.type || 'Invalid workflow');
  return issues.length ? summary.slice(0, 130) + ' (nodes: ' + issues.slice(0, 4).join('; ') + ')' : summary;
}
export async function fetchBytes(
  base: string,
  path: string,
  init: RequestInit,
  cap: number,
  timeoutMs: number,
  expectFullMedia = false,
  checkResponse?: (res: Response) => boolean,
): Promise<{ buffer: Buffer; type: string }> {
  // path is internal; every public method builds it from fixed routes and encoded, validated scalars.
  if (!path.startsWith('/') || path.startsWith('//')) throw Error('Invalid Comfy route.');
  const u = new URL(path, base);
  if (u.origin !== base) throw Error('Nonlocal route.');
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const res = await fetch(u, { ...init, redirect: 'error', credentials: 'omit', signal });
  if (!res.ok) {
    let msg = '';
    // Never echo a full workflow, media data, trace or HTML error to the agent.
    if (res.status === 400 && path === '/prompt') {
      try {
        const b = await capped(res, 64 * 1024);
        msg = promptErrorSummary(JSON.parse(b.toString('utf8')));
      } catch {}
    } else {
      await res.body?.cancel().catch(() => {});
    }
    throw new HttpError(res.status, path.split('?')[0], msg);
  }
  if (checkResponse && !checkResponse(res)) {
    await res.body?.cancel().catch(() => {});
    throw Error('ComfyUI did not return a complete response: ' + path.split('?')[0]);
  }
  if (expectFullMedia) {
    await rejectNonMediaResponse(res);
    if (res.status !== 200 || res.headers.has('content-range')) {
      await res.body?.cancel().catch(() => {});
      throw Error('ComfyUI did not return a complete media response.');
    }
  }
  const buffer = await capped(res, cap);
  if (expectFullMedia && !buffer.length) throw Error('ComfyUI returned an empty media response.');
  return {
    buffer,
    type: (res.headers.get('content-type') ?? '').split(';')[0],
  };
}
/** Reject proxy/login and JSON error documents without relying on filename or
 * guessing at raw bytes. Older devices may omit the type or return octet-stream. */
export async function rejectNonMediaResponse(res: Response): Promise<void> {
  const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (type === 'text/html' || type === 'application/xhtml+xml' ||
      type === 'application/json' || type.endsWith('+json')) {
    await res.body?.cancel().catch(() => {});
    throw Error('ComfyUI returned a document instead of media.');
  }
}
async function capped(res: Response, cap: number): Promise<Buffer> {
  if (Number(res.headers.get('content-length')) > cap) {
    await res.body?.cancel().catch(() => {});
    throw Error('Comfy response exceeds size limit.');
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader(),
    chunks: Buffer[] = [];
  let n = 0;
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      n += r.value.length;
      if (n > cap) {
        await reader.cancel();
        throw Error('Comfy response exceeds size limit.');
      }
      chunks.push(Buffer.from(r.value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, n);
}
export async function json(
  base: string,
  path: string,
  init: RequestInit = {},
  timeoutMs = 10000,
  cap = 16 * 1024 * 1024,
  checkResponse?: (res: Response) => boolean,
): Promise<any> {
  const { buffer } = await fetchBytes(base, path, init, cap, timeoutMs, false, checkResponse);
  if (!buffer.length) return null;
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    throw Error('ComfyUI returned an invalid JSON response: ' + path.split('?')[0]);
  }
}
export const postJson = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
export const queueJson = (base: string, path: string, init: RequestInit, timeoutMs: number, cap: number) =>
  json(base, path, init, timeoutMs, cap, isCompleteQueueReply);

export async function deletePending(base: string, pid: string, timeoutMs: number) {
  const { buffer } = await fetchBytes(base, '/queue', postJson({ delete: [pid] }), 4096, timeoutMs, false,
    response => isCompleteQueueReply(response, true));
  if (!isLegacyQueueAck(buffer)) throw Error('Unexpected acknowledgment for the ComfyUI queue operation.');
}

export function imageMime(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (
    bytes
      .subarray(0, 6)
      .toString('ascii')
      .match(/^GIF8[79]a$/)
  )
    return 'image/gif';
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP')
    return 'image/webp';
  return undefined;
}
/** Container signature sanity check, not a decoder or malware scanner. No helpers are executed. */
export function plausibleMedia(b: Buffer, mime: string): boolean {
  const tag = (a: number, z: number) => b.subarray(a, z).toString('ascii');
  if (['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mime)) return imageMime(b) === mime;
  if (mime === 'image/bmp') return b.length >= 14 && tag(0, 2) === 'BM';
  if (mime === 'image/avif') {
    if (b.length < 16 || tag(4, 8) !== 'ftyp') return false;
    for (let i = 8; i + 4 <= Math.min(64, b.length); i += 4)
      if (['avif', 'avis'].includes(tag(i, i + 4))) return true;
    return false;
  }
  if (['video/mp4', 'audio/mp4', 'video/quicktime'].includes(mime))
    return b.length >= 12 && tag(4, 8) === 'ftyp';
  if (['video/webm', 'video/x-matroska'].includes(mime))
    return b.length >= 5 && b.readUInt32BE(0) === 0x1a45dfa3;
  if (mime === 'video/x-msvideo')
    return b.length >= 12 && tag(0, 4) === 'RIFF' && ['AVI ', 'AVIX'].includes(tag(8, 12));
  if (mime === 'audio/wav')
    return b.length >= 12 && ['RIFF', 'RF64', 'BW64'].includes(tag(0, 4)) && tag(8, 12) === 'WAVE';
  if (mime === 'audio/flac') return b.length >= 8 && tag(0, 4) === 'fLaC';
  if (mime === 'audio/ogg') return b.length >= 6 && tag(0, 4) === 'OggS';
  if (mime === 'audio/mpeg')
    return (
      b.length >= 4 && (tag(0, 3) === 'ID3' || (b[0] === 255 && (b[1] & 0xe0) === 0xe0 && (b[1] & 6) !== 0))
    );
  if (mime === 'audio/aac')
    return b.length >= 4 && (tag(0, 4) === 'ADIF' || (b[0] === 255 && (b[1] & 0xf6) === 0xf0));
  return false;
}
export function parsePreview(b: Buffer, max: number): { promptId?: string; media: BytesMedia } | undefined {
  if (b.length < 9 || b.length > max + 65544) return;
  const event = b.readUInt32BE(0),
    header = b.readUInt32BE(4);
  let offset = 8,
    requested: string | undefined,
    promptId: string | undefined;
  if (event === 1) requested = header === 1 ? 'image/jpeg' : header === 2 ? 'image/png' : undefined;
  else if (event === 4 && header > 0 && header <= 65536 && 8 + header < b.length) {
    try {
      const meta = JSON.parse(b.subarray(8, 8 + header).toString('utf8'));
      if (!isObj(meta) || typeof meta.prompt_id !== 'string') return;
      promptId = meta.prompt_id;
      requested = meta.image_type;
      offset += header;
    } catch {
      return;
    }
  } else return;
  const bytes = b.subarray(offset);
  if (
    bytes.length > max ||
    !requested ||
    imageMime(bytes) !== requested ||
    !['image/jpeg', 'image/png'].includes(requested)
  )
    return;
  return {
    promptId,
    media: {
      bytes: Buffer.from(bytes),
      mime: requested,
      filename: requested === 'image/png' ? 'preview.png' : 'preview.jpg',
    },
  };
}
