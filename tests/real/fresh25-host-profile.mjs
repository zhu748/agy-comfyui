// Disposable official CLI install, no Dot/AGY chat, no remote update host.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fixture, jsonResult, published, repo, run, serveArchive, sha, write } from '../managed-update-fixture.mjs';

test('official direct install is discoverable but is not owned by the portable updater', async t=>{
  const cli=process.env.AGY_TEST_CLI;
  assert.ok(cli && path.isAbsolute(cli),'set AGY_TEST_CLI to the official executable');
  const f=await fixture(t), source=path.join(f.root,'direct'), runtime=process.env.AGY_BUNDLE_DIR || repo;
  for(const rel of published.filter(k=>!['src/mcp/server.ts','package.json','scripts/build.mjs'].includes(k))) {
    await write(source,rel,await fs.readFile(path.join(runtime,rel)));
  }
  const invoke=(...args)=>run(cli,args,f.opts);
  const list=()=>jsonResult(invoke('plugin','list','--json'));
  assert.deepEqual(await list(),[]);
  await invoke('plugin','install',source);
  try {
    const [p,...other]=await list();
    assert.equal(other.length,0);assert.equal(p.name,'agy-comfyui');assert.deepEqual(p.mcpServers,['comfyui']);
    assert.equal(await fs.realpath(p.path),await fs.realpath(f.plugin));
    await assert.rejects(fs.access(path.join(f.plugin,'agy-comfyui.install-receipt.json')),{code:'ENOENT'});
    Object.assign(f.env,{AGY_COMFYUI_DATA_DIR:path.join(f.root,'data')});
    const requests=await serveArchive(t,Buffer.from('must never be downloaded'),f.env);
    const script=path.join(f.plugin,'dist/scoped/configure.mjs'),orig=await fs.readFile(script);
    const check=await jsonResult(run(process.execPath,[script,'--check-update'],f.opts));
    assert.equal(check.installMode,'host-profile');assert.equal(check.updateAvailable,true);
    const count=requests.length;
    await assert.rejects(run(process.execPath,[script,'--update','--expected-commit',sha],f.opts),e=>/宿主.*收据/.test(e.stderr));
    assert.equal(requests.length,count);assert.deepEqual(await fs.readFile(script),orig);assert.deepEqual(await list(),[p]);
  } finally { await invoke('plugin','uninstall','agy-comfyui'); }
  assert.deepEqual(await list(),[]);
});
