// Optional, independent Linux sampling probe; 5 s with an open WS and zero jobs.
// Do not use RSS/CPU here as a Windows performance prediction.
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock, snooze } from '../engine/mock.mjs';
if (process.platform !== 'linux') throw Error('This optional probe reads Linux /proc only');
const server = path.join(
  process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../../../', import.meta.url)),
  'dist',
  'mcp-server.mjs',
);
const tmp = await mkdtemp(path.join(os.tmpdir(), 'agy-idle-')),
  m = await mock(),
  c = new Client({ name: 'idle-readonly', version: '1' });
const tr = new StdioClientTransport({
  command: process.execPath,
  args: [server],
  env: { ...process.env, HOME:tmp, USERPROFILE:tmp, AGY_COMFY_HOME:path.join(tmp,'private'), AGY_COMFYUI_PLUGIN_DATA:path.join(tmp,'shared'), AGY_COMFYUI_PREFLIGHT:'1' },
});
try {
  await c.connect(tr);
  const r = await c.callTool({ name: 'comfyui_open_session', arguments: {} });
  const key = r.structuredContent.sessionKey;
  await c.callTool({ name: 'comfyui_connect', arguments: { sessionKey: key, url: m.base } });
  await snooze(250);
  const hz = +execFileSync('getconf', ['CLK_TCK']).toString().trim();
  async function sample() {
    const stat = (await readFile('/proc/' + tr.pid + '/stat', 'utf8')).split(') ')[1].split(' '),
      st = await readFile('/proc/' + tr.pid + '/status', 'utf8');
    return { cpu: (+stat[11] + +stat[12]) / hz, rssMiB: +st.match(/^VmRSS:\s+(\d+)/m)[1] / 1024 };
  }
  const a = await sample(),
    q = m.requests.length,
    t = performance.now();
  await snooze(5000);
  const b = await sample();
  console.log(
    JSON.stringify({
      seconds: (performance.now() - t) / 1000,
      cpuSeconds: b.cpu - a.cpu,
      rssMiB: b.rssMiB,
      comfyHTTPRequestsDuringIdle: m.requests.length - q,
      clockTicksPerSecond: hz,
    }),
  );
} finally {
  await c.close().catch(() => {});
  await m.stop();
  await rm(tmp, { recursive: true, force: true });
}
