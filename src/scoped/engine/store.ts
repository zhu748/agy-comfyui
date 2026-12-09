import { mkdir, readFile, readdir, rename, open, unlink, lstat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import type { BytesMedia, StoredJob, Workflow } from './types.js';
import { validNotificationTag } from './types.js';
import { imageMime, loopbackBase, safePart, safeSub, isObj } from './transport.js';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
async function small(path: string, limit: number) {
  const s = await lstat(path);
  if (!s.isFile() || s.size > limit)
    throw Error('Unsafe or oversized engine state: ' + path.split(/[\\/]/).at(-1));
  return readFile(path);
}
export async function atom(path: string, b: Buffer | string): Promise<void> {
  const tmp = path + '.' + randomUUID() + '.new';
  const h = await open(tmp, 'wx', 0o600);
  try {
    await h.writeFile(b);
    await h.sync();
    await h.close();
    await rename(tmp, path);
  } catch (e) {
    await h.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw e;
  }
}
export class Store {
  private constructor(
    readonly dir: string,
    readonly clientId: string,
  ) {}
  static async open(root: string, projectId: string) {
    const dir = join(
      resolve(root),
      'engine-' + createHash('sha256').update(projectId).digest('hex').slice(0, 24),
    );
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await lstat(dir)).isDirectory()) throw Error('Invalid engine data directory.');
    let id: string;
    const idPath = join(dir, 'client-id.txt');
    try {
      id = (await small(idPath, 128)).toString().trim();
    } catch (e: any) {
      if (e.code !== 'ENOENT') throw e;
      const h = await open(idPath, 'wx', 0o600);
      try {
        id = randomUUID();
        await h.writeFile(id + '\n');
        await h.sync();
      } finally {
        await h.close();
      }
    }
    if (!uuid.test(id)) throw Error('Invalid saved client ID. Do not automatically overwrite engine data.');
    return new Store(dir, id);
  }
  async load(): Promise<StoredJob[]> {
    const names = (await readdir(this.dir)).filter(
      (x) => uuid.test(x.replace(/\.job\.json$/, '')) && x.endsWith('.job.json'),
    );
    if (names.length > 2000) throw Error('Job store limit exceeded.');
    const out: StoredJob[] = [];
    let total = 0;
    for (const file of names) {
      const id = file.slice(0, -9);
      const record = JSON.parse((await small(join(this.dir, file), 2 * 1024 * 1024)).toString());
      if (
        record.version !== 1 ||
        record.job?.id !== id ||
        typeof record.job?.scope !== 'string' ||
        !Array.isArray(record.job?.outputs) ||
        !['queued', 'running', 'submitting', 'unknown', 'failed', 'cancelled', 'succeeded'].includes(
          record.job?.status,
        )
      )
        throw Error('Invalid stored job; no source files have been deleted.');
      const graphBytes = await small(join(this.dir, id + '.input.json'), 4 * 1024 * 1024);
      total += graphBytes.length;
      if (total > 192 * 1024 * 1024) throw Error('Saved workflows exceed engine memory quota.');
      const graph = JSON.parse(graphBytes.toString());
      if (!isObj(graph) || !isObj(record.job)) throw Error('Invalid job shape.');
      loopbackBase(record.server);
      if (record.notificationTag !== undefined && !validNotificationTag(record.notificationTag))
        throw Error('Invalid stored notification grant; no notification has been sent.');
      if (
        record.job.outputs.some(
          (o: any) =>
            !isObj(o) ||
            !safePart(o.filename) ||
            !safeSub(o.subfolder) ||
            !['temp', 'output'].includes(o.type),
        )
      )
        throw Error('Invalid saved output reference.');
      out.push({ ...record, graph });
    }
    return out;
  }
  async initial(s: StoredJob) {
    const input = join(this.dir, s.job.id + '.input.json');
    await atom(input, JSON.stringify(s.graph));
    try {
      await this.save(s);
    } catch (e) {
      // A failed metadata write must not leave an uncounted multi-MiB input
      // per attempt. Never remove the graph if a job record could exist.
      await lstat(join(this.dir, s.job.id + '.job.json')).catch(async (cause) => {
        if (cause.code === 'ENOENT') await unlink(input).catch(() => {});
      });
      throw e;
    }
  }
  async save(s: StoredJob) {
    const { graph, ...metadata } = s;
    await atom(join(this.dir, s.job.id + '.job.json'), JSON.stringify({ ...metadata, version: 1 }));
  }
  async hasPreview(id: string, max: number): Promise<boolean> {
    if (!uuid.test(id)) return false;
    try {
      const s = await lstat(join(this.dir, id + '.preview'));
      return s.isFile() && s.size > 0 && s.size <= max;
    } catch {
      return false;
    }
  }
  async savePreview(id: string, b: Buffer) {
    if (!uuid.test(id)) throw Error('Invalid job ID');
    await atom(join(this.dir, id + '.preview'), b);
  }
  async preview(id: string, max: number): Promise<BytesMedia> {
    if (!uuid.test(id)) throw Error('Invalid job ID');
    const bytes = await small(join(this.dir, id + '.preview'), max);
    const mime = imageMime(bytes);
    if (!mime) throw Error('Invalid saved preview.');
    return { bytes, mime, filename: mime === 'image/png' ? 'preview.png' : 'preview.jpg' };
  }
}
