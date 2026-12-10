// Dedicated ComfyUI CPU instance only. Submits one real job and masks stale queue/history visibility at a loopback proxy.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import WebSocket, { WebSocketServer } from 'ws';

const backend = new URL(process.argv[2]);
assert.equal(backend.href,'http://127.0.0.1:'+backend.port+'/','use an isolated loopback CPU backend');
const bundle=path.resolve(process.argv[3] || '.');
const data = await mkdtemp(path.join(tmpdir(), 'agy-f24-stale-'));
let stale, ack, finished = false;
const forwarded = [], requests = [], sockets = new Set();
const allowHistory = { value:false };
const proxy = createServer((req, res) => {
  const u = new URL(req.url, backend);
  requests.push(req.method+' '+u.pathname);
  if (req.method === 'GET' && u.pathname === '/queue' && stale)
    return res.writeHead(200, { 'content-type':'application/json' }).end(JSON.stringify({ queue_running:[], queue_pending:[stale] }));
  if (req.method === 'GET' && u.pathname.startsWith('/history/') && !allowHistory.value)
    return res.writeHead(200, { 'content-type':'application/json' }).end('{}');
  if (req.method === 'POST' && u.pathname.endsWith('/cancel'))
    return res.writeHead(404, { 'content-type':'application/json' }).end('{}');
  const prompt = req.method === 'POST' && u.pathname === '/prompt';
  const upstream = request(u, { method:req.method, headers:req.headers }, reply => {
    res.writeHead(reply.statusCode, reply.headers); reply.pipe(res);
  });
  upstream.on('error', () => res.destroy());
  res.on('close', () => upstream.destroy());
  if (prompt) {
    const chunks=[];
    req.on('data', c=>chunks.push(c));
    req.on('end', () => {
      const raw=Buffer.concat(chunks), d=JSON.parse(raw.toString());
      stale=[1,d.prompt_id,d.prompt,{...d.extra_data,client_id:d.client_id},[]];
      ack=d.prompt_id;
      upstream.end(raw);
    });
  } else req.pipe(upstream);
});
const wss = new WebSocketServer({ server:proxy, path:'/ws' });
wss.on('connection', (client, req) => {
  const u=new URL('/ws',backend); u.protocol='ws:'; u.search=new URL(req.url,backend).search;
  const ws=new WebSocket(u); sockets.add(ws);
  let welcomed=false;
  ws.on('message',(bytes,binary)=>{
    if(binary || client.readyState!==WebSocket.OPEN)return;
    const m=JSON.parse(bytes.toString());
    if (m.type==='execution_success') finished=true;
    if (m.type==='status' && !welcomed || ['feature_flags','execution_start'].includes(m.type)) {
      welcomed ||= m.type==='status'; forwarded.push(m.type); client.send(bytes.toString());
    }
  });
  ws.on('error',()=>client.terminate());
  ws.on('close',()=>{sockets.delete(ws);client.terminate();});
  client.on('close',()=>ws.terminate());
});
proxy.listen(0, '127.0.0.1');
await once(proxy,'listening');
const c = new Client({ name:'fresh24-stale-queue-cpu',version:'1' });
try {
  const get = async r=>{const res=await fetch(new URL(r,backend),{redirect:'error',signal:AbortSignal.timeout(8000)});assert.ok(res.ok,r);return res.json();};
  const stats=await get('/system_stats');
  assert.ok(stats.devices.some(d=>d.type==='cpu'));
  assert.deepEqual(await get('/queue'),{queue_running:[],queue_pending:[]});
  const old = new Set(Object.keys(await get('/history')));
  await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(bundle,'dist/mcp-server.mjs')],env:{
    ...process.env, HOME:data, USERPROFILE:data, AGY_COMFY_HOME:path.join(data,'compat'),
    AGY_COMFYUI_DATA_DIR:path.join(data,'native'), AGY_COMFYUI_PLUGIN_DATA:path.join(data,'plugin'),
    AGY_COMFYUI_NATIVE_HOST:'', AGY_COMFYUI_NO_POINTER:'1', AGY_COMFYUI_PREFLIGHT:'1',
  }}));
  let key;
  const call=async (name,args={})=>{
    const r=await c.callTool({name:'comfyui_'+name,arguments:{...(key && {sessionKey:key}),...args}});
    if(r.isError)throw Error(r.content[0].text);
    return r.structuredContent;
  };
  key=(await call('open_session')).sessionKey;
  const {connection} = await call('connect',{url:'http://127.0.0.1:'+proxy.address().port});
  const {workflow}=await call('import_workflow',{name:'Fresh24 CPU stale queue',graph:{
    1:{class_type:'EmptyImage',inputs:{width:67,height:51,batch_size:1,color:0x4271a3}},
    2:{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'fresh24-scope/stale'}},
  }});
  const {job:j}=await call('run_workflow',{workflowId:workflow.id,idempotencyKey:'one'});
  const job=async()=>(await call('get_job',{jobId:j.id})).job;
  const deadline=Date.now()+15000;
  while ((!finished || (await job()).status!=='running') && Date.now()<deadline)
    await new Promise(r=>setTimeout(r,30));
  assert.equal((await job()).status,'running');
  assert.equal(finished,true,'the actual CPU job finished but terminal frames were suppressed');
  assert.equal(j.promptId,ack);
  assert.ok(forwarded.includes('execution_start'));
  await call('connect');
  assert.equal((await job()).status,'running');
  await assert.rejects(call('cancel_job',{jobId:j.id}),/no confirmed per-job interrupt API/i);
  assert.deepEqual(requests.filter(r=>r.startsWith('POST ')),['POST /prompt','POST /api/jobs/'+ack+'/cancel']);
  allowHistory.value=true;
  await call('connect');
  const recovered=await job();
  assert.equal(recovered.status,'succeeded');
  const [{id:outputId}]=(await call('get_outputs',{jobId:j.id})).outputs;
  const media=await call('get_media',{jobId:j.id,outputId,limit:65536});
  const png=Buffer.from(media.data,'base64');
  assert.equal(png.readUInt32BE(16),67);
  assert.equal(png.readUInt32BE(20),51);
  const history=await get('/history');
  assert.deepEqual(Object.keys(history).filter(id=>!old.has(id)),[ack]);
  const [, , , meta] = history[ack].prompt;
  assert.equal(meta.client_id,connection.clientId);
  assert.equal(meta.agy_comfyui_job_id,j.id);
  console.log(JSON.stringify({cpuComfyVersion:stats.system.comfyui_version, forwarded, exactReads:requests.filter(r=>r.startsWith('GET /history/')).length,
    genuineHistory:true,postCount:1,legacyDeleteCount:0,result:recovered.status,png:'67x51'}));
} finally {
  await c.close(); for(const s of sockets)s.terminate(); for(const s of wss.clients)s.terminate();
  await new Promise(r=>wss.close(r)); await new Promise(r=>{proxy.close(r);proxy.closeAllConnections();});
  await rm(data,{recursive:true,force:true});
}
