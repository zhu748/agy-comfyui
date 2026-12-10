import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {zipSync} from 'fflate';
import {fixture, jsonResult, manifest, published, manager, repo, run, serveArchive, sha, write} from './managed-update-fixture.mjs';

const configure=process.env.AGY_TEST_CONFIGURE || path.join(repo,'dist/scoped/configure.mjs');
for(const shape of ['inside', 'redirected', 'redirected-updates']){
  test('configure never writes its cache or stages into the plugin via '+shape,async t=>{
    const f=await fixture(t),root=f.plugin, external=path.join(f.root,'external');
    await write(root,'plugin.json',manifest);
    await write(root,'agy-comfyui.install-receipt.json','{}');
    await write(root,manager,'throw Error("active install must not be invoked");');
    const members=await fs.readdir(root);
    await fs.mkdir(external);
    let data;
    if(shape==='inside') data=path.join(root,'new','data');
    else {
      await fs.symlink(root,path.join(external,shape==='redirected'?'alias':'updates'),process.platform==='win32'?'junction':'dir');
      data=shape==='redirected'?path.join(external,'alias','new','data'):external;
    }
    Object.assign(f.env,{AGY_COMFYUI_PLUGIN_ROOT:root,AGY_COMFYUI_DATA_DIR:data,AGY_CLI:path.join(f.bin,'no-cli')});
    const entries=await Promise.all(published.map(async rel=>[rel,await fs.readFile(path.join(repo,rel))]));
    const req=await serveArchive(t,zipSync(Object.fromEntries(entries)),f.env);
    const cmd=(...args)=>run(process.execPath,[configure,...args],f.opts);
    const result=await jsonResult(cmd('--check-update'));
    assert.equal(result.updateAvailable,true);
    assert.deepEqual((await fs.readdir(root)).sort(),members.sort());
    const before=req.length;
    await assert.rejects(cmd('--update','--expected-commit',sha),e=>e.code===1 && /数据目录.*安装目录/.test(e.stderr));
    assert.equal(req.length,before,'refuse before fetching or creating a transaction');
    assert.deepEqual((await fs.readdir(root)).sort(),members.sort());
    // A normal external data root still records the check; its mere parent
    // may also contain the installation, so ancestry in reverse isn't banned.
    f.env.AGY_COMFYUI_DATA_DIR=f.root;
    await cmd('--check-update');
    assert.equal(JSON.parse(await fs.readFile(path.join(f.root,'update-state.json'),'utf8')).pluginRoot,root);
  });
}
