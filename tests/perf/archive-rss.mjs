// Optional Linux-only process benchmark; not a GPU, media codec, or Desktop test.
// Usage from a source checkout: node tests/perf/archive-rss.mjs [bundle-root] [MiB/file] [repeats]
// Every repetition starts a fresh stdio MCP server, isolated state and loopback fixture.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { descriptor, mock } from '../scoped/engine/mock.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const bundle = resolve(process.argv[2] || root);
const mib = Number(process.argv[3] || 32);
const repeats = Number(process.argv[4] || 3);
assert.equal(process.platform, 'linux', 'kernel VmHWM is read via /proc');
assert.ok(Number.isInteger(mib) && mib > 0 && mib <= 128, 'MiB/file must be 1..128');
assert.ok(Number.isInteger(repeats) && repeats > 0 && repeats <= 12, 'repeats must be 1..12');
const graph = JSON.parse(await readFile(join(root, 'examples/01-local-smoke.api.json'), 'utf8'));
const objectInfo = {
  EmptyImage: {input: {required: {width:['INT'],height:['INT'],batch_size:['INT'],color:['INT']}},output:['IMAGE'],python_module:'nodes'},
  SaveImage: {input: {required: {images:['IMAGE'],filename_prefix:['STRING']}},output:[],output_node:true,python_module:'nodes'},
};
const count = 4, runs = [];
async function memory(pid) {
  const s = await readFile('/proc/'+pid+'/status', 'utf8');
  const field = name => Number(s.match(new RegExp('^'+name+':\\s+(\\d+)','m'))?.[1]) / 1024;
  return {rss:field('VmRSS'), highWater:field('VmHWM')};
}
async function sha(file) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}
for (let n=0; n<repeats; n++) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-archive-rss-'));
  const dev = await mock({objectInfo});
  const c = new Client({name:'bench-local-archive',version:'1'});
  const tr = new StdioClientTransport({command:process.execPath,args:[join(bundle,'dist/mcp-server.mjs')],
    stderr:'pipe', env:{...process.env, HOME:dir, USERPROFILE:dir, AGY_COMFYUI_PREFLIGHT:'1',
    AGY_COMFYUI_NO_POINTER:'1',AGY_COMFY_HOME:join(dir,'legacy'),AGY_COMFYUI_DATA_DIR:join(dir,'native')}});
  try {
    await c.connect(tr);
    const call = async (name,args) => {
      const r = await c.callTool({name:'comfyui_'+name,arguments:args},undefined,{timeout:150000});
      assert.ok(!r.isError, r.content[0]?.text);
      return r.structuredContent ?? JSON.parse(r.content[0].text);
    };
    await call('connect',{url:dev.base,autoDetect:false});
    const {job} = await call('run_workflow',{workflowJson:graph,mode:'async',idempotencyKey:'fixture'});
    const targets = [], expected = new Map();
    for (let i=0; i<count; i++) {
      const name = 'large-'+i+'.mp4', bytes = Buffer.alloc(mib*1024*1024,i+1);
      expected.set(name,createHash('sha256').update(bytes).digest('hex'));
      targets.push(descriptor(name));
      dev.media.set(name,bytes);
    }
    const before = await memory(tr.pid);
    const start = performance.now();
    dev.finish(job.promptId,{outputs:{2:{videos:targets}}});
    await call('wait_job',{jobId:job.id,timeoutSec:120});
    const elapsedMs = Math.round(performance.now()-start);
    const {outputs} = await call('get_outputs',{jobId:job.id,includeImage:false});
    assert.equal(outputs.length,count);
    const after = await memory(tr.pid);
    for (const o of outputs) {
      const local = await call('output_path',{jobId:job.id,outputId:o.id});
      assert.equal((await stat(local.path)).size,mib*1024*1024);
      assert.equal(await sha(local.path),expected.get(o.filename));
    }
    assert.equal(dev.posts.length,1);
    runs.push({beforeRssMiB:before.rss, beforePeakMiB:before.highWater,peakMiB:after.highWater,elapsedMs,
      views:dev.requests.filter(x=>x==='GET /view').length,verifiedFiles:count});
  } finally {
    await c.close().catch(()=>{});
    await dev.stop();
    await rm(dir,{recursive:true,force:true});
  }
}
const median = a => {const s=[...a].sort((a,b)=>a-b),i=Math.floor(s.length/2);return s.length%2?s[i]:(s[i-1]+s[i])/2;};
console.log(JSON.stringify({node:process.version,platform:process.platform,files:count,mibPerFile:mib,
  dataMiB:count*mib,medianPeakMiB:median(runs.map(x=>x.peakMiB)),medianElapsedMs:median(runs.map(x=>x.elapsedMs)),runs},null,2));
