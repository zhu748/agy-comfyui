import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WebSocketServer } from 'ws';
import { ComfyWsMonitor } from '../src/comfyui/ws-monitor.ts';
import { leadingPendingQueue, pendingQueueOrder } from '../src/comfyui/queue-readback.ts';
import { PluginStore } from '../src/store/store.ts';
import { mock } from './scoped/engine/mock.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
process.env.AGY_COMFYUI_NO_POINTER = '1';

test('equal priority uses Python code-point prompt IDs, including across a bounded window', () => {
  const reverse = Array.from({ length: 102 }, (_, i) => [15, String(102 - i).padStart(3, '0')]);
  const sample = leadingPendingQueue(reverse);
  assert.equal(sample.malformedPriorities, false);
  assert.equal(sample.rows.length, 100);
  assert.equal(sample.rows[0][1], '001');
  assert.equal(sample.rows.at(-1)[1], '100');
  const bmp = [7, 'private-\ue000'], astral = [7, 'private-\u{1f600}'];
  assert.deepEqual(pendingQueueOrder([astral, bmp]), { rows: [bmp, astral], exact: true });
});

test('MCP queue rank and attached job readback agree and never assert a rank on malformed priorities', {timeout:12000}, async t => {
  const z = 'z-external', a = 'a-external';
  let queue = { queue_running: [], queue_pending: [[7,z],[7,a]] };
  const device = await mock({onQueueSnapshot(q){Object.assign(q,queue);}});
  const home = await mkdtemp(path.join(os.tmpdir(),'agy-r24-queue-'));
  const data = path.join(home,'data');
  const store = new PluginStore(data);
  store.updateSettings({comfyUrl:device.base,autoDetect:false});
  const client = new Client({name:'round24 native SDK',version:'1'});
  const transport = new StdioClientTransport({command:process.execPath,cwd:repo,
    args:process.env.AGY_R24_RUNTIME_ENTRY ? [process.env.AGY_R24_RUNTIME_ENTRY] : ['--import','tsx',path.join(repo,'src','mcp','server.ts')],
    stderr:'pipe',env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'legacy'),
      AGY_COMFYUI_DATA_DIR:data,AGY_COMFYUI_PLUGIN_DATA:path.join(home,'plugin'),
      AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}});
  transport.stderr?.resume();
  t.after(async()=>{ await client.close();await device.stop();await rm(home,{recursive:true,force:true}); });
  await client.connect(transport);
  const owner = {'antigravity.google/root_conversation_id':'native-r24-owner'};
  const raw=async(name,args)=>{
    const r=await client.callTool({name:'comfyui_'+name,arguments:args,_meta:owner},undefined,{timeout:4000});
    return { error: r.isError === true, value: r.structuredContent ?? JSON.parse(r.content[0].text) };
  };
  const call=async(name,args)=>{
    const r=await raw(name,args);assert.equal(r.error,false,JSON.stringify(r.value));return r.value;
  };
  const listing=await call('get_queue',{includeHistory:false});
  assert.deepEqual(listing.pending.map(row=>row.promptId),[a,z]);
  const receipt=listing.pending[1].attachReceipt;
  let attached=(await call('attach_job',{promptId:z,attachReceipt:receipt})).job;
  assert.equal(attached.progress.queuePosition,2);
  queue={...queue,queue_pending:[['missing',a],[7,z]]};
  const malformed=await call('get_queue',{includeHistory:false});
  assert.equal(malformed.pendingOrderVerified,false);
  attached=(await call('get_job',{jobId:attached.id,reconcile:true})).job;
  assert.equal(attached.status,'queued');
  assert.equal(attached.progress.queuePosition,undefined,'do not keep a stale previously verified rank');
  queue={...queue,queue_pending:[[-1,z],[0,a]]};
  assert.equal((await call('get_job',{jobId:attached.id,reconcile:true})).job.progress.queuePosition,1);

  queue={queue_running:[[7,z],[8,a]],queue_pending:[]};
  const interrupt=()=>raw('control',{action:'interrupt_current',confirm:true});
  const concurrent=await interrupt();
  assert.equal(concurrent.value.receipt.requestStatus,'not_sent');
  assert.equal(concurrent.value.receipt.reason,'target_identity_conflict');
  queue={queue_running:[[7,z]],queue_pending:[[8,z]]};
  const duplicate=await interrupt();
  assert.equal(duplicate.value.receipt.requestStatus,'not_sent');
  assert.equal(duplicate.value.receipt.reason,'target_identity_conflict');
  assert.equal(device.requests.some(r=>r==='POST /interrupt'),false);
});

async function wsFixture(t, upgradePath) {
  const seen = [];
  const wss = new WebSocketServer({ noServer:true });
  const http = createServer((_req,res)=>res.writeHead(404).end());
  http.on('upgrade',(req,sock,head)=>{
    const route = new URL(req.url,'http://localhost').pathname;
    seen.push(route);
    if(route!==upgradePath) {
      sock.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req,sock,head,()=>{});
  });
  await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    for(const socket of wss.clients)socket.terminate();
    await new Promise(resolve=>wss.close(resolve));
    const closed = new Promise(resolve=>http.close(resolve));
    http.closeAllConnections();
    await closed;
  });
  return { url:'http://127.0.0.1:'+http.address().port,seen };
}

test('stopped WebSocket monitor does not carry the old endpoint fallback mount to the new device', {timeout:8000}, async t=>{
  const api=await wsFixture(t,'/api/ws');
  const root=await wsFixture(t,'/ws');
  const ws=new ComfyWsMonitor({httpUrl:api.url,clientId:'fixture',handshakeTimeoutMs:400});
  t.after(()=>ws.stop());
  await ws.ready(1000);
  assert.deepEqual(api.seen,['/ws','/api/ws']);
  ws.stop();
  ws.setEndpoint(root.url);
  assert.match(ws.getStatus().url,/\/ws\?/);
  assert.doesNotMatch(ws.getStatus().url,/\/api\/ws/);
  await ws.ready(1000);
  assert.deepEqual(root.seen,['/ws']);
});
