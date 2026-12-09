import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { gatherPackageEntries } from '../scripts/package-snapshot.mjs';

test('source augmentation preserves the exact compressed runtime entries already packaged',async t=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'agy-package-snapshot-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dir=path.join(root,'scripts');await fs.mkdir(dir);
  const file=path.join(dir,'common');await fs.writeFile(file,'123456789');
  const entries=new Map();await gatherPackageEntries(root,'scripts/common',entries);
  const first=entries.get('scripts/common');assert.equal(first.size,9);assert.equal(first.c,0xcbf43926);
  await fs.writeFile(file,'changed between the two packages');await fs.writeFile(path.join(dir,'source-only'),'extra');
  await gatherPackageEntries(root,'scripts',entries);
  assert.strictEqual(entries.get('scripts/common'),first);
  assert.equal(first.hash,createHash('sha256').update('123456789').digest('hex'));
  assert.equal(inflateRawSync(first.blob).toString(),'123456789');
  assert.equal(inflateRawSync(entries.get('scripts/source-only').blob).toString(),'extra');
});
