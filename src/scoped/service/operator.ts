import { promises as fs } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import path from 'node:path';
import locks from 'proper-lockfile';
import { atomic, dataHome, keyOf, json, type Policy } from './common.js';
export type Operator = Policy & {
  ticketHash?: string;
  ticketExpiry?: number;
  projectId?: string;
  workspaceDigest?: string;
  bindingId?: string;
};
export const digest = (v: string) => createHash('sha256').update(v).digest('hex');
export const newTicket = () => randomBytes(24).toString('hex');
export const validHostId = (s: unknown): s is string =>
  typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$/.test(s);
export const validOperatorNodeClass = (v: unknown): v is string =>
  typeof v === "string" &&
  v.trim() === v &&
  /^[\p{L}\p{N}_][\p{L}\p{N}_ .:()/-]{0,159}$/u.test(v) &&
  !["__proto__", "constructor", "prototype"].includes(v);
export async function readOperator(dir: string): Promise<Operator> {
  const file = path.join(dir, 'operator.json');
  const st = await fs.lstat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return undefined;
    throw e;
  });
  if (st && (!st.isFile() || st.size > 256 * 1024)) throw Error('本机授权记录不可读取。');
  const record = await json<unknown>(file, {});
  if (!record || typeof record !== 'object' || Array.isArray(record))
    throw Error('本机授权记录格式无效。');
  const p = record as Operator;
  const keys = [
    'conversation', 'outputDirectory', 'modelsDirectory', 'workflowsDirectory',
    'ticketHash', 'projectId', 'workspaceDigest', 'bindingId',
  ] as const;
  if (keys.some(k => p[k] !== undefined && typeof p[k] !== 'string') ||
    (p.binding !== undefined && p.binding !== 'new-session' && p.binding !== 'existing-session') ||
    (p.ticketExpiry !== undefined && !Number.isFinite(p.ticketExpiry)) ||
    (p.trustedClasses !== undefined && (!Array.isArray(p.trustedClasses) ||
      p.trustedClasses.some(v => typeof v !== 'string'))))
    throw Error('本机授权记录格式无效。');
  return p;
}
async function withOperatorLock<T>(dir: string, action: () => Promise<T>): Promise<T> {
  const release = await locks.lock(dir, {
    lockfilePath: path.join(dir, 'operator.lock'),
    retries: { retries: 4, minTimeout: 20, maxTimeout: 80 },
    stale: 5000,
  });
  try {
    return await action();
  } finally {
    await release();
  }
}

export async function withOperator<T>(k: string, action: (o: Operator) => T | Promise<T>): Promise<T> {
  const dir = path.join(dataHome(), 'studios', keyOf(k));
  if (!(await fs.stat(path.join(dir, 'state.json'))).isFile()) throw Error('工作室不存在');
  return withOperatorLock(dir, async () => {
    const o = await readOperator(dir);
    const result = await action(o);
    await atomic(path.join(dir, 'operator.json'), o);
    return result;
  });
}

export async function dispatchWithOperatorTrust(dir: string, classes: readonly string[], dispatch: () => void) {
  await withOperatorLock(dir, async () => {
    const allowed = new Set((await readOperator(dir)).trustedClasses);
    if (!classes.every(cls => allowed.has(cls))) throw Error('Custom node grant is no longer present.');
    dispatch();
  });
}
