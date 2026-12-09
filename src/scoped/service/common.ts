import { promises as fs } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';

export const VERSION = '0.2.3-beta.1';
export const KEY = /^[a-f0-9]{32}$/;
export type Obj = Record<string, any>;
export const fresh = () => randomBytes(16).toString('hex');
export function dataHome(): string {
  return path.resolve(
    process.env.AGY_COMFY_HOME ||
      path.join(
        process.platform === 'win32'
          ? process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local')
          : process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share'),
        'agy-comfyui',
      ),
  );
}
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export function fail(msg: string): never {
  throw new Error(msg);
}
export function keyOf(v: unknown): string {
  return typeof v === 'string' && KEY.test(v)
    ? v
    : fail('需要有效的 32 位工作室会话键；请打开或恢复自己的工作室。');
}
export async function atomic(file: string, v: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + fresh() + '.tmp';
  try {
    await fs.writeFile(tmp, JSON.stringify(v), { flag: 'wx', mode: 0o600 });
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}
export async function json<T>(file: string, fallback?: T): Promise<T> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' && fallback !== undefined) return fallback;
    throw e;
  }
}
export async function authorizedDir(root: string, target: string): Promise<string> {
  const [base, p] = await Promise.all([fs.realpath(root), fs.realpath(target)]);
  if (path.relative(path.resolve(root), base) !== '') fail('授权根目录已移动或改指，请从本机重新授权。');
  const rel = path.relative(base, p);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
    fail('路径不在本机操作人授权的目录内。');
  return p;
}
export function terminal(s: string) {
  return ['succeeded', 'failed', 'cancelled'].includes(s);
}
export const toolNames = [
  'read_completion',
  'create_receipt',
  'debug_log',
  'bind_chat',
  'open_session',
  'connect',
  'system_info',
  'list_models',
  'list_nodes',
  'list_workflows',
  'import_workflow',
  'get_workflow',
  'workflow_skill',
  'validate_workflow',
  'run_workflow',
  'get_job',
  'find_submission',
  'watch_job',
  'wait_job',
  'list_jobs',
  'cancel_job',
  'retry_job',
  'get_outputs',
  'get_preview',
  'get_media',
  'upload_media',
  'forget_asset',
  'output_path',
  'get_settings',
  'update_settings',
  'snapshot',
  'open_panel',
  'side_panel',
  'studio',
] as const;
export type ToolName = (typeof toolNames)[number];
export type Policy = {
  binding?: 'new-session' | 'existing-session';
  conversation?: string;
  outputDirectory?: string;
  modelsDirectory?: string;
  workflowsDirectory?: string;
  trustedClasses?: string[];
};
export function finalNotice(id: string, status: string, receipt: string) {
  return (
    'ComfyUI 本地任务 ' +
    id +
    ' 状态：' +
    status +
    '。按用户启用的完成通知，可用 comfyui_read_completion 读取这一个任务（只读回执：' +
    receipt +
    '）。不要重复生成或自动发送图片。'
  );
}
