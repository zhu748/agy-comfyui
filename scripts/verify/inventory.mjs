// Inspect the actual unpacked package as an MCP client, without contacting a real ComfyUI or writing a user profile.
import {mkdtemp,readFile,rm} from 'node:fs/promises';import path from 'node:path';import os from 'node:os';import {fileURLToPath} from 'node:url';import {createHash} from 'node:crypto';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
const root=path.resolve(process.argv[2] || fileURLToPath(new URL('../../',import.meta.url)));
const cfg=JSON.parse(await readFile(path.join(root,'mcp_config.json'),'utf8'));
if(Object.keys(cfg.mcpServers).length!==1)throw Error('Expected one MCP server');
const def=Object.values(cfg.mcpServers)[0],tmp=await mkdtemp(path.join(os.tmpdir(),'agy-inventory-')),client=new Client({name:'release-inspector',version:'1'});
try{
 await client.connect(new StdioClientTransport({command:process.execPath,args:def.args.map(s=>s.replace('${PLUGIN_ROOT}',root)),env:{PATH:process.env.PATH,HOME:tmp,USERPROFILE:tmp,AGY_COMFY_HOME:path.join(tmp,'prior'),AGY_COMFYUI_PLUGIN_DATA:path.join(tmp,'device'),AGY_COMFYUI_PREFLIGHT:'1'},stderr:'pipe'}));
 const {tools}=await client.listTools(), {resources}=await client.listResources();const entries=[];
 for(const t of tools)for(const e of t._meta?.['com.google.antigravity/ui']?.entrypoints??[])entries.push({tool:t.name,type:e.type,resource:t._meta?.ui?.resourceUri});
 const out=[];for(const r of resources){const c=await client.readResource({uri:r.uri});const b=Buffer.from(c.contents[0].text);out.push({uri:r.uri,mime:r.mimeType,bytes:b.length,sha256:createHash('sha256').update(b).digest('hex')});}
 if(resources.length!==2 || !out.some(r=>r.uri==='ui://agy-comfyui/studio.html') || !entries.some(e=>e.type==='global')||!entries.some(e=>e.type==='aux_pane')||new Set(entries.map(e=>e.resource)).size!==1)throw Error('Unexpected Studio entrypoints/resources '+JSON.stringify(entries));
 if(tools.some(t=>/^comfyui_session_|^comfyui_(copy_workflow|open_session|side_panel|studio)$/.test(t.name)))throw Error('Duplicate or old workspace catalog advertised');
 console.log(JSON.stringify({server:client.getServerVersion(),normalToolCount:tools.length,tools:tools.map(t=>t.name).sort(),resources:out,entrypoints:entries},null,2));
}finally{await client.close().catch(()=>{});await rm(tmp,{recursive:true,force:true});}
