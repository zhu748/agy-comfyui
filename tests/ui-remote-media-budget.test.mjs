import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock,descriptor,PNG} from './scoped/engine/mock.mjs';
const root=fileURLToPath(new URL('..',import.meta.url));
test('remote UI media fallback declines oversized headers without waiting for the entire body', {timeout:12000},async t=>{
 const home=await mkdtemp(join(tmpdir(),'agy-ui-remote-cap-'));
 const objectInfo={EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
   SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'}};
 let oversized=false,bodyClosed=false;
 const device=await mock({objectInfo,onView:(_req,res)=>{
   if(!oversized) return false;
   res.writeHead(200,{'content-type':'image/png','content-length':8*1024*1024});
   res.flushHeaders();res.once('close',()=>{bodyClosed=true;});
   return true; // no body: an unbounded consumer waits until the transport times out.
 }});
 const client=new Client({name:'preview-budget',version:'1'});
 t.after(async()=>{await client.close().catch(()=>{});await device.stop();await rm(home,{recursive:true,force:true});});
 await client.connect(new StdioClientTransport({command:process.execPath,
   args:[join(process.env.AGY_BUNDLE_DIR||root,'dist/mcp-server.mjs')],stderr:'pipe',
   env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',
   AGY_COMFY_HOME:join(home,'private'),AGY_COMFYUI_DATA_DIR:join(home,'native')}}));
 const call=async(name,args)=>{const r=await client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:3000});
   assert.ok(!r.isError,r.content[0]?.text);return r.structuredContent??JSON.parse(r.content[0].text);};
 await call('connect',{url:device.base,autoDetect:false});
 const workflowJson=JSON.parse(await readFile(join(root,'examples/01-local-smoke.api.json'),'utf8'));
 const {job}=await call('run_workflow',{workflowJson,mode:'async'});
 device.finish(job.promptId,{outputs:{2:{images:[descriptor()]}}});
 await call('wait_job',{jobId:job.id,timeoutSec:2});
 const {outputs}=await call('get_outputs',{jobId:job.id,includeImage:false});
 const {path:file}=await call('output_path',{jobId:job.id,outputId:outputs[0].id});
 assert.deepEqual(await readFile(file),PNG);await unlink(file);oversized=true;
 const res=await call('ui_job_media',{jobId:job.id,assetId:outputs[0].id,mode:'asset'});
 assert.equal(res.tooLargeForInline,true);assert.equal(res.sizeBytes,8*1024*1024);
 assert.equal(res.dataUrl,undefined);
 for(let n=0;n<20 && !bodyClosed;n++)await new Promise(r=>setTimeout(r,10));
 assert.ok(bodyClosed,'server saw body canceled, not downloaded');
});
