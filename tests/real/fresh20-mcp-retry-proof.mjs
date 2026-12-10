/** Optional real stock CPU scenario:
 * node tests/real/fresh20-mcp-retry-proof.mjs http://127.0.0.1:PORT /path/to/unpacked-or-installed/bundle
 */
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const [raw,bundle]=process.argv.slice(2);
if(!raw||!bundle)throw Error('Pass an isolated loopback CPU endpoint and bundle folder.');
const endpoint=new URL(raw);
assert.equal(endpoint.href,endpoint.origin+'/');
assert.equal(endpoint.hostname,'127.0.0.1');
assert.equal(endpoint.protocol,'http:');
const read=async route=>{
  const r=await fetch(new URL(route,endpoint),{redirect:'error',signal:AbortSignal.timeout(5000)});
  assert.equal(r.ok,true,route+' HTTP '+r.status);
  return r;
};
const stats=await (await read('/system_stats')).json();
assert.ok(stats.devices.some(d=>d.type==='cpu'));
const history=()=>read('/history').then(r=>r.json());
assert.deepEqual(await history(),{},'use a fresh isolated CPU device');
const home=await mkdtemp(join(tmpdir(),'agy-fresh20-mcp-real-'));
const client=new Client({name:'round20 native retry CPU',version:'1'});
try {
  const folder=resolve(bundle);
  const transport=new StdioClientTransport({command:process.execPath,cwd:folder,
    args:[join(folder,'dist/mcp-server.mjs')],stderr:'pipe',env:{...process.env,HOME:home,USERPROFILE:home,
      AGY_COMFY_HOME:join(home,'legacy'),AGY_COMFYUI_DATA_DIR:join(home,'native'),AGY_COMFYUI_NATIVE_HOST:'1',
      AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_PREFLIGHT:'1'}});
  transport.stderr?.resume();
  await client.connect(transport);
  const rawCall=(name,args)=>client.callTool({name:'comfyui_'+name,arguments:args,
    _meta:{'antigravity.google/root_conversation_id':'fresh20-real-native'}},undefined,{timeout:30000});
  const unpack=r=>r.structuredContent??JSON.parse(r.content[0].text);
  const call=async(name,args)=>{
    const result=await rawCall(name,args);
    assert.equal(!!result.isError,false,result.content[0]?.text);
    return unpack(result);
  };
  const url=endpoint.origin;
  const prefix='fresh20-retry/'+randomUUID();
  const graph={'1':{class_type:'EmptyImage',inputs:{width:64,height:48,batch_size:1,color:0x125577}},
    '2':{class_type:'SaveImage',inputs:{images:['1',0],filename_prefix:prefix}}};
  await call('connect',{url,autoDetect:false});
  const saved=(await call('import_workflow',{workflowJson:graph,name:'Round20 exact source CPU',autoValidate:false})).workflow;
  const pinned={workflowId:saved.id,expectedWorkflowUpdatedAt:saved.updatedAt,expectedComfyUrl:url};
  const plan=await call('validate_workflow',{...pinned,includePlan:true});
  assert.equal(plan.valid,true);
  const {job}=await call('run_workflow',{...pinned,mode:'async',idempotencyKey:'first-exact-native'});
  assert.equal((await call('wait_job',{jobId:job.id,timeoutSec:20})).job.status,'completed');
  const {retrySourceRevision}=await call('get_job',{jobId:job.id});
  assert.match(retrySourceRevision,/^[a-f0-9]{64}$/);
  const key='second-exact-native';
  const retry={jobId:job.id,expectedComfyUrl:url,idempotencyKey:key,expectedRetrySourceRevision:retrySourceRevision};
  const refused=await rawCall('retry_job',{...retry,expectedRetrySourceRevision:'0'.repeat(64)});
  assert.equal(refused.isError,true);
  assert.equal(unpack(refused).code,'RETRY_SOURCE_CHANGED');
  assert.equal((await call('find_submission',{idempotencyKey:key})).found,false);
  const accepted=(await call('retry_job',retry)).job;
  assert.equal(accepted.requeuedFromJobId,job.id);
  assert.equal((await call('wait_job',{jobId:accepted.id,timeoutSec:20})).job.status,'completed');
  assert.equal((await call('retry_job',retry)).job.id,accepted.id);
  assert.deepEqual((await call('find_submission',{idempotencyKey:key})).jobIds,[accepted.id]);
  const found=await history();
  assert.deepEqual(Object.keys(found).sort(),[job.promptId,accepted.promptId].sort());
  for(const row of [job,accepted]){
    const record=found[row.promptId];
    assert.equal(record.prompt[3].agy_job_id,row.id);
    assert.deepEqual(record.prompt[2],graph);
    const [{filename,subfolder,type}]=record.outputs['2'].images;
    const bytes=Buffer.from(await (await read('/view?'+new URLSearchParams({filename,subfolder,type}))).arrayBuffer());
    assert.equal(bytes.readUInt32BE(16),64);
    assert.equal(bytes.readUInt32BE(20),48);
  }
  assert.deepEqual(await (await read('/queue')).json(),{queue_running:[],queue_pending:[]});
  console.log(`PASS real ComfyUI ${stats.system.comfyui_version} CPU: validated native saved graph; missing proof match before reservation; exact verified retry and read-only replay; two bound 64×48 PNGs and empty queue.`);
} finally {
  await client.close().catch(()=>{});
  await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});
}
