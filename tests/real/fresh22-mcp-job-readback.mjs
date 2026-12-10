/** Optional real CPU/stdio probe:
 * node tests/real/fresh22-mcp-job-readback.mjs http://127.0.0.1:PORT /path/to/unpacked-or-installed/bundle
 * Use a dedicated fresh stock ComfyUI CPU server; the probe creates one 64x48 PNG.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WebSocket, WebSocketServer } from 'ws';

const [url,bundle]=process.argv.slice(2);
if(!url||!bundle)throw Error('Pass a fresh isolated loopback CPU endpoint and unpacked bundle folder.');
const device=new URL(url);
assert.equal(device.href,device.origin+'/');
assert.equal(device.hostname,'127.0.0.1');
assert.equal(device.protocol,'http:');
const read=async route=>{
  const res=await fetch(new URL(route,device),{redirect:'error',signal:AbortSignal.timeout(5000)});
  assert.equal(res.ok,true,route+' HTTP '+res.status);
  return res.json();
};
const stats=await read('/system_stats');
assert.ok(stats.devices.some(d=>d.type==='cpu'));
const before=Object.keys(await read('/history'));
const home=await mkdtemp(join(tmpdir(),'agy-fresh22-readback-cpu-'));
const client=new Client({name:'readback on real ComfyUI CPU',version:'1'});
const folder=resolve(bundle);
// Keep the real HTTP prompt, history and media paths. Establish a real
// upstream WS handshake but withhold its event frames to reproduce a missed
// terminal event without assuming the MCP preflight flag prevents lazy WS.
let allowHistory=false, historyReads=0, gatedSockets=0;
const relay=createServer((incoming,out)=>{
  if(/^\/(?:api\/)?history(?:[/\?]|$)/.test(incoming.url)){
    if(!allowHistory){out.writeHead(503);out.end();return;}
    historyReads++;
  }
  const upstream=request({hostname:device.hostname,port:device.port,path:incoming.url,method:incoming.method,
    headers:{...incoming.headers,host:device.host}},res=>{out.writeHead(res.statusCode,res.headers);res.pipe(out);});
  upstream.on('error',()=>out.destroy());
  out.on('close',()=>{if(!out.writableFinished)upstream.destroy();});
  incoming.pipe(upstream);
});
const frames=new WebSocketServer({noServer:true});
const upstreamSockets=new Set();
relay.on('upgrade',(req,socket,head)=>{
  const source=new WebSocket('ws://'+device.host+req.url);
  upstreamSockets.add(source);
  socket.once('close',()=>source.terminate());
  source.once('error',()=>socket.destroy());
  source.once('close',()=>{upstreamSockets.delete(source);socket.destroy();});
  source.once('open',()=>{
    if(socket.destroyed){source.terminate();return;}
    frames.handleUpgrade(req,socket,head,peer=>{
      gatedSockets++;
      // Forward client preferences only, never unsolicited server frames.
      peer.on('message',(message,binary)=>{if(source.readyState===WebSocket.OPEN)source.send(message,{binary});});
      peer.on('error',()=>source.terminate());
    });
  });
});
await new Promise((ok,no)=>relay.once('error',no).listen(0,'127.0.0.1',ok));
const selected='http://127.0.0.1:'+relay.address().port;
const stdio=new StdioClientTransport({
  command:process.execPath,cwd:folder,args:[join(folder,'dist/mcp-server.mjs')],stderr:'pipe',
  env:{...process.env,HOME:home,USERPROFILE:home,COMFYUI_URL:selected,AGY_COMFY_HOME:join(home,'legacy'),
    AGY_COMFYUI_DATA_DIR:join(home,'native'),AGY_COMFYUI_NATIVE_HOST:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'},
});
stdio.stderr?.resume();
try{
  await client.connect(stdio);
  const call=async(name,args)=>{
    const r=await client.callTool({name:'comfyui_'+name,arguments:args,
      _meta:{'antigravity.google/root_conversation_id':'fresh22-native-readback'}},undefined,{timeout:25000});
    assert.equal(!!r.isError,false,r.content[0]?.text);
    return r.structuredContent??JSON.parse(r.content[0]?.text);
  };
  const graph={'1':{class_type:'EmptyImage',inputs:{width:64,height:48,batch_size:1,color:0xa63175}},
    '2':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'fresh22-native-readback'}}};
  const options={workflowJson:graph,expectedComfyUrl:selected};
  assert.equal((await call('validate_workflow',{...options,includePlan:true})).valid,true);
  const {job}=await call('run_workflow',{...options,idempotencyKey:'readback-cpu',mode:'async'});
  let history;
  for(let i=0;i<100;i++){
    history=(await read('/history/'+job.promptId))[job.promptId];
    if(history?.status?.completed)break;
    await new Promise(ok=>setTimeout(ok,100));
  }
  assert.equal(history?.status?.completed,true);
  assert.equal(history.prompt[3].agy_job_id,job.id);
  const local=await call('get_job',{jobId:job.id});
  assert.equal(local.readback,undefined);
  assert.equal(local.job.status,'queued');
  assert.ok(gatedSockets>=1,'a real device WS handshake was gated');
  assert.equal(historyReads,0,'no history was delivered to the plugin before explicit reconcile');
  allowHistory=true;
  const live=await call('get_job',{jobId:job.id,reconcile:true});
  assert.equal(historyReads,1,'the explicit request read one exact history row');
  assert.equal(live.job.status,'completed');
  assert.deepEqual(live.readback,{status:'observed',source:'device_history',endpoint:selected,observedStatus:'completed'});
  const {outputs}=await call('get_outputs',{jobId:job.id,includeImageBlocks:false});
  assert.equal(outputs.length,1);
  const media=await call('get_media',{jobId:job.id,outputId:outputs[0].outputId,limit:8192});
  const png=Buffer.from(media.data,'base64');
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16),64);
  assert.equal(png.readUInt32BE(20),48);
  assert.deepEqual(Object.keys(await read('/history')).sort(),[...before,job.promptId].sort());
  console.log(JSON.stringify({comfy:stats.system.comfyui_version,device:'cpu',recoveredFrom:live.readback.source,
    observedStatus:live.readback.observedStatus,gatedWs:true,historyReads,historyRowsAdded:1,png:{width:64,height:48,bytes:png.length}}));
}finally{
  await client.close().catch(()=>{});
  for(const socket of upstreamSockets)socket.terminate();
  for(const socket of frames.clients)socket.terminate();
  frames.close();
  relay.closeAllConnections();
  await new Promise(ok=>relay.close(ok));
  await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});
}
