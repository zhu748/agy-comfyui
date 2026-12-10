import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {descriptor, mock} from './scoped/engine/mock.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const graph = JSON.parse(await readFile(path.join(root, 'examples/01-local-smoke.api.json'), 'utf8'));
const objectInfo = {
  EmptyImage: {input:{required:{width:['INT'],height:['INT'],color:['INT'],batch_size:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage: {input:{required:{images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};

test('restored job output pages honor the advertised filters, cursor, and image budget', {timeout:30000}, async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'agy-r17-mcp-'));
  const device = await mock({objectInfo});
  const client = new Client({name:'restored-output-pages', version:'1'});
  t.after(async () => {
    await client.close().catch(() => {});
    await device.stop();
    await rm(temp, {recursive:true,force:true});
  });
  const env = {...process.env, AGY_COMFYUI_NATIVE_HOST:'', AGY_COMFYUI_PREFLIGHT:'1', AGY_COMFYUI_NO_POINTER:'1',
    AGY_COMFY_HOME:path.join(temp,'old'), AGY_COMFYUI_DATA_DIR:path.join(temp,'new')};
  const entry = process.env.AGY_MCP_OUTPUT_TEST_SOURCE === '1'
    ? ['--import','tsx',path.join(root,'src/mcp/server.ts')]
    : [path.join(process.env.AGY_BUNDLE_DIR ?? root,'dist/mcp-server.mjs')];
  await client.connect(new StdioClientTransport({command:process.execPath,args:entry,cwd:root,env,stderr:'pipe'}));
  const raw = (name,args={}) => client.callTool({name:'comfyui_'+name,arguments:args});
  const success = r => {assert.ok(!r.isError,r.content[0]?.text); return r.structuredContent ?? JSON.parse(r.content[0].text);};
  const call = async (name,args) => success(await raw(name,args));

  const {sessionKey} = await call('open_session');
  await call('connect',{sessionKey,url:device.base});
  const {workflow} = await call('import_workflow',{sessionKey,name:'gallery',graph});
  async function finish(key, names) {
    const {job} = await call('run_workflow',{sessionKey,workflowId:workflow.id,mode:'async',idempotencyKey:key});
    device.finish(job.promptId,{outputs:{2:{images:names.map(descriptor)}}});
    assert.equal((await call('wait_job',{sessionKey,jobId:job.id,timeoutMs:3000})).job.status,'succeeded');
    return job.id;
  }
  const jobId = await finish('paged-target',['selected-one.png','selected-two.png','unrelated.png']);
  await finish('exclude-other-job',['selected-other-job.png']);
  assert.equal((await raw('get_outputs',{jobId,includeImageBlocks:false})).isError,true,'UUID alone cannot open a legacy workspace');
  await call('restore_legacy',{sessionKey,confirm:true});

  const args = {jobId,kind:'image',search:'selected-',limit:1,includeImageBlocks:false};
  const views = () => device.requests.filter(line => line === 'GET /view').length;
  const first = success(await raw('get_outputs',args));
  assert.equal(first.total,2);
  assert.equal(first.returned,1);
  assert.equal(first.nextOffset,1);
  const second = await call('get_outputs',{...args,offset:first.nextOffset});
  assert.equal(second.total,2);
  assert.equal(second.returned,1);
  assert.equal(second.nextOffset,undefined);
  assert.deepEqual(new Set([...first.outputs,...second.outputs].map(o=>o.filename)),new Set(['selected-one.png','selected-two.png']));
  for(const page of [first,second]){
    assert.equal(page.outputs[0].jobId,jobId);
    assert.equal(page.outputs[0].outputId,page.assets[0].outputId);
  }
  const empty = await call('get_outputs',{...args,offset:99});
  assert.equal(empty.total,2);
  assert.deepEqual(empty.outputs,[]);
  assert.deepEqual((await call('get_outputs',{...args,kind:'audio'})).outputs,[]);
  assert.equal(views(),0,'metadata-only pages never request images');
  const inline = await raw('get_outputs',{...args,includeImageBlocks:true,offset:1});
  assert.equal(success(inline).outputs[0].filename,second.outputs[0].filename);
  assert.equal(inline.content.filter(b=>b.type==='image').length,1);
  assert.equal(views(),1,'inline bytes are fetched only for the selected page');

  const {outputId} = first.outputs[0];
  const prior = await call('watch_job',{sessionKey,jobId});
  assert.ok(prior.job.outputs.some(row=>row.id===outputId));
  const watching = call('watch_job',{sessionKey,jobId,after:prior.revision,serverInstanceId:prior.serverInstanceId,timeoutMs:25000});
  await call('forget_asset',{jobId,outputId,confirm:true});
  const changed = await Promise.race([
    watching,
    new Promise((_,reject)=>setTimeout(()=>reject(Error('job watch was not woken by the archive update')),3000).unref()),
  ]);
  assert.equal(changed.changed,true);
  assert.ok(changed.revision>prior.revision);
  assert.ok(!changed.job.outputs.some(row=>row.id===outputId));
  assert.deepEqual((await call('get_outputs',args)).outputs.map(o=>o.outputId),[second.outputs[0].outputId]);
  const direct = await call('get_outputs',{sessionKey,jobId,includeImage:false});
  assert.deepEqual(direct.outputs.map(o=>o.filename).sort(),[second.outputs[0].filename,'unrelated.png'].sort());
  assert.equal(direct.total,undefined,'explicit-key output retains its original wire format');
  assert.equal(device.posts.length,2,'no output read submits work');
});
