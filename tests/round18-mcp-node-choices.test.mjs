import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {mock} from './scoped/engine/mock.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const exactPath = ['format','mp4','codec'];

test('MCP choice continuation pins list order, exact dynamic branch, search and device selection', {timeout:20000}, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(),'agy-r18-choice-'));
  const values = ['av1','h264','h265','last'];
  const otherValues = [...values];
  const objectInfo = {
    Video: {input:{required:{format:['COMFY_DYNAMICCOMBO_V3',{options:[
      {key:'mp4',inputs:{required:{codec:[values]}}},
      {key:'mkv',inputs:{required:{codec:[otherValues]}}},
    ]}]}}},
  };
  objectInfo.Other = structuredClone(objectInfo.Video);
  const firstBackend = await mock({objectInfo});
  const secondBackend = await mock({objectInfo});
  const client = new Client({name:'choice-catalog-continuation',version:'1'});
  t.after(async () => {
    await client.close().catch(() => {});
    await Promise.all([firstBackend.stop(),secondBackend.stop()]);
    await rm(home,{recursive:true,force:true});
  });
  const entry = process.env.AGY_MCP_CHOICE_TEST_ENTRY ?? path.join(root,'dist/mcp-server.mjs');
  await client.connect(new StdioClientTransport({
    command:process.execPath,
    args:entry.endsWith('.ts')?['--import','tsx',entry]:[entry],
    cwd:root, stderr:'pipe',
    env:{...process.env,AGY_COMFY_HOME:path.join(home,'legacy'),AGY_COMFYUI_DATA_DIR:path.join(home,'active'),
      AGY_COMFYUI_PREFLIGHT:'1',AGY_COMFYUI_NO_POINTER:'1',AGY_COMFYUI_NATIVE_HOST:''},
  }));
  assert.ok((await client.listTools()).tools.find(t=>t.name==='comfyui_list_nodes')
    .inputSchema.properties.choicePage.properties.expectedRevision);
  const call = (name,args) => client.callTool({name:'comfyui_'+name,arguments:args});
  const data = r => r.structuredContent ?? JSON.parse(r.content[0]?.text);
  async function connect(url){
    const r=await call('connect',{url});
    assert.ok(!r.isError,r.content[0]?.text);
    assert.equal(data(r).url,url);
  }
  const query = (extra={},nodeType='Video') => call('list_nodes',{nodeType,choicePage:{path:exactPath,limit:2,...extra}});
  const success = r => {assert.ok(!r.isError,r.content[0]?.text);return data(r).choicePage;};
  const stale = r => {
    assert.equal(r.isError,true);
    assert.equal(data(r).code,'NODE_CHOICES_CHANGED');
    assert.equal(data(r).choicePage,undefined);
  };

  await connect(firstBackend.base);
  const page = success(await query());
  assert.deepEqual(page.items,['av1','h264']);
  assert.match(page.revision,/^[a-f0-9]{64}$/);
  assert.equal(page.nextOffset,2);
  const continuation = {offset:page.nextOffset,expectedRevision:page.revision};
  assert.deepEqual(success(await query(continuation)).items,['h265','last']);
  stale(await query({...continuation,path:['format','mkv','codec']}));
  stale(await query({...continuation,search:'h'}));
  stale(await query(continuation,'Other'));

  otherValues[2]='unrelated';
  assert.equal(success(await query(continuation)).revision,page.revision,'unrelated branch does not change the page');
  [values[2],values[3]]=[values[3],values[2]];
  stale(await query(continuation));
  const fresh=success(await query());
  assert.deepEqual(success(await query({offset:fresh.nextOffset,expectedRevision:fresh.revision})).items,['last','h265']);
  assert.deepEqual(success(await query({offset:2})).items,['last','h265'],'old unpinned calls remain usable');

  await connect(secondBackend.base);
  stale(await query({offset:2,expectedRevision:fresh.revision}));
  const second=success(await query());
  delete objectInfo.Video;
  stale(await query({offset:2,expectedRevision:second.revision}));
  assert.equal(data(await query()).code,'NODE_NOT_FOUND');
  for(const device of [firstBackend,secondBackend]){
    assert.equal(device.posts.length,0,'discovery never submits a prompt');
    assert.ok(device.requests.some(r=>r==='GET /object_info/Video'));
  }
});
