import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import locks from "proper-lockfile";
import { PluginStore, WorkflowVariantStoreError } from "../src/store/store.ts";

const root=fileURLToPath(new URL("..",import.meta.url));
const storeModule=new URL("../src/store/store.ts",import.meta.url).href;
const graph=(label)=>({1:{class_type:"ExampleOutput",inputs:{text:label}}});
const record=(id,label)=>({
  id,name:label,category:"image",tags:[],description:"",sourceFormat:"api",
  rawWorkflow:graph(label),apiPrompt:graph(label),params:[],loadArea:[],
  createdAt:"2026-01-01T00:00:00.000Z",updatedAt:"2026-01-01T00:00:00.000Z",
});
const code=(expected)=>(error)=>error instanceof WorkflowVariantStoreError && error.code===expected;
function fixture(t) {
  process.env.AGY_COMFYUI_NO_POINTER="1";
  const home=fs.mkdtempSync(path.join(os.tmpdir(),"agy-edge-variant-r13-"));
  const dataDir=path.join(home,"native");
  const store=new PluginStore(dataDir);
  const source=store.upsertWorkflow({
    ...record("source","original"),notes:"original review notes",verified:true,
  });
  const file=(id)=>path.join(store.paths.workflowsDir,id+".json");
  const sourceBytes=fs.readFileSync(file(source.id));
  const sourceRecord=JSON.stringify(source);
  const children=[];
  t.after(()=>{
    for(const child of children)if(child.exitCode===null && child.signalCode===null)child.kill();
    fs.rmSync(home,{recursive:true,force:true});
  });
  const unchanged=(latest=new PluginStore(dataDir).getWorkflow(source.id))=>{
    assert.deepEqual(fs.readFileSync(file(source.id)),sourceBytes);
    assert.equal(JSON.stringify(latest),sourceRecord);
  };
  function child(args){
    const script=`
      import fs from "node:fs";
      import {PluginStore} from ${JSON.stringify(storeModule)};
      const args=JSON.parse(process.argv[1]);
      if(args.started)fs.writeFileSync(args.started,"started");
      const store=new PluginStore(args.dataDir);
      function gate(){
        if(!args.entered)return;
        fs.writeFileSync(args.entered,"under-store-lock");
        const deadline=Date.now()+6000;
        while(!fs.existsSync(args.release)){
          if(Date.now()>deadline)throw Error("timed out waiting for fixture");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
        }
      }
      try {
        const result=args.edit
          ? store.upsertWorkflow({...store.getWorkflow(args.source,true),name:"editor changed source"},
              {overwrite:true,expectedUpdatedAt:args.revision,prepare:gate})
          : store.createWorkflowIfSourceRevision(args.candidate,args.source,args.revision,gate);
        process.stdout.write(JSON.stringify({success:true,id:result.id,updatedAt:result.updatedAt}));
      } catch(error) {
        process.stdout.write(JSON.stringify({success:false,code:error.code,message:error.message}));
      }`;
    const processChild=spawn(process.execPath,["--import","tsx","--input-type=module","-e",script,
      JSON.stringify({dataDir,source:source.id,revision:source.updatedAt,...args})],{
      cwd:root,env:{PATH:process.env.PATH,AGY_COMFY_HOME:path.join(home,"legacy"),AGY_COMFYUI_NO_POINTER:"1"},
      stdio:["ignore","pipe","pipe"],
    });
    children.push(processChild);
    return new Promise((resolve,reject)=>{
      let out="",err="";
      processChild.stdout.setEncoding("utf8").on("data",data=>{out+=data;});
      processChild.stderr.setEncoding("utf8").on("data",data=>{err+=data;});
      processChild.on("error",reject);
      processChild.on("close",status=>{
        if(status!==0)return reject(Error("Store child failed: "+err));
        try{resolve(JSON.parse(out));}catch(cause){reject(Error("Store child did not return a result: "+err,{cause}));}
      });
    });
  }
  return {store,home,dataDir,source,file,unchanged,child};
}

async function waitForFile(filename){
  const deadline=Date.now()+4000;
  while(!fs.existsSync(filename)){
    if(Date.now()>deadline)throw Error("did not observe fixture barrier");
    await delay(10);
  }
}

test("variant uses exact new ID and reviewed API bytes without copying original authority", t=>{
  const f=fixture(t),candidate={...record("variant","reviewed"),
    sourceFormat:"ui",rawWorkflow:{nodes:["unreviewed canvas"]},notes:"do not carry this across",
    skillId:"wf-source",verified:true};
  const saved=f.store.createWorkflowIfSourceRevision(candidate,f.source.id,f.source.updatedAt);
  assert.equal(saved.id,"variant");
  assert.equal(saved.sourceFormat,"api");
  assert.equal(saved.skillId,undefined);
  assert.equal(saved.notes,undefined);
  assert.equal(saved.verified,false);
  assert.ok(saved.updatedAt>f.source.updatedAt);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file(saved.id),"utf8")),candidate.apiPrompt);
  assert.deepEqual(new PluginStore(f.dataDir).getWorkflow(saved.id),saved);
  assert.deepEqual(fs.readdirSync(f.store.paths.skillsDir),[]);
  f.unchanged();
});

test("existing index, orphan raw file and reserved paths are not overwritten or auto-suffixed", t=>{
  const f=fixture(t);
  f.store.upsertWorkflow(record("Already","existing"));
  fs.writeFileSync(f.file("orphan"),"original orphan bytes");
  const originalStore=fs.readFileSync(f.store.paths.storeFile);
  const create=(id)=>f.store.createWorkflowIfSourceRevision(record(id,"different"),f.source.id,f.source.updatedAt);
  assert.throws(()=>create("already"),code("DESTINATION_EXISTS"));
  assert.throws(()=>create("orphan"),code("DESTINATION_EXISTS"));
  for(const id of ["../outside","/absolute-name","source","SOURCE","NuL","con","LPT1","constructor","__proto__"])
    assert.throws(()=>create(id),code("INVALID_DESTINATION"));
  assert.equal(fs.readFileSync(f.file("orphan"),"utf8"),"original orphan bytes");
  assert.deepEqual(fs.readdirSync(f.store.paths.workflowsDir).sort(),["Already.json","orphan.json","source.json"]);
  assert.deepEqual(fs.readFileSync(f.store.paths.storeFile),originalStore);
  f.unchanged();
});

test("portable aliases and orphan skill packs cannot be adopted by the new workflow", t=>{
  const f=fixture(t);
  const raw=f.file("FormerRaw");
  fs.writeFileSync(raw,"existing case variant");
  const skill=path.join(f.store.paths.skillsDir,"FormerPack");
  fs.mkdirSync(skill);
  fs.writeFileSync(path.join(skill,"SKILL.md"),"orphan pack");
  const create=(id)=>f.store.createWorkflowIfSourceRevision(record(id,"reviewed"),f.source.id,f.source.updatedAt);
  assert.throws(()=>create("formerraw"),code("DESTINATION_EXISTS"));
  assert.throws(()=>create("FormerPack"),code("DESTINATION_EXISTS"));
  assert.throws(()=>create("formerpack"),code("DESTINATION_EXISTS"));
  const dangling=path.join(f.store.paths.skillsDir,"gone");
  try {
    fs.symlinkSync(path.join(f.home,"not-created"),dangling,process.platform==="win32"?"junction":"dir");
    assert.throws(()=>create("gone"),code("DESTINATION_EXISTS"));
    assert.equal(fs.lstatSync(dangling).isSymbolicLink(),true);
  } catch(error) {
    if(!["EPERM","ENOTSUP","EACCES"].includes(error.code))throw error;
    t.diagnostic("host does not permit the dangling-link subcase");
  }
  assert.equal(fs.readFileSync(raw,"utf8"),"existing case variant");
  assert.equal(fs.readFileSync(path.join(skill,"SKILL.md"),"utf8"),"orphan pack");
  assert.equal(f.store.getWorkflow("FormerPack"),undefined);
  f.unchanged();
});

test("failed caller fence publishes nothing and a destination appearing just before commit is not replaced", t=>{
  const f=fixture(t);
  const candidate=record("fenced","reviewed");
  const file=f.file(candidate.id);
  assert.throws(()=>f.store.createWorkflowIfSourceRevision(candidate,f.source.id,f.source.updatedAt,()=>{
    assert.ok(fs.lstatSync(f.store.paths.storeFile+".lock").isDirectory());
    throw Error("device selected elsewhere");
  }),/device selected elsewhere/);
  assert.equal(fs.existsSync(file),false);
  assert.throws(()=>f.store.createWorkflowIfSourceRevision(candidate,f.source.id,f.source.updatedAt,()=>{
    fs.writeFileSync(file,"newly present independent file",{flag:"wx"});
  }),code("DESTINATION_EXISTS"));
  assert.equal(fs.readFileSync(file,"utf8"),"newly present independent file");
  assert.equal(f.store.getWorkflow(candidate.id),undefined);
  f.unchanged();
});

test("the caller fence runs after the temporary file is synced and retains its error identity", t=>{
  const f=fixture(t);
  const stop=Error("review expired during filesystem staging");
  let staged=false;
  const fsync=fs.fsyncSync;
  t.mock.method(fs,"fsyncSync",fd=>{fsync(fd);staged=true;});
  assert.throws(()=>f.store.createWorkflowIfSourceRevision(record("expired","reviewed"),f.source.id,f.source.updatedAt,()=>{
    assert.ok(staged);
    throw stop;
  }),error=>error===stop);
  assert.equal(f.store.getWorkflow("expired"),undefined);
  assert.deepEqual(fs.readdirSync(f.store.paths.workflowsDir),["source.json"]);
  f.unchanged();
});

test("a retargeted workflows directory is not a local destination for the new record", t=>{
  const f=fixture(t);
  const managed=f.store.paths.workflowsDir, saved=managed+"-relocated", other=path.join(f.home,"unrelated");
  fs.mkdirSync(other);
  fs.renameSync(managed,saved);
  try { fs.symlinkSync(other,managed,process.platform==="win32"?"junction":"dir"); }
  catch(error) {
    if(["EPERM","ENOTSUP","EACCES"].includes(error.code))return t.skip("host does not permit test directory links");
    throw error;
  }
  assert.throws(()=>f.store.createWorkflowIfSourceRevision(record("variant","reviewed"),f.source.id,f.source.updatedAt),code("INVALID_DESTINATION"));
  assert.deepEqual(fs.readdirSync(other),[]);
  assert.equal(f.store.getWorkflow("variant"),undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(saved,"source.json"),"utf8")),graph("original"));
});

test("index publication failure preserves only a recoverable orphan, not a saved workflow or lost source", t=>{
  const f=fixture(t);
  const candidate=record("index-failure","reviewed");
  const rename=fs.renameSync;
  const scope=t.mock.method(fs,"renameSync",(from,to)=>{
    if(to===f.store.paths.storeFile)throw Error("fixture does not allow replacing the index");
    return rename(from,to);
  });
  assert.throws(()=>f.store.createWorkflowIfSourceRevision(candidate,f.source.id,f.source.updatedAt),code("WRITE_FAILED"));
  scope.mock.restore();
  assert.equal(f.store.getWorkflow(candidate.id),undefined);
  assert.equal(new PluginStore(f.dataDir).getWorkflow(candidate.id),undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file(candidate.id),"utf8")),candidate.apiPrompt);
  assert.throws(()=>f.store.createWorkflowIfSourceRevision(candidate,f.source.id,f.source.updatedAt),code("DESTINATION_EXISTS"));
  f.unchanged();
});

test("unknown post-commit readback is reported separately from a refused write", t=>{
  const f=fixture(t);
  const oldLock=locks.lockSync;
  const injected=t.mock.method(locks,"lockSync",(...args)=>{
    const unlock=oldLock(...args);
    return ()=>{unlock();throw Error("fixture lock-finalization report");};
  });
  const readback=t.mock.method(f.store,"getCurrentWorkflowUpdatedAt",()=>{throw Error("fixture readback unavailable");});
  assert.throws(()=>f.store.createWorkflowIfSourceRevision(record("uncertain-readback","reviewed"),f.source.id,f.source.updatedAt),
    code("WRITE_OUTCOME_UNKNOWN"));
  injected.mock.restore();readback.mock.restore();
  assert.equal(new PluginStore(f.dataDir).getWorkflow("uncertain-readback").apiPrompt[1].inputs.text,"reviewed");
  f.unchanged();
});

test("cross-process same-ID requests serialize at the existing store lock and only the first can publish", {timeout:15000}, async t=>{
  const f=fixture(t);
  const entered=path.join(f.home,"entered"), release=path.join(f.home,"release"), started=path.join(f.home,"started");
  const first=f.child({candidate:record("race","first"),entered,release});
  await waitForFile(entered);
  const second=f.child({candidate:record("race","second"),started});
  await waitForFile(started);
  assert.ok(fs.existsSync(f.store.paths.storeFile+".lock"));
  fs.writeFileSync(release,"continue");
  const [winner,rejected]=await Promise.all([first,second]);
  assert.equal(winner.success,true);
  assert.equal(rejected.code,"DESTINATION_EXISTS");
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file("race"),"utf8")),graph("first"));
  f.unchanged();
});

test("source edited by an independent process during admission rejects the original revision under lock", {timeout:15000}, async t=>{
  const f=fixture(t);
  const entered=path.join(f.home,"entered"), release=path.join(f.home,"release"), started=path.join(f.home,"started");
  const edit=f.child({edit:true,entered,release});
  await waitForFile(entered);
  const attempt=f.child({candidate:record("stale","reviewed against original"),started});
  await waitForFile(started);
  fs.writeFileSync(release,"continue");
  const [edited,rejected]=await Promise.all([edit,attempt]);
  assert.equal(edited.success,true);
  assert.equal(rejected.code,"SOURCE_CHANGED");
  const reopened=new PluginStore(f.dataDir);
  assert.equal(reopened.getWorkflow(f.source.id).name,"editor changed source");
  assert.equal(reopened.getWorkflow("stale"),undefined);
  assert.equal(fs.existsSync(f.file("stale")),false);
});
