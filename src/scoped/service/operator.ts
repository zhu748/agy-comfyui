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
export async function withOperator<T>(k: string, action: (o: Operator) => T | Promise<T>): Promise<T> {
  const dir = path.join(dataHome(), 'studios', keyOf(k));
  if (!(await fs.stat(path.join(dir, 'state.json'))).isFile()) throw Error('工作室不存在');
  const release = await locks.lock(dir, {
    lockfilePath: path.join(dir, 'operator.lock'),
    retries: { retries: 4, minTimeout: 20, maxTimeout: 80 },
    stale: 5000,
  });
  try {
    const file = path.join(dir, 'operator.json'),
      o = await json<Operator>(file, {});
    const result = await action(o);
    await atomic(file, o);
    return result;
  } finally {
    await release();
  }
}
