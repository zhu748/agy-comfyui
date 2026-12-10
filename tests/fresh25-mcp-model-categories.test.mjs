import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('..', import.meta.url));
test('live model category continuation returns only exact categories accepted by the follow-up tool', {timeout: 15000}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'agy25-model-categories-'));
  const client = new Client({ name: 'agy25-category-cursor', version: '1' });
  // A live category can use a slash in its registered key; the full key
  // is encoded as one route segment, not a request to traverse the device's file system.
  const types = ['addon/custom-models', 'checkpoints', '.', '..', 'sub/../bad', '\\bad',
    'bad\u0000path', 'x'.repeat(257), '扩散模型'];
  const requested = [];
  const server = createServer((req,res) => {
    requested.push([req.method, req.url]);
    const data = req.url === '/models' ? types : req.url === '/models/checkpoints' ? ['sub/model.safetensors'] :
      req.url === '/models/addon%2Fcustom-models' ? ['addon.safetensors'] :
      req.url === '/models/' + encodeURIComponent('扩散模型') ? ['准确模型.safetensors'] :
      req.url === '/system_stats' ? {system:{os:'test'},devices:[]} : null;
    res.writeHead(data === null ? 404 : 200, {'content-type':'application/json'});
    res.end(JSON.stringify(data));
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const device = 'http://127.0.0.1:' + server.address().port;
  t.after(async()=> {
    await client.close().catch(()=>{});
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(home,{recursive:true,force:true});
  });
  await client.connect(new StdioClientTransport({
    command:process.execPath,cwd:root,stderr:'ignore',
    args:[process.env.AGY_FRESH25_MCP_ENTRY ?? join(root,'dist/mcp-server.mjs')],
    env:{...process.env,HOME:home,USERPROFILE:home, AGY_COMFY_HOME:join(home,'legacy'),
      AGY_COMFYUI_DATA_DIR:join(home,'native'),AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1'},
  }));
  const call=async(name,args)=>{
    const r=await client.callTool({name:'comfyui_'+name,arguments:args});
    assert.ok(!r.isError,r.content[0]?.text);
    return r.structuredContent??JSON.parse(r.content[0].text);
  };
  await call('connect',{url:device,autoDetect:false});
  let offset=0,revision,omitted=0;
  const names=[];
  for (let i=0;i<types.length;i++) {
    const result = await call('list_models',{limit:1,offset,expectedComfyUrl:device,
      ...(revision?{expectedRevision:revision}:{})});
    revision = result.revision;
    assert.equal(result.total,types.length,'counts and offsets include omitted entries');
    names.push(...result.folders);
    omitted += result.omittedCount??0;
    if (result.nextOffset===undefined) break;
    assert.ok(result.nextOffset>offset,'cursor advances even past a page containing no actionable rows');
    offset=result.nextOffset;
  }
  assert.deepEqual(names,['addon/custom-models','checkpoints','扩散模型']);
  assert.equal(omitted,types.length-names.length);
  for(const [type,model] of [['addon/custom-models','addon.safetensors'],['checkpoints','sub/model.safetensors'],['扩散模型','准确模型.safetensors']]) {
    const response=await call('list_models',{type,expectedComfyUrl:device});
    assert.deepEqual(response.models,[model]);
  }
  const count = requested.length;
  const local = await client.callTool({name:'comfyui_list_models',
    arguments:{type:'addon/custom-models',fromDirectory:true}});
  assert.equal(local.isError,true);
  assert.equal(JSON.parse(local.content[0].text).code,'MODEL_CATALOG_DIRECTORY_TYPE_INVALID');
  assert.equal(requested.length,count);
  assert.ok(requested.every(([method]) => method==='GET'));
});
