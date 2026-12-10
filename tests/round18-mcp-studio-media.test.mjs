import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock,descriptor,PNG} from './scoped/engine/mock.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const workflowJson=JSON.parse(await readFile(join(root,'examples/01-local-smoke.api.json'),'utf8'));
const objectInfo={
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};

test('Studio media fallback verifies original history before reading anything at a reused filename', {timeout:20000}, async t=>{
  const home=await mkdtemp(join(tmpdir(),'agy-r18-media-history-'));
  const device=await mock({objectInfo});
  const client=new Client({name:'studio-media-history',version:'1'});
  let stopped=false;
  t.after(async()=>{
    await client.close().catch(()=>{});
    if(!stopped)await device.stop();
    await rm(home,{recursive:true,force:true});
  });
  const entry=process.env.AGY_MCP_MEDIA_TEST_ENTRY??join(root,'dist/mcp-server.mjs');
  await client.connect(new StdioClientTransport({command:process.execPath,
    args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],cwd:root,stderr:'pipe',
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFYUI_NATIVE_HOST:'',AGY_COMFYUI_PREFLIGHT:'1',
      AGY_COMFYUI_NO_POINTER:'1',AGY_COMFY_HOME:join(home,'private'),AGY_COMFYUI_DATA_DIR:join(home,'native')},
  }));
  const raw=(name,args)=>client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:5000});
  const use=r=>{assert.ok(!r.isError,r.content[0]?.text);return r.structuredContent??JSON.parse(r.content[0].text);};
  const call=async(name,args)=>use(await raw(name,args));
  await call('connect',{url:device.base,autoDetect:false});
  async function finish(){
    const {job}=await call('run_workflow',{workflowJson,mode:'async'});
    device.finish(job.promptId,{outputs:{2:{images:[descriptor('shared-name.png')]}}});
    assert.equal((await call('wait_job',{jobId:job.id,timeoutSec:3})).job.status,'completed');
    const {outputs}=await call('get_outputs',{jobId:job.id,includeImage:false});
    const {path}=await call('output_path',{jobId:job.id,outputId:outputs[0].id});
    return {jobId:job.id,promptId:job.promptId,assetId:outputs[0].id,path};
  }
  const first=await finish(), second=await finish();
  const args={jobId:first.jobId,assetId:first.assetId,mode:'asset'};
  const count=route=>device.requests.filter(line=>line===route).length;
  const local=await readFile(first.path);
  assert.deepEqual(local,PNG);
  await unlink(first.path);
  const viewCount=count('GET /view');
  device.history.set(first.promptId,structuredClone(device.history.get(second.promptId)));
  assert.equal((await raw('ui_job_media',args)).isError,true);
  assert.equal(count('GET /view'),viewCount,'wrong task with the same filename cannot trigger a /view');
  const secondHistory=device.history.get(second.promptId);
  device.history.set(first.promptId,{...secondHistory,prompt:[...secondHistory.prompt]});
  device.history.get(first.promptId).prompt[1]=first.promptId;
  assert.equal((await raw('ui_job_media',args)).isError,true);
  assert.equal(count('GET /view'),viewCount,'matching prompt ID but conflicting recorded ownership is not enough');
  const firstPost=device.posts.find(row=>row.id===first.promptId);
  const restored={...secondHistory,prompt:[1,first.promptId,firstPost.prompt,{...firstPost.extra_data,client_id:firstPost.client_id},[]]};
  device.history.set(first.promptId,{...restored,outputs:{2:{images:[descriptor('changed-name.png')]}}});
  assert.equal((await raw('ui_job_media',args)).isError,true);
  assert.equal(count('GET /view'),viewCount,'matching task with stale output descriptor is not enough');
  const historyCount=count('GET /history/'+first.promptId);
  device.history.set(first.promptId,restored);
  const remote=await call('ui_job_media',args);
  assert.equal(remote.dataUrl,'data:image/png;base64,'+PNG.toString('base64'));
  assert.equal(count('GET /history/'+first.promptId),historyCount+1);
  assert.equal(count('GET /view'),viewCount+1);
  assert.equal((await raw('ui_job_media',{...args,assetId:second.assetId})).isError,true,'other task asset ID is refused');
  await writeFile(first.path,local);
  await device.stop();
  stopped=true;
  assert.equal((await call('ui_job_media',args)).dataUrl,remote.dataUrl,'local archive remains readable offline');
});
