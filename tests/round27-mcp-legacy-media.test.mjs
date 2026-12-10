import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock,descriptor,PNG} from './scoped/engine/mock.mjs';
import {wholeLegacyMedia} from '../src/merged/legacy-media.ts';

const root=fileURLToPath(new URL('..',import.meta.url));
const graph=JSON.parse(await readFile(join(root,'examples/01-local-smoke.api.json'),'utf8'));
const objectInfo={
  EmptyImage:{input:{required:{width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage:{input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};

test('linked canonical media does not export unversioned ranges, while explicit legacy clients keep the original wire behavior', {timeout:20000}, async t=>{
  const home=await mkdtemp(join(tmpdir(),'agy-r27-legacy-media-'));
  const first=Buffer.alloc(420*1024,65), later=Buffer.alloc(first.length,66), ranges=[];
  const device=await mock({objectInfo,onView(req,res,url){
    if(url.searchParams.get('filename')!=='changing.png')return false;
    const m=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range??'');
    assert.ok(m);
    const start=+m[1], buf=start===0?first:later, end=Math.min(+m[2],buf.length-1);
    ranges.push({start,end});
    res.writeHead(206,{'content-range':`bytes ${start}-${end}/${buf.length}`,'content-length':end-start+1});
    res.end(buf.subarray(start,end+1));
    return true;
  }});
  const client=new Client({name:'r27-legacy-media',version:'1'});
  t.after(async()=>{await client.close().catch(()=>{});await device.stop();await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:80});});
  const entry=process.env.AGY_MCP_MEDIA_TEST_ENTRY??join(root,'dist/mcp-server.mjs');
  await client.connect(new StdioClientTransport({command:process.execPath,
    args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],cwd:root,stderr:'pipe',
    env:{...process.env,HOME:home,USERPROFILE:home,AGY_COMFYUI_NATIVE_HOST:'',AGY_COMFYUI_PREFLIGHT:'1',
      AGY_COMFYUI_NO_POINTER:'1',AGY_COMFY_HOME:join(home,'private'),AGY_COMFYUI_DATA_DIR:join(home,'native')},
  }));
  const raw=(name,args={},options)=>client.callTool({name:'comfyui_'+name,arguments:args,...(options?{_meta:options}:{})},undefined,{timeout:7000});
  const ok=async(name,args)=>{
    const r=await raw(name,args);
    assert.equal(!!r.isError,false,r.content[0]?.text);
    return r.structuredContent??JSON.parse(r.content[0].text);
  };
  const {tools}=await client.listTools();
  const publicTool=tools.find(t=>t.name==='comfyui_get_media');
  assert.ok(publicTool.inputSchema.properties.mediaRevision);
  assert.equal(publicTool.inputSchema.properties.sessionKey,undefined);

  const {sessionKey}=await ok('open_session');
  await ok('connect',{sessionKey,url:device.base});
  const {workflow}=await ok('import_workflow',{sessionKey,name:'Linked outputs',graph});
  await ok('restore_legacy',{sessionKey,confirm:true});
  const {job}=await ok('run_workflow',{workflowId:workflow.id,mode:'async'});
  device.finish(job.promptId,{outputs:{2:{images:[descriptor('changing.png'),descriptor('small.png')]}}});
  assert.equal((await ok('wait_job',{jobId:job.id,timeoutSec:3})).job.status,'completed');
  const {assets}=await ok('get_outputs',{jobId:job.id,includeImage:false});
  const exact=name=>({jobId:job.id,outputId:assets.find(a=>a.filename===name).outputId});

  const large=exact('changing.png'), small=exact('small.png');
  const refused=await raw('get_media',large);
  assert.equal(refused.isError,true);
  assert.deepEqual([refused.structuredContent.code,refused.structuredContent.total],['MEDIA_CONTINUATION_UNVERIFIED',first.length]);
  assert.equal(refused.structuredContent.data,undefined);
  assert.equal(refused.structuredContent.nextOffset,undefined);
  assert.deepEqual(ranges,[{start:0,end:384*1024-1}]);

  const resumed=await raw('get_media',{...large,offset:384*1024});
  assert.equal(resumed.isError,true);
  assert.equal(resumed.structuredContent.code,'MEDIA_CONTINUATION_UNVERIFIED');
  assert.equal(ranges.length,1,'reject before requesting a later representation');
  const ownerless=await raw('get_media',{...large,offset:1},{'antigravity.google/root_conversation_id':'another-view'});
  assert.equal(ownerless.isError,true);
  assert.equal(ownerless.structuredContent,undefined,'do not give an unlinked view media evidence');
  assert.equal(ranges.length,1);

  const complete=await ok('get_media',small);
  assert.deepEqual(Buffer.from(complete.data,'base64'),PNG);
  assert.equal(complete.offset,0);
  assert.equal(complete.nextOffset,undefined);
  assert.equal(complete.mediaRevision,undefined,'no fake revision minted for the old store');
  const explicit=await ok('get_media',{sessionKey,...large,limit:8});
  assert.equal(explicit.nextOffset,8);
  assert.deepEqual(Buffer.from(explicit.data,'base64'),first.subarray(0,8));
  const explicitNext=await ok('get_media',{sessionKey,...large,offset:explicit.nextOffset,limit:8});
  assert.deepEqual(Buffer.from(explicitNext.data,'base64'),later.subarray(8,16));
  assert.equal(device.posts.length,1);
});

test('legacy projection checks exact complete bytes and declared MIME; malformed replies contain no publishable bytes',()=>{
  const media={offset:0,total:3,filename:'out.png',mime:'image/png',data:'YWJj'};
  assert.deepEqual(wholeLegacyMedia(media,3),{kind:'complete',media});
  assert.deepEqual(wholeLegacyMedia({...media,total:10,nextOffset:3},3),{kind:'too_large',total:10,mime:'image/png'});
  for(const broken of [{offset:1},{nextOffset:3},{mime:'image/svg+xml'},{filename:'out.html'},{data:'YWJ\n'},{data:'YWJ='},{total:2}])
    assert.deepEqual(wholeLegacyMedia({...media,...broken},3),{kind:'invalid'});
});
