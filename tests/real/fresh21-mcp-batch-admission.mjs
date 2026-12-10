/** Optional packaged stdio check on a fresh stock ComfyUI CPU device.
 * node tests/real/fresh21-mcp-batch-admission.mjs http://127.0.0.1:PORT /path/to/unpacked-or-installed/bundle [final]
 * A loopback-only forwarding fixture damages the second (or final) submission's prompt ID.
 * Stock ComfyUI (not the fixture) performs validation, execution, and history.
 */
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer,request} from 'node:http';
import {connect} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const [raw,bundle,position]=process.argv.slice(2);
const count=3,rejectedAt=position==='final'?count-1:1;
assert.ok(position===undefined||position==='final','position must be absent or final');
if(!raw||!bundle)throw Error('Pass a fresh isolated loopback CPU endpoint and unpacked bundle folder.');
const device=new URL(raw);
assert.equal(device.href,device.origin+'/');
assert.equal(device.hostname,'127.0.0.1');
assert.equal(device.protocol,'http:');
const read=async route=>{
  const r=await fetch(new URL(route,device),{redirect:'error',signal:AbortSignal.timeout(6000)});
  assert.equal(r.ok,true,route+' HTTP '+r.status);
  return r;
};
const history=()=>read('/history').then(r=>r.json());
const stats=await (await read('/system_stats')).json();
assert.ok(stats.devices.some(d=>d.type==='cpu'));
assert.deepEqual(await history(),{},'must use a fresh isolated CPU device');

const writes=[];
const proxy=createServer(async (incoming,out)=>{
  try{
    const headers={...incoming.headers,host:device.host};
    let body;
    let mark;
    if(incoming.method==='POST' && /^\/(?:api\/)?prompt(?:\?|$)/.test(incoming.url)){
      const chunks=[];
      let size=0;
      for await(const chunk of incoming){
        size+=chunk.length;
        if(size>1024*1024)throw Error('Test prompt too large');
        chunks.push(chunk);
      }
      const payload=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      mark={jobId:payload.extra_data?.agy_job_id,promptId:payload.prompt_id};
      writes.push(mark);
      if(writes.length===rejectedAt+1)payload.prompt_id='invalid-fixture-prompt-id';
      body=Buffer.from(JSON.stringify(payload));
      delete headers['transfer-encoding'];
      headers['content-length']=String(body.length);
    }
    const forwarded=request({hostname:device.hostname,port:device.port,method:incoming.method,
      path:incoming.url,headers},upstream=>{
      if(mark)mark.status=upstream.statusCode;
      out.writeHead(upstream.statusCode,upstream.headers);
      upstream.pipe(out);
    }).on('error',()=>out.destroy());
    if(body)forwarded.end(body);else incoming.pipe(forwarded);
  }catch(error){out.destroy(error);}
});
const sockets=new Set();
proxy.on('upgrade',(incoming,downstream,head)=>{
  const upstream=connect(Number(device.port),device.hostname);
  sockets.add(downstream);
  downstream.on('error',()=>upstream.destroy()).on('close',()=>{sockets.delete(downstream);upstream.destroy();});
  upstream.on('error',()=>downstream.destroy()).on('close',()=>downstream.destroy());
  upstream.on('connect',()=>{
    const headers={...incoming.headers,host:device.host};
    upstream.write([incoming.method+' '+incoming.url+' HTTP/'+incoming.httpVersion,
      ...Object.entries(headers).map(([k,v])=>k+': '+v),'',''].join('\r\n'));
    if(head.length)upstream.write(head);
    downstream.pipe(upstream).pipe(downstream);
  });
});
await new Promise((ok,no)=>proxy.once('error',no).listen(0,'127.0.0.1',ok));
const url='http://127.0.0.1:'+proxy.address().port;
const home=await mkdtemp(join(tmpdir(),'agy-fresh21-mcp-real-'));
const client=new Client({name:'fresh21 packaged native batch CPU',version:'1'});
try{
  const folder=resolve(bundle);
  const transport=new StdioClientTransport({command:process.execPath,cwd:folder,
    args:[join(folder,'dist/mcp-server.mjs')],stderr:'pipe',env:{...process.env,HOME:home,USERPROFILE:home,
      AGY_COMFY_HOME:join(home,'legacy'),AGY_COMFYUI_DATA_DIR:join(home,'native'),AGY_COMFYUI_NATIVE_HOST:'1',
      AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}});
  transport.stderr?.resume();
  await client.connect(transport);
  const call=async(name,args)=>{
    const result=await client.callTool({name:'comfyui_'+name,arguments:args,
      _meta:{'antigravity.google/root_conversation_id':'fresh21-real-native'}},undefined,{timeout:35000});
    assert.equal(!!result.isError,false,result.content[0]?.text);
    return result.structuredContent??JSON.parse(result.content[0].text);
  };
  const graph={'1':{class_type:'EmptyImage',inputs:{width:64,height:48,batch_size:1,color:0x884411}},
    '2':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:'fresh21-batch/'+randomUUID()}}};
  await call('connect',{url,autoDetect:false});
  const args={workflowJson:graph,expectedComfyUrl:url,batchCount:count,mode:'async',idempotencyKey:'reviewed-batch'};
  assert.equal((await call('validate_workflow',{workflowJson:graph,expectedComfyUrl:url,batchCount:count,includePlan:true})).valid,true);
  const stopped=await call('run_workflow',args);
  assert.equal(stopped.code,'BATCH_DISPATCH_INTERRUPTED');
  assert.equal(stopped.stopReason,'prompt_rejected');
  assert.equal(stopped.failedBatchIndex,rejectedAt);
  assert.equal(stopped.remainingUnattempted,count-rejectedAt-1);
  assert.equal(stopped.pendingConfirmation,false);
  assert.deepEqual(writes.map(v=>v.status),[...Array(rejectedAt).fill(200),400]);
  assert.deepEqual(writes.map(v=>v.jobId),stopped.jobIds.slice(0,rejectedAt+1));
  const completed=[];
  for(const jobId of stopped.jobIds.slice(0,rejectedAt)){
    const {job}=await call('wait_job',{jobId,timeoutSec:20});
    assert.equal(job.status,'completed');
    completed.push(job);
  }
  const {entries}=await call('find_submission',{idempotencyKey:args.idempotencyKey});
  assert.deepEqual(entries.map(v=>[v.jobId,v.submissionStatus]),stopped.jobIds.map((id,i)=>
    [id,i<rejectedAt?'accepted':i===rejectedAt?'rejected':'reservation_only']));
  const replay=await call('run_workflow',args);
  assert.equal(replay.replayed,true);
  assert.deepEqual(replay.jobIds,stopped.jobIds);
  assert.equal(writes.length,rejectedAt+1);
  const found=await history();
  assert.deepEqual(Object.keys(found).sort(),completed.map(job=>job.promptId).sort());
  const pngs=[];
  for(const done of completed){
    assert.equal(found[done.promptId].prompt[3].agy_job_id,done.id);
    const [{filename,subfolder,type}]=found[done.promptId].outputs['2'].images;
    const png=Buffer.from(await (await read('/view?'+new URLSearchParams({filename,subfolder,type}))).arrayBuffer());
    assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16),64);
    assert.equal(png.readUInt32BE(20),48);
    pngs.push({promptId:done.promptId,width:64,height:48,bytes:png.length});
  }
  assert.deepEqual(await (await read('/queue')).json(),{queue_running:[],queue_pending:[]});
  console.log(JSON.stringify({version:stats.system.comfyui_version,device:'cpu',writes,jobIds:stopped.jobIds,
    failedBatchIndex:rejectedAt,remainingUnattempted:stopped.remainingUnattempted,replayExtraWrites:0,pngs,queue:'empty'}));
}finally{
  await client.close().catch(()=>{});
  for(const socket of sockets)socket.destroy();
  proxy.closeAllConnections();
  await new Promise(ok=>proxy.close(ok));
  await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});
}
