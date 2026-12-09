import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock,until} from './scoped/engine/mock.mjs';
const root=path.resolve(process.env.AGY_BUNDLE_DIR??fileURLToPath(new URL('../',import.meta.url)));
const graph=JSON.parse(await readFile(path.join(root,'examples/01-local-smoke.api.json'),'utf8'));
const obj={EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'}};
for(const mode of ['sync','async'])test('MCP '+mode+': two sampling stages retain real step labels but never reset global progress or claim a known total',{timeout:12000},async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'agy-mcp-stages-')),m=await mock({objectInfo:obj}),c=new Client({name:'stage-tester',version:'1'});
 t.after(async()=>{await c.close();await m.stop();await rm(home,{recursive:true,force:true});});
 await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(root,'dist/mcp-server.mjs')],env:{PATH:process.env.PATH,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'private'),AGY_COMFYUI_DATA_DIR:path.join(home,'device'),AGY_COMFYUI_PREFLIGHT:'1'},stderr:'pipe'}));
 const call=(k,a,opts)=>c.callTool({name:'comfyui_'+k,arguments:a},undefined,opts);
 const oks=r=>{assert.ok(!r.isError,r.content[0].text);return r.structuredContent??JSON.parse(r.content[0].text);};
 oks(await call('connect',{url:m.base,autoDetect:false}));
 const wf=oks(await call('import_workflow',{name:'two-node sample',workflowJson:graph,autoValidate:false})).workflow;
 const progress=[],observe={onprogress:p=>progress.push(p)};
 const run=call('run_workflow',{workflowId:wf.id,mode,idempotencyKey:'multi-stage'},mode==='sync'?observe:undefined);
 const wait=mode==='sync'?run:call('wait_job',{jobId:oks(await run).job.id,timeoutSec:7},observe);
 await until(()=>m.posts.length===1);
 const pid=m.posts[0].id;
 const emit=async(node,step,max)=>{
   m.event(pid,'executing',{node});m.event(pid,'progress',{node,value:step,max});
   await until(()=>progress.some(p=>p.message?.includes(step+'/'+max)),3000);
 };
 // A registered wait may be waiting for its first event. Re-send an identical stage
 // update until readiness rather than using a wall-clock assumption under heavy CI load.
 await until(()=>{m.event(pid,'execution_start',{});m.event(pid,'executing',{node:'1'});m.event(pid,'progress',{node:'1',value:4,max:4});return progress.some(p=>p.message?.includes('4/4'));},3000);
 await emit('2',1,9);m.finish(pid,{outputs:{}});
 assert.equal(oks(await wait).job.status,'completed');
 assert.ok(progress.every(p=>p.total===undefined),'A sampler finishing does not mean the graph is 100% complete.');
 assert.ok(progress.every((p,i)=>p.progress>0&&(!i||p.progress>progress[i-1].progress)),'Progress strictly increases for this request across node changes.');
});
