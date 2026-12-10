import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ComfyClient } from '../src/comfyui/client.ts';
import { JobManager } from '../src/jobs/job-manager.ts';
import { ComfySidecarDaemon } from '../src/sidecar/main.ts';
import { PluginStore } from '../src/store/store.ts';
import { mock, until } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';

for (const [label, status, body] of [
  ['JSON error', 200, '{"error":"the request never reached ComfyUI"}'],
  ['mislabeled HTML', 200, '<html>login</html>'],
  ['deferred operation', 202, ''],
]) {
  test('pending deletion cannot mark the task canceled on a proxy '+label, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-fresh24-native-action-'));
    const pid = 'test-prompt';
    const writes = [];
    const server = createServer(async (req, res) => {
      if (req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        writes.push([req.url, JSON.parse(Buffer.concat(chunks))]);
        // The apparent later absence is not proof the proxy accepted our
        // deletion: another worker can consume/remove the row independently.
        res.writeHead(status, {'Content-Type':'text/plain'});
        res.end(body);
      } else {
        res.setHeader('Content-Type','application/json');
        res.end(JSON.stringify(req.url === '/system_stats' ? {system:{}, devices:[]} :
          req.url === '/queue' ? {queue_running:[], queue_pending:writes.length ? [] : [[1,pid]]} : {}));
      }
    });
    const listening = once(server, 'listening');
    server.listen(0,'127.0.0.1');
    await listening;
    t.after(async () => {
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      await rm(dir, {recursive:true, force:true});
    });
    const endpoint = 'http://127.0.0.1:' + server.address().port;
    const store = new PluginStore(dir);
    store.reserveNewJob({
      id:'job-local', comfyUrl:endpoint, clientId:'client', promptId:pid, createdAt:new Date().toISOString(),
      status:'queued', mode:'async', workflowName:'queue regression', outputs:[],
      progress:{percent:null, isDeterminate:false, label:'queued'},
    });
    const manager = new JobManager(store, new ComfyClient(endpoint), new EventEmitter());
    const { receipt } = await manager.cancelJobWithReceipt('job-local');
    assert.equal(receipt.requestStatus, 'unconfirmed');
    assert.equal(receipt.verificationStatus, 'not_checked');
    assert.equal(receipt.diagnostic.httpStatus, status);
    assert.doesNotMatch(JSON.stringify(receipt), /never reached|<html>/);
    assert.equal(store.getJob('job-local').status, 'queued');
    assert.deepEqual(writes, [['/queue', {delete:[pid]}]]);
  });
}

test('sidecar reports the newer manual choice rather than saving stale auto-detection', { timeout: 6500 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-fresh24-sidecar-cas-'));
  // Force a real probe to set up discovery while an unrelated stale
  // preferred device is unreachable, then emulate the final lock race.
  const discovered = await mock(), manual = await mock();
  const initialEnv = process.env.COMFYUI_URL;
  process.env.COMFYUI_URL = discovered.base;
  const peer = new PluginStore(dir);
  peer.updateSettings({comfyUrl:'http://127.0.0.1:1', autoDetect:true, notifyMode:'none'});
  const daemon = new ComfySidecarDaemon({dataDir:dir});
  t.after(async () => {
    if (initialEnv === undefined) delete process.env.COMFYUI_URL;
    else process.env.COMFYUI_URL = initialEnv;
    await daemon.stop();
    await Promise.all([discovered.stop(), manual.stop()]);
    await rm(dir,{recursive:true,force:true});
  });
  // Inject the peer commit just before the sidecar acquires its store lock.
  // Mock the lock boundary, not the probe, persistence or WebSocket.
  const change = daemon.store.change.bind(daemon.store);
  let raced = false;
  t.mock.method(daemon.store, 'change', fn => {
    if (!raced) {
      raced = true;
      peer.updateSettings({comfyUrl:manual.base, autoDetect:false});
    }
    return change(fn);
  });
  await daemon.start();
  assert.ok(raced);
  await until(() => daemon.ws.getStatus().connected);
  peer.syncIfModifiedExternally();
  assert.equal(peer.getSettings().comfyUrl, manual.base);
  assert.equal(daemon.client.getBaseUrl(), manual.base);
  assert.equal(discovered.wsCount, 0);
  assert.equal(manual.wsCount, 1);
});

test('stdio startup does not re-select a stale discovered device after the operator switches it', { timeout: 6500 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-fresh24-stdio-discovery-'));
  let release;
  const stats = new Promise(resolve => { release = resolve; });
  const discovered = await mock({ onStats: () => stats }), manual = await mock();
  const peer = new PluginStore(dir);
  peer.updateSettings({comfyUrl:'http://127.0.0.1:1', autoDetect:true, notifyMode:'none'});
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/mcp-server.mjs', import.meta.url))],
    env: { ...process.env, AGY_COMFYUI_DATA_DIR:dir, AGY_COMFYUI_PREFLIGHT:'0',
      AGY_COMFYUI_NO_POINTER:'1', COMFYUI_URL:discovered.base },
    stderr:'pipe',
  });
  const client = new Client({name:'fresh24-discovery',version:'1'});
  t.after(async () => {
    release();
    await client.close();
    await Promise.all([discovered.stop(), manual.stop()]);
    await rm(dir,{recursive:true,force:true});
  });
  await client.connect(transport);
  await until(() => discovered.requests.includes('GET /system_stats'));
  peer.updateSettings({comfyUrl:manual.base, autoDetect:false});
  release();
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'comfyui_connect'));
  await until(() => manual.wsCount || discovered.wsCount);
  peer.syncIfModifiedExternally();
  assert.equal(peer.getSettings().comfyUrl, manual.base);
  assert.equal(peer.getSettings().autoDetect, false);
  assert.equal(discovered.wsCount, 0);
  assert.equal(manual.wsCount, 1);
});

test('a pending MCP connect cannot restore remote access revoked while its probe awaits', { timeout: 6500 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-fresh24-stdio-permission-'));
  let release;
  const stats = new Promise(resolve => { release = resolve; });
  const original = await mock(), attempted = await mock({ onStats: () => stats });
  const peer = new PluginStore(dir);
  peer.updateSettings({comfyUrl:original.base, allowRemote:true, autoDetect:false, notifyMode:'none'});
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/mcp-server.mjs', import.meta.url))],
    env: { ...process.env, AGY_COMFYUI_DATA_DIR:dir, AGY_COMFYUI_PREFLIGHT:'0', AGY_COMFYUI_NO_POINTER:'1' },
    stderr:'pipe',
  });
  const client = new Client({name:'fresh24-permission',version:'1'});
  t.after(async () => {
    release();
    await client.close();
    await Promise.all([original.stop(), attempted.stop()]);
    await rm(dir,{recursive:true,force:true});
  });
  await client.connect(transport);
  const connecting = client.callTool({name:'comfyui_connect', arguments: {url:attempted.base, autoDetect:false, allowRemote:true}});
  await until(() => attempted.requests.includes('GET /system_stats'));
  peer.updateSettings({allowRemote:false});
  release();
  const result = await connecting;
  assert.equal(result.isError, true);
  peer.syncIfModifiedExternally();
  assert.equal(peer.getSettings().allowRemote, false);
  assert.equal(peer.getSettings().comfyUrl, original.base);
  assert.equal(attempted.wsCount, 0);
});
