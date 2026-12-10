import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {verifyPayloadSnapshot} from '../scripts/verify/payload-snapshot.mjs';

for (const indexed of [false,true]) test('release verifier checks product identity and checkout bytes ('+(indexed?'Git':'raw tree')+')', async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'agy-verify-products-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const shape={common:['dist'],sourceOnly:['src']};
  const install={'dist/server.mjs':Buffer.from('runtime')};
  const source={...install,'src/server.ts':Buffer.from('source')};
  for(const [name,bytes] of Object.entries(source)){
    await fs.mkdir(path.dirname(path.join(root,name)),{recursive:true});
    await fs.writeFile(path.join(root,name),bytes);
  }
  if(indexed){
    execFileSync('git',['init','-q'],{cwd:root});
    execFileSync('git',['add','dist','src'],{cwd:root});
  }
  await verifyPayloadSnapshot(root,install,source,shape);
  await assert.rejects(verifyPayloadSnapshot(root,install,install,shape),/source ZIP missing.*src\/server.ts/);
  await assert.rejects(verifyPayloadSnapshot(root,source,source,shape),/install ZIP contains an undeclared.*src\/server.ts/);
  await assert.rejects(verifyPayloadSnapshot(root,install,{...source,'src/local.tmp':Buffer.from('extra')},shape),/source ZIP contains an undeclared/);
  await fs.writeFile(path.join(root,'dist/server.mjs'),'updated runtime');
  await assert.rejects(verifyPayloadSnapshot(root,install,source,shape),/differs from current build input: dist\/server.mjs/);
});
