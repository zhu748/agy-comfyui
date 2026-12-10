import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { zipSync } from 'fflate';
import { fixture, manager, manifest, published, receipt, repo, serveArchive, sha, update, write } from './managed-update-fixture.mjs';

const sha256 = b => createHash('sha256').update(b).digest('hex');
const candidate = async () => Object.fromEntries(await Promise.all(published.map(async k=>[k,await fs.readFile(path.join(repo,k))])));

test('configure refuses missing, inventoried runtime components before a portable update changes any installed bytes',async t=>{
  for(const [omitted, local] of [['rules/AGENTS.md',false],['Install.ps1',false],['sidecars/comfyui-watcher/sidecar.json',true]]){
    const f=await fixture(t), root=path.join(f.root,'portable'), files=await candidate();
    const current=Object.fromEntries(Object.entries(files).filter(([name])=>!['package.json','src/mcp/server.ts','scripts/build.mjs'].includes(name)));
    for(const [rel,data] of Object.entries(current)) if(!local || rel!==omitted) await write(root,rel,data);
    const sums=Object.entries(current).map(([p,b])=>sha256(b)+'  '+p+'\n').join('');
    await write(root,'SHA256SUMS.txt',sums);
    if(!local) delete files[omitted];
    await serveArchive(t,zipSync(files),f.env);
    Object.assign(f.env,{AGY_COMFYUI_PLUGIN_ROOT:root,AGY_COMFYUI_DATA_DIR:path.join(f.root,'data')});
    await assert.rejects(update(f.opts),e=>e.code===1 && (e.stderr.includes(omitted)||e.stderr.includes(omitted.split('/')[0])));
    assert.deepEqual(await fs.readFile(path.join(root,'plugin.json')),manifest);
    assert.equal(await fs.readFile(path.join(root,'SHA256SUMS.txt'),'utf8'),sums);
    await assert.rejects(fs.access(path.join(root,'dist/build-origin.json')),{code:'ENOENT'});
  }
});
test('manual managed handoff does not instruct removal before validation or when a manager is absent',async t=>{
  for(const missing of [false,true]){
    const f=await fixture(t), files=await candidate();
    await write(f.plugin,'plugin.json',manifest);
    await write(f.plugin,receipt,'{}');
    await write(f.plugin,manager,'throw Error("must not invoke active manager");');
    if(missing) delete files[manager];
    await serveArchive(t,zipSync(files),f.env);
    Object.assign(f.env,{AGY_COMFYUI_PLUGIN_ROOT:f.plugin,AGY_COMFYUI_DATA_DIR:path.join(f.root,'data'),AGY_CLI:path.join(f.bin,'absent')});
    if(missing) await assert.rejects(update(f.opts),e=>e.code===1 && /manage\.mjs/.test(e.stderr));
    else {
      const result=await update(f.opts);
      assert.equal(result.updated,false);
      assert.match(result.manualCommands[0],/manage\.mjs.* validate\b/);
      assert.ok(result.manualCommands.some(cmd=>cmd.includes('--update') && cmd.includes(sha)));
      assert.ok(!result.manualCommands.some(cmd=>/\s(?:uninstall|install)\b/.test(cmd)));
    }
    assert.equal(await fs.readFile(path.join(f.plugin,receipt),'utf8'),'{}');
  }
});
