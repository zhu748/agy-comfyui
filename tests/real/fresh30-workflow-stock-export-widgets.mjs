import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Minimal executable fields captured with graphToPrompt() in stock
// ComfyUI 0.48.0 / Frontend 1.61.13. Keep the real legacy codec shadow.
export function videoCanvas() {
  const values = ['fresh30/browser','mp4','h264','re-encode',22,'auto'];
  const names = ['filename_prefix','format','format.codec','format.codec.encoding','format.codec.encoding.crf','codec'];
  return {
    version: 1, nodes: [
      { id: 1, type: 'EmptyImage', widgets_values: [64, 48, 3, 0x3366aa] },
      { id: 2, type: 'CreateVideo', widgets_values: [4,'auto','sRGB','auto','none'],
        inputs: [{ name:'images', type:'IMAGE', link:1 }] },
      { id: 3, type: 'SaveVideo', widgets_values: values,
        widgets_values_named: Object.fromEntries(values.map((value,i)=>[names[i],value])),
        inputs: [{ name:'video', type:'VIDEO', link:2 }], outputs: [{ name:'video', type:'VIDEO', links:null }] },
    ],
    links: [[1,1,0,2,0,'IMAGE'],[2,2,0,3,0,'VIDEO']],
  };
}

export function audioCanvas(format, quality) {
  const widgets_values=['audio/ComfyUI',format,...(quality === undefined ? [] : [quality])];
  const names=['filename_prefix','format','format.quality'];
  return {
    version: 1, nodes: [
      { id: 1, type: 'EmptyAudio', widgets_values: [1,16000,1] },
      { id: 2, type: 'SaveAudioAdvanced',
        widgets_values, widgets_values_named:Object.fromEntries(widgets_values.map((value,i)=>[names[i],value])),
        inputs: [{ name:'audio', type:'AUDIO', link:1 }], outputs: [{ name:'audio', type:'AUDIO', links:null }] },
    ],
    links: [[1,1,0,2,0,'AUDIO']],
  };
}

async function exercise(url, bundle) {
  const home=await mkdtemp(join(tmpdir(),'agy-fresh30-stock-export-'));
  const client=new Client({name:'fresh30-stock-export',version:'1'});
  const get=async route => {
    const response=await fetch(new URL(route,url),{redirect:'error',signal:AbortSignal.timeout(10000)});
    assert.equal(response.ok,true,route+' HTTP '+response.status);
    return response;
  };
  const json=async route=>(await get(route)).json();
  try {
    const stats=await json('/system_stats');
    assert.ok(stats.devices.some(device=>device.type==='cpu'));
    const before=Object.keys(await json('/history')).sort();
    await client.connect(new StdioClientTransport({command:process.execPath,cwd:bundle,args:[join(bundle,'dist/mcp-server.mjs')],
      env:{...process.env, HOME:home, USERPROFILE:home, AGY_COMFY_HOME:join(home,'native'),
        AGY_COMFYUI_DATA_DIR:join(home,'scoped'), AGY_COMFYUI_NATIVE_HOST:'1', AGY_COMFYUI_NO_POINTER:'1', AGY_COMFYUI_PREFLIGHT:'1'}}));
    const call=async(name,args)=>{
      const r=await client.callTool({name:'comfyui_'+name,arguments:args,
        _meta:{'antigravity.google/root_conversation_id':'fresh30-stock-export'}},undefined,{timeout:30000});
      assert.equal(Boolean(r.isError),false,name+': '+r.content[0]?.text);
      return r.structuredContent??JSON.parse(r.content[0].text);
    };
    const plans=[
      {canvas:videoCanvas(), id:'3', output:'images', ext:'.mp4', field:'format.codec.encoding.crf', value:22},
      {canvas:audioCanvas('mp3','320k'), id:'2', output:'audio', ext:'.mp3', field:'format.quality', value:'320k'},
    ];
    for (const item of plans) {
      const imported=await call('import_workflow',{name:'Stock '+item.ext,workflowJson:item.canvas,autoValidate:false});
      item.pin={workflowId:imported.workflow.id,expectedWorkflowUpdatedAt:imported.workflow.updatedAt,expectedComfyUrl:url};
      const saved=await call('get_workflow',{workflowId:imported.workflow.id,includePromptGraph:true});
      assert.equal(saved.apiPrompt[item.id].inputs[item.field],item.value);
      item.saved=saved.apiPrompt;
    }
    await call('connect',{url,autoDetect:false});
    for (const item of plans) {
      const connected=await call('import_workflow',{name:'Connected stock '+item.ext,workflowJson:item.canvas,autoValidate:true});
      const oracle=await call('get_workflow',{workflowId:connected.workflow.id,includePromptGraph:true});
      assert.deepEqual(oracle.apiPrompt,item.saved,'offline import and the live schema must agree');
      const validated=await call('validate_workflow',{...item.pin,includePlan:true});
      assert.equal(validated.valid,true,JSON.stringify(validated));
    }
    assert.deepEqual(Object.keys(await json('/history')).sort(),before);
    const promptIds=[];
    for (const item of plans) {
      const run=await call('run_workflow',{...item.pin,mode:'async',idempotencyKey:'fresh30-stock-'+item.ext.slice(1)});
      const done=await call('wait_job',{jobId:run.job.id,timeoutSec:20});
      assert.equal(done.job.status,'completed',JSON.stringify(done));
      const entry=(await json('/history'))[run.job.promptId];
      assert.equal(entry.prompt[2][item.id].inputs[item.field],item.value);
      const media=Object.values(entry.outputs[item.id]).flat().find(row=>row?.filename?.endsWith(item.ext));
      assert.ok(media,JSON.stringify(entry.outputs[item.id]));
      const bytes=Buffer.from(await (await get('/view?'+new URLSearchParams(media))).arrayBuffer());
      if (item.ext==='.mp4') assert.equal(bytes.subarray(4,8).toString(),'ftyp');
      else assert.ok(bytes.subarray(0,3).toString()==='ID3'||(bytes[0]===0xff&&(bytes[1]&0xe0)===0xe0));
      promptIds.push(run.job.promptId);
    }
    assert.deepEqual(Object.keys(await json('/history')).sort(),[...before,...promptIds].sort());
    console.log(JSON.stringify({comfy:stats.system.comfyui_version,frontend:stats.system.required_frontend_version,
      offlineImports:2,connectedImports:2,readOnlyBeforeSubmit:true,realOutputs:['MP4','MP3'],exactActiveWidgets:true}));
  } finally {
    await client.close().catch(()=>{});
    await rm(home,{recursive:true,force:true,maxRetries:4,retryDelay:100});
  }
}

const root=fileURLToPath(new URL('../../',import.meta.url));
if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const endpoint=new URL(process.argv[2]);
  assert.equal(endpoint.href,'http://127.0.0.1:'+endpoint.port+'/');
  await exercise(endpoint.origin,resolve(process.argv[3]??root));
}
