// Run only the two previously released MCP servers, after matching the pinned install hashes.
// No network, user settings or real ComfyUI required. The four historical ZIPs are not shipped.
// Usage: node scripts/verify/prior-releases.mjs DIR_WITH_ORIGINAL_ZIPS
import {readFile,mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';import os from 'node:os';import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';import {unzipSync} from 'fflate';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
if(process.argv.length!==3)throw Error('Provide the folder containing both original install/source ZIP pairs.');
const known={
 '0.1.0':['1f8f4c3f4331dd236061ab621c8852f5e8e7e5def8a4709d05a1be28ac8d088b','b99acda35c80d1573e5c92ecee526549909dc65b6eb4a6bd4465ff6549486035'],
 '0.1.1':['5aa1ae8b0d0e36b035dd01ee08f8a4395d98f462d25d6b78d802a3d20ce50c91','c44ba68ee4fd4ad4dfc5426bfeeee97ba1a3539bcf704f86312de99b1e8e246e']
};
const hash=b=>createHash('sha256').update(b).digest('hex');
const dir=path.resolve(process.argv[2]),tmp=await mkdtemp(path.join(os.tmpdir(),'agy-prior-proof-'));
const snapshots={},inventories={},sourceMaps=[];
try{for(const [version,checks] of Object.entries(known)){
 const base='agy-comfyui-'+version;
 const blobs=await Promise.all(['.zip','-source.zip'].map(ext=>readFile(path.join(dir,base+ext))));
 assert.deepEqual(blobs.map(hash),checks,'historical release SHA-256 mismatch');const [install,src]=blobs.map(b=>unzipSync(b));
 const source=new Map(Object.entries(src).map(([n,b])=>[n,hash(b)]));sourceMaps.push(source);
 const matching=Object.keys(install).filter(n=>n!=='SHA256SUMS.txt');
 for(const n of matching)assert.equal(source.get(n),hash(install[n]),n);
 const files=path.join(tmp,version),home=path.join(tmp,'profile-'+version);
 await mkdir(files);await mkdir(home);
 for(const [n,b] of Object.entries(install)){assert.ok(!n.split(/[\\/]/).includes('..')&&!path.isAbsolute(n));const dest=path.join(files,n);await mkdir(path.dirname(dest),{recursive:true});await writeFile(dest,b);}
 const c=new Client({name:'prior-archive-audit',version:'1'});try{
 await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(files,'dist/server.mjs')],stderr:'pipe',env:{PATH:process.env.PATH,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'data')}}));
 assert.equal(c.getServerVersion().version,version);const names=(await c.listTools()).tools.map(t=>t.name).sort();
 snapshots[version]={installSha256:checks[0],sourceSha256:checks[1],sourceEntries:source.size,installEntries:Object.keys(install).length,matchingInstallPayloadsInSource:matching.length,publicToolCount:names.length,toolNames:names,resources:(await c.listResources()).resources.map(r=>r.uri).sort()};
 inventories[version]=names;
 }finally{await c.close();}
}
const [a,b]=sourceMaps;
const dif={added:[...b.keys()].filter(n=>!a.has(n)).length,removed:[...a.keys()].filter(n=>!b.has(n)).length,changed:[...a].filter(([n,h])=>b.has(n)&&b.get(n)!==h).length,
 toolsAdded:inventories['0.1.1'].filter(n=>!inventories['0.1.0'].includes(n)),toolsRemoved:inventories['0.1.0'].filter(n=>!inventories['0.1.1'].includes(n))};
console.log(JSON.stringify({original:snapshots,sourceAndPublicCatalogDelta:dif},null,2));
}finally{await rm(tmp,{recursive:true,force:true});}
