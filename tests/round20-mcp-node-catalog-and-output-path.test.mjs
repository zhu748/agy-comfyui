import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, mkdir, rm, writeFile, readFile, unlink, link} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock,descriptor,PNG} from './scoped/engine/mock.mjs';
import {smokeInfo} from './scoped/host/smoke-fixtures.mjs';

const repo=fileURLToPath(new URL('..',import.meta.url));
const root=process.env.AGY_BUNDLE_DIR??repo;
const entry=process.env.AGY_ROUND20_MCP_ENTRY??path.join(root,'dist/mcp-server.mjs');
const workflowJson=JSON.parse(await readFile(path.join(repo,'examples/01-local-smoke.api.json'),'utf8'));
function entryArgs(p){return p.endsWith('.ts')?['--import','tsx',p]:[p];}
async function setup(t){
  const home=await mkdtemp(path.join(tmpdir(),'agy-r20-mcp-'));
  const env={...process.env,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'private'),
    AGY_COMFYUI_DATA_DIR:path.join(home,'native'),AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',
    AGY_COMFYUI_NATIVE_HOST:''};
  const client=new Client({name:'round20-entry-test',version:'1'});
  t.after(async()=>{await client.close().catch(()=>{});await rm(home,{recursive:true,force:true});});
  await client.connect(new StdioClientTransport({command:process.execPath,args:entryArgs(entry),env,cwd:repo,stderr:'pipe'}));
  const raw=(name,args={})=>client.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:5000});
  const data=r=>r.structuredContent??JSON.parse(r.content[0].text);
  const call=async(name,args)=>{const r=await raw(name,args);assert.ok(!r.isError,r.content[0]?.text);return data(r);};
  const fail=async(name,args,code)=>{const r=await raw(name,args);assert.equal(r.isError,true);if(code)assert.equal(data(r).code,code);};
  return {client,raw,call,fail,home,env};
}

test('stdio node listings are bounded and continuation is tied to exact filters, catalog and device', {timeout:20000}, async t=>{
  const {client,call,fail}=await setup(t);
  const tool=(await client.listTools()).tools.find(row=>row.name==='comfyui_list_nodes');
  assert.ok(tool.inputSchema.properties.expectedRevision);
  assert.ok(tool.inputSchema.properties.expectedComfyUrl);
  let catalog={Zulu:{display_name:'Zoo',category:'main'},Alpha:{display_name:'Al',category:'main'},Zeta:{category:'custom'}};
  const seen=[],entered=Promise.withResolvers(),release=Promise.withResolvers();
  let hold=false;
  const server=createServer(async(req,res)=>{
    seen.push(req.url);
    let payload={system:{},devices:[]};
    if(req.url==='/object_info'){
      if(hold){entered.resolve();await release.promise;}
      payload=catalog;
    }
    if(req.url==='/object_info/Alpha')payload={Alpha:catalog.Alpha};
    if(res.destroyed)return;
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(payload));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{release.resolve();server.closeAllConnections();await new Promise(r=>server.close(r));});
  const endpoint='http://127.0.0.1:'+server.address().port;
  const nextDevice=await mock({objectInfo:catalog});t.after(()=>nextDevice.stop());
  await call('connect',{url:endpoint,autoDetect:false});
  const p=await call('list_nodes',{category:'MAIN',limit:1,expectedComfyUrl:endpoint});
  assert.equal(p.comfyUrl,endpoint);
  assert.match(p.revision,/^[0-9a-f]{64}$/);
  assert.deepEqual(p.nodes.map(r=>r.classType),['Alpha']);
  assert.equal(p.nextOffset,1);
  const page2={category:'main',offset:p.nextOffset,expectedRevision:p.revision};
  catalog={Zeta:catalog.Zeta,Alpha:catalog.Alpha,Zulu:catalog.Zulu};
  assert.deepEqual((await call('list_nodes',page2)).nodes.map(r=>r.classType),['Zulu']);
  catalog.Zeta.display_name='not in the search';
  assert.equal((await call('list_nodes',page2)).revision,p.revision);
  await fail('list_nodes',{...page2,search:'new'},'NODE_CATALOG_CHANGED');
  catalog.Zulu.display_name='Zoo adjusted';
  await fail('list_nodes',page2,'NODE_CATALOG_CHANGED');
  assert.ok((await call('list_nodes',{nodeType:'Alpha',expectedComfyUrl:endpoint})).Alpha);
  await fail('list_nodes',{nodeType:'Alpha',expectedRevision:p.revision},'NODE_CATALOG_OPTION_CONFLICT');
  const before=seen.length;
  await fail('list_nodes',{nodeType:'..'});
  assert.equal(seen.length,before,'invalid segment refused before fetching a route');
  catalog={['0'.repeat(4000)]:{},...Object.fromEntries(Array.from({length:100},(_,i)=>
    ['node'+String(i).padStart(3,'0'),{display_name:'测'.repeat(500),category:'bulk'}]))};
  const large=await call('list_nodes',{limit:100});
  assert.equal(large.omittedCount,1);
  assert.ok(large.nodes.length>0&&large.nodes.length<100);
  assert.equal(large.nextOffset,large.nodes.length+1);
  assert.ok(Buffer.byteLength(JSON.stringify(large,null,2))<64*1024);
  // Initiating a different connection aborts the held request instead of
  // returning a valid-looking page or relying on the backend to finish first.
  hold=true;
  const pending=fail('list_nodes',{},'NODE_CATALOG_CHANGED');
  await entered.promise;
  await call('connect',{url:nextDevice.base,autoDetect:false});
  await pending;
  release.resolve();
  await fail('list_nodes',{nodeType:'Alpha',expectedComfyUrl:endpoint},'COMFY_ENDPOINT_MISMATCH');
  await fail('list_nodes',{expectedRevision:large.revision},'NODE_CATALOG_CHANGED');
  assert.ok(!seen.some(url=>url==='/prompt'));
});

test('stdio output_path returns the operator-granted path only with original-job history when archive is absent', {timeout:20000}, async t=>{
  const {env,home,call,fail}=await setup(t);
  const device=await mock({objectInfo:smokeInfo});t.after(()=>device.stop());
  await call('connect',{url:device.base,autoDetect:false});
  const out=path.join(home,'granted'),sub=path.join(out,'studio');
  await mkdir(sub,{recursive:true});
  const cli=process.env.AGY_ROUND20_CONFIG_ENTRY??path.join(root,'dist/scoped/configure.mjs');
  const grant=spawnSync(process.execPath,[...entryArgs(cli),'--output-dir',out],{env,cwd:repo,encoding:'utf8'});
  assert.equal(grant.status,0,grant.stderr);
  const filename='shared-result.png', devicePath=path.join(sub,filename);
  await writeFile(devicePath,PNG);
  async function finish(){
    const {job}=await call('run_workflow',{workflowJson,mode:'async'});
    device.finish(job.promptId,{outputs:{'2':{images:[descriptor(filename)]}}});
    assert.equal((await call('wait_job',{jobId:job.id,timeoutSec:3})).job.status,'completed');
    const {outputs}=await call('get_outputs',{jobId:job.id,includeImageBlocks:false});
    return {promptId:job.promptId,ref:{jobId:job.id,outputId:outputs[0].id}};
  }
  const first=await finish(),second=await finish(),original=device.history.get(first.promptId);
  const localPath=(await call('output_path',first.ref)).path;
  assert.notEqual(localPath,devicePath);
  const asset={jobId:first.ref.jobId,assetId:first.ref.outputId,mode:'asset'};
  const PNGdata='data:image/png;base64,'+PNG.toString('base64');
  assert.equal((await call('ui_job_media',asset)).dataUrl,PNGdata);
  await unlink(localPath);
  // Archive metadata is not permission to follow shared on-disk file identity.
  await link(devicePath,localPath);
  await fail('ui_job_media',asset);
  await unlink(localPath);
  assert.equal((await call('output_path',first.ref)).path,devicePath);
  const views=device.requests.filter(url=>url==='GET /view').length;
  device.history.set(first.promptId,device.history.get(second.promptId));
  await fail('output_path',first.ref);
  device.history.set(first.promptId,{...original,outputs:{'2':{images:[descriptor('renamed.png')]}}});
  await fail('output_path',first.ref);
  device.history.delete(first.promptId);
  await fail('output_path',first.ref);
  assert.equal(device.requests.filter(url=>url==='GET /view').length,views,'asking for a path never fetches bytes');
  await writeFile(localPath,PNG);
  assert.equal((await call('output_path',first.ref)).path,localPath,'offline archive does not depend on live history');
});

test('stdio media upload accepts a native device pin and never drops that pin on a legacy call', {timeout:20000},async t=>{
  const {client,call,fail}=await setup(t);
  const first=await mock({objectInfo:smokeInfo}),second=await mock({objectInfo:smokeInfo});
  t.after(async()=>{await first.stop();await second.stop();});
  const tool=(await client.listTools()).tools.find(row=>row.name==='comfyui_upload_media');
  assert.ok(tool.inputSchema.properties.expectedComfyUrl);
  await call('connect',{url:first.base,autoDetect:false});
  const args={filename:'pinned.png',base64:PNG.toString('base64'),expectedComfyUrl:first.base};
  assert.equal((await call('upload_media',args)).comfyUrl,first.base);
  assert.equal(first.uploads.length,1);
  await call('connect',{url:second.base,autoDetect:false});
  await fail('upload_media',args,'COMFY_ENDPOINT_MISMATCH');
  await fail('upload_media',{sessionKey:'a'.repeat(32),filename:args.filename,mime:'image/png',data:args.base64,
    expectedComfyUrl:second.base},'MEDIA_UPLOAD_PIN_UNSUPPORTED');
  assert.equal(first.uploads.length,1);
  assert.equal(second.uploads.length,0);
  assert.equal((await call('upload_media',{...args,expectedComfyUrl:second.base})).comfyUrl,second.base);
  assert.equal(second.uploads.length,1);
});
