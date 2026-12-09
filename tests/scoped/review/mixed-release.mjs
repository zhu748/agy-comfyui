// Usage: node tests/review/mixed-release.mjs <old-extracted-zip> <new-extracted-zip>
// Both real servers run only against fresh, isolated data. No Comfy process is needed.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
const [oldPath,newPath]=process.argv.slice(2).map(s=>path.resolve(s));
if(!oldPath||!newPath)throw Error('Provide separately extracted old and new release directories.');
const version=async p=>JSON.parse(await readFile(path.join(p,'plugin.json'),'utf8')).version;
const versions=[await version(oldPath),await version(newPath)];assert.notEqual(versions[0],versions[1]);
async function check(ownerDir,peerDir,ownerVersion,peerVersion) {
  const home=await mkdtemp(path.join(os.tmpdir(),'agy-mixed-release-')),clients=[];
  const safe=Object.fromEntries(['PATH','Path','SystemRoot','ComSpec','TMP','TEMP','TMPDIR'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  const env={...safe,HOME:home,USERPROFILE:home,AGY_COMFY_HOME:path.join(home,'data')};
  async function start(dir,reported) {
    const c=new Client({name:'mixed-coordinator-check',version:'1'}); clients.push(c);
    await c.connect(new StdioClientTransport({command:process.execPath,args:[path.join(dir,'dist',dir===oldPath?'server.mjs':'mcp-server.mjs')],env,stderr:'pipe'}));
    assert.equal(c.getServerVersion().version,reported,'handshake identity should match the distribution');
    return c;
  }
  const call=(c,kind,args={})=>c.callTool({name:'comfyui_'+kind,arguments:args},undefined,{timeout:6000});
  try {
    const owner=await start(ownerDir,ownerVersion);const issued=await call(owner,'open_session');
    assert.notEqual(issued.isError,true);const sessionKey=issued.structuredContent.sessionKey;
    const peer=await start(peerDir,peerVersion);
    for(const [kind,params] of [['get_settings',{sessionKey}],['open_session',{}]]) {
      const r=await call(peer,kind,params);assert.equal(r.isError,true,peerVersion+' should fail CLOSED while '+ownerVersion+' owns this store');assert.equal(r.structuredContent,undefined);
    }
    // Failed cross-version operations must not create an empty extra workspace or invalidate the incumbent.
    assert.equal((await readdir(path.join(env.AGY_COMFY_HOME,'studios'))).length,1);
    assert.notEqual((await call(owner,'get_settings',{sessionKey})).isError,true);
    await owner.close();assert.notEqual((await call(peer,'get_settings',{sessionKey})).isError,true,'after the incumbent exits, the peer can elect a new coordinator');
    return {owner:ownerVersion,peer:peerVersion,blockedMixedRead:true,blockedMixedCreate:true,extraStudios:0,handover:true};
  } finally {
    await Promise.allSettled(clients.map(c=>c.close()));await rm(home,{recursive:true,force:true});
  }
}
console.log(JSON.stringify({checks:[await check(oldPath,newPath,...versions),await check(newPath,oldPath,versions[1],versions[0])]}));
