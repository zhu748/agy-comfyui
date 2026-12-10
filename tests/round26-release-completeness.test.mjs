import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gatherPackageEntries, gitPackagePaths } from "../scripts/package-snapshot.mjs";

for (const source of ["git", "source ZIP"]) test(source+": a missing indexed subtree cannot silently disappear from a release",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"agy-release-complete-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:3,retryDelay:80}));
  const names=["examples/one.json","examples/audio/two.json","unrelated/source.txt"];
  for(const n of names){
    const dest=path.join(root,n);
    await fs.mkdir(path.dirname(dest),{recursive:true}); await fs.writeFile(dest,"{}");
  }
  const git=(...args)=>execFileSync("git",["-C",root,...args],{stdio:"pipe"});
  if(source==="git"){git("init","-q");git("add","examples","unrelated");}
  else await fs.writeFile(path.join(root,"SHA256SUMS.txt"),names.map(n=>"0".repeat(64)+"  "+n+"\n").join(""));
  const allowed=await gitPackagePaths(root);
  // Membership is enforced only below the requested package root.
  await fs.unlink(path.join(root,names[2]));
  const good=new Map(); await gatherPackageEntries(root,"examples",good,allowed);
  assert.deepEqual([...good.keys()].sort(),names.slice(0,2).sort());
  await fs.rename(path.join(root,"examples/audio"),path.join(root,"moved-outside-inputs"));
  await assert.rejects(gatherPackageEntries(root,"examples",new Map(),allowed),/Missing release input.*examples\/audio\/two\.json/);
  if(source==="git"){
    // An intentionally staged removal, unlike a locally missing file, is a new release membership decision.
    git("add","-u","examples");
    const reduced=new Map(); await gatherPackageEntries(root,"examples",reduced,await gitPackagePaths(root));
    assert.deepEqual([...reduced.keys()],["examples/one.json"]);
  }
});
