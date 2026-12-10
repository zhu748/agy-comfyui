import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inflateRawSync } from "node:zlib";
import { gatherPackageEntries, gitPackagePaths } from "../scripts/package-snapshot.mjs";
import { stageBundleChecksums } from "../src/config/bundle-checksums.ts";

const sha = value => createHash("sha256").update(value).digest("hex");
const inventory = files => files.map(([name, bytes]) => sha(bytes)+"  "+name+"\n").join("");
async function temp(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"agy-r25-snapshot-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:100}));
  return dir;
}

test("a repacked source release does not absorb local review notes or replace a listed directory with an unrelated file",async t=>{
  const root=await temp(t), subtree=path.join(root,"docs","reviews");
  const file=path.join(subtree,"review.md"), extra=path.join(subtree,"local-notes.txt");
  await fs.mkdir(subtree,{recursive:true});
  await fs.writeFile(file,"updated release report"); // known files can be edited deliberately
  await fs.writeFile(path.join(root,"SHA256SUMS.txt"),inventory([["docs/reviews/review.md","original report"]]));
  const allowed=await gitPackagePaths(root);
  await fs.writeFile(extra,"synthetic scratch note");
  await assert.rejects(gatherPackageEntries(root,"docs",new Map(),allowed),/Untracked release input.*local-notes/);
  await fs.unlink(extra);
  const snapshot=new Map();
  await gatherPackageEntries(root,"docs",snapshot,allowed);
  assert.deepEqual([...snapshot.keys()],["docs/reviews/review.md"]);
  assert.equal(inflateRawSync(snapshot.get("docs/reviews/review.md").blob).toString(),"updated release report");
  await fs.rename(subtree,path.join(root,"saved-reviews"));
  await fs.writeFile(subtree,"local file, not a release input");
  await assert.rejects(gatherPackageEntries(root,"docs",new Map(),allowed),/changed file type/);
});

test("self-referential or contradictory inventories fail before updating or collecting source content",async t=>{
  const root=await temp(t), stage=await temp(t);
  const before="previous install";
  await fs.writeFile(path.join(root,"plugin.json"),before);
  await fs.writeFile(path.join(stage,"plugin.json"),"candidate");
  for(const name of ["SHA256SUMS.txt","Sha256sums.Txt","plugin.json","plugin.json/subfile"]){
    const sums=inventory([["plugin.json", before],[name,"not an independent file"]]);
    await fs.writeFile(path.join(root,"SHA256SUMS.txt"),sums);
    await assert.rejects(gitPackagePaths(root),/checksum entry|Conflicting release paths/);
    assert.throws(()=>stageBundleChecksums(root,stage,["plugin.json"]),/无法核验/);
    assert.equal(await fs.readFile(path.join(root,"SHA256SUMS.txt"),"utf8"),sums);
    assert.equal(await fs.readFile(path.join(root,"plugin.json"),"utf8"),before);
    await assert.rejects(fs.access(path.join(stage,"SHA256SUMS.txt")),{code:"ENOENT"});
  }
});
