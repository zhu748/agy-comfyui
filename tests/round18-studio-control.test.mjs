// Compile-and-run MCP Apps checks. The sandboxed iframe uses the deterministic
// host harness to control ordering; this is not a signed-in AGY host.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root=process.env.AGY_TEST_PLUGIN_ROOT || process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../',import.meta.url));
let executable;
for (const path of [process.env.AGY_CHROMIUM, chromium.executablePath(), '/usr/bin/chromium'].filter(Boolean)) {
  try {
    await access(path);
    if (process.platform==='win32' || spawnSync(path,['--version'],{timeout:4000}).status===0) {executable=path;break;}
  } catch {}
}
const opts={timeout:30000,skip:executable?false:'No Chromium (set AGY_CHROMIUM)'};
const reply=(body,isError=false)=>({content:[{type:'text',text:JSON.stringify(body)}],structuredContent:body,...(isError?{isError:true}:{})});

async function fixture(t,{handler,initial={},file='studio.html'}) {
  const html=await readFile(join(root,'dist/ui',file),'utf8');
  const bridge=(await readFile(new URL('./ui/pipeline-host.mjs',import.meta.url),'utf8')).replace('emit({ id, result });', `emit({ id, result });
    if (params.name === 'comfyui_ui_job_action') emit({method:'ui/notifications/host-context-changed',params:{theme:'dark'}});`);
  const server=createServer((req,res)=>{
    res.setHeader('content-type',req.url==='/bridge'?'text/javascript':'text/html;charset=utf-8');
    res.end(req.url==='/bridge'?bridge:req.url==='/studio'?html:'<!doctype html><meta charset="utf-8"><iframe sandbox="allow-scripts" style="width:100%;height:96vh"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const browser=await chromium.launch({headless:true,executablePath:executable});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1050,height:880}});
  page.setDefaultTimeout(6000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('initialScene',()=>reply(initial));
  await page.exposeFunction('abortRelay',()=>{});
  await page.exposeFunction('proxyTool',(_id,{name,arguments:args})=>handler(name,args));
  await page.goto('http://127.0.0.1:'+server.address().port);
  return {f:page.frameLocator('iframe'),errors};
}
const proposed=(branch,remoteCommitSha)=>({
  branch,remoteCommitSha,repository:'fixture/plugin',installMode:'bundle',
  currentVersion:'0.1.0',remoteVersion:'0.2.0',updateAvailable:true,
  updateReason:'commit_ahead',checkedAt:'2026-12-10T08:00:00Z',
});

test('Studio invalidates an earlier update quote immediately and does not revive it after a failed refresh',opts,async t=>{
  const checking=Promise.withResolvers(),release=Promise.withResolvers();
  t.after(release.resolve);
  let checks=0;
  const calls=[];
  const {f,errors}=await fixture(t,{handler:async(name,args)=>{
    if(name==='comfyui_ui_state')return reply({ws:{connected:true},settings:{language:'en'},jobs:[],assets:[],logs:[],workflows:[]});
    assert.equal(name,'comfyui_ui_settings_action');
    calls.push(args);
    if(args.action==='apply_update')return reply({ok:true,updated:true,message:'Fixture applied'});
    assert.deepEqual(args,{action:'check_update',branch:'main'});
    if(++checks===2){
      checking.resolve();
      await release.promise;
      return reply({error:'No current update evidence'},true);
    }
    if(checks===3)return reply(proposed('fix/unrelated','c'.repeat(40)));
    return reply(proposed('main',checks===1?'a'.repeat(40):'b'.repeat(40)));
  }});
  await f.getByRole('button',{name:'Settings',exact:true}).click();
  const check=f.getByRole('button',{name:'Check Updates',exact:true});
  const apply=f.getByRole('button',{name:'Update plugin',exact:true});
  const confirm=f.getByRole('button',{name:'Confirm plugin update · main',exact:true});
  await check.click();
  await apply.click();
  await confirm.waitFor();
  await check.click();
  await checking.promise;
  assert.equal(await apply.count(),0);
  assert.equal(await confirm.count(),0);
  release.resolve();
  await f.getByText('No current update evidence',{exact:true}).waitFor();
  assert.equal(await apply.count(),0);
  assert.equal(await confirm.count(),0);

  await check.click();
  await f.getByText('The update check returned a different branch. No update is available to confirm.',{exact:true}).waitFor();
  assert.equal(await apply.count(),0);

  await check.click();
  await apply.click();
  await confirm.click();
  await f.getByRole('main').getByText('Fixture applied',{exact:true}).waitFor();
  assert.deepEqual(calls.filter(args=>args.action==='apply_update'),[
    {action:'apply_update',confirm:true,branch:'main',expectedCommitSha:'b'.repeat(40)},
  ]);
  assert.deepEqual(errors,[]);
});

const original={id:'fixture',workflowName:'Current job',status:'running',revision:4,outputs:[],
  createdAt:'2026-12-10T08:00:00Z',progress:{percent:10,isDeterminate:true,label:'Initial observation'}};

test('inline card ignores an older in-flight operator reply after progress-only readback',opts,async t=>{
  const called=Promise.withResolvers(),restrict=Promise.withResolvers(),finish=Promise.withResolvers();
  t.after(()=>{restrict.resolve();finish.resolve();});
  const {f,errors}=await fixture(t,{file:'inline-card.html',initial:{job:original},handler:async (name,args)=>{
    assert.equal(args.jobId,original.id);
    if(name==='comfyui_watch_job'){
      await restrict.promise;
      return reply({job:{id:original.id,status:'unresolved',progress:{percent:null,isDeterminate:false,label:'Progress only'}},revision:5,progressOnly:true});
    }
    assert.equal(name,'comfyui_ui_job_action');
    assert.equal(args.action,'cancel');
    called.resolve();
    await finish.promise;
    return reply({
      receipt:{jobId:original.id,requestStatus:'acknowledged',verificationStatus:'confirmed'},
      job:{...original,status:'canceled',workflowName:'Stale full readback'},
    });
  }});
  await f.getByRole('button',{name:'取消任务',exact:true}).click();
  await called.promise;
  restrict.resolve();
  await f.getByText('Progress only',{exact:true}).waitFor();
  finish.resolve();
  // This host sends the theme change immediately after delivering the cancel reply.
  await t.waitFor(async()=>assert.equal(await f.locator('html').getAttribute('data-theme'),'dark'));
  assert.equal(await f.getByText('Progress only',{exact:true}).count(),1);
  // A late action on the restricted view must not have produced a surface update.
  assert.equal(await f.getByText('Stale full readback',{exact:true}).count(),0);
  assert.equal(await f.getByText('已核实原任务为取消状态。',{exact:true}).count(),0);
  assert.deepEqual(errors,[]);
});

test('Studio stops a restored batch at the reported entry and only looks up that entry key',opts,async t=>{
  const first='a0000000-0000-4000-8000-000000000000';
  const recovered='b0000000-0000-4000-8000-000000000000';
  const version='2026-12-10T08:00:00.000Z';
  const old={id:'old-workflow',name:'Restored demo',params:[],loadArea:[],skillFiles:[],
    guarded:true,nodeCount:3,sourceFormat:'api',updatedAt:version,tags:[],category:'test'};
  let base='',runs=0,lookups=0;
  const {f,errors}=await fixture(t,{handler(name,args){
    if(name==='comfyui_ui_state')return reply({linkedLegacy:true,ws:{connected:true},settings:{language:'en'},jobs:[],assets:[],logs:[],workflows:[old]});
    if(name==='comfyui_get_workflow')return reply(old);
    if(name==='comfyui_find_submission'){
      assert.deepEqual(args,{idempotencyKey:base+':1'});
      if(++lookups===1)return reply({found:false});
      if(lookups===2)return reply({found:true,pendingConfirmation:true,job:{id:recovered,status:'queued'}});
      return reply({found:true,job:{id:recovered,status:'completed'}});
    }
    if(name==='comfyui_get_job' && args.jobId===recovered)
      return reply({job:{...original,id:recovered,status:'completed'}});
    if(name==='comfyui_get_outputs' && args.jobId===recovered)return reply({jobId:recovered,assets:[]});
    assert.equal(name,'comfyui_ui_workflow_action');
    if(args.action==='validate')return reply({validation:{valid:true}});
    assert.equal(args.action,'run');
    assert.equal(args.batchCount,4);
    runs++;
    base=args.idempotencyKey;
    return reply({ok:false,code:'LEGACY_BATCH_STOPPED',error:'Batch stopped',reason:'reply_unavailable',
      batchCount:4,stoppedIndex:1,notAttemptedInThisCall:2,jobIds:[first],
      entries:[{index:0,jobId:first,idempotencyKey:base},{index:1,idempotencyKey:base+':1'}]},true);
  }});
  await f.getByRole('button',{name:/Workflows/}).click();
  await f.getByLabel('Batch count',{exact:true}).selectOption('4');
  const run=f.getByRole('button',{name:'Run Workflow',exact:true});
  await run.click();
  const find=f.getByRole('button',{name:'Check stopped entry',exact:true});
  await find.waitFor();
  await f.getByText(/Stopped at entry 2. Later entries not attempted in this call: 2/).waitFor();
  await f.getByText(first,{exact:true}).waitFor();
  await find.click();
  await f.getByText('The stopped batch entry is still unverified. Check the original device; no jobs were resubmitted.',{exact:true}).waitFor();
  assert.equal(await run.isDisabled(),true);
  assert.equal(await f.getByRole('button',{name:/允许使用原键重试/}).count(),0);
  await find.click();
  await t.waitFor(async()=>{
    assert.equal(lookups,2);
    assert.equal(await find.isEnabled(),true);
    assert.equal(await run.isDisabled(),true);
  });
  await find.click();
  await f.getByRole('dialog',{name:'Job details'}).waitFor();
  assert.equal(runs,1);
  assert.equal(lookups,3);
  assert.deepEqual(errors,[]);
});

test('Studio allows a receiptless host-profile check but never offers the portable apply action',opts,async t=>{
  const {f,errors}=await fixture(t,{handler:(name,args)=>{
    if(name==='comfyui_ui_state') return reply({ws:{connected:true},settings:{language:'en'},jobs:[],assets:[],logs:[],workflows:[]});
    assert.equal(name,'comfyui_ui_settings_action');assert.equal(args.action,'check_update');
    return reply({...proposed('main','c'.repeat(40)),installMode:'host-profile',commitCheckNote:'Update using the original installer.'});
  }});
  await f.getByRole('button',{name:'Settings',exact:true}).click();
  await f.getByRole('button',{name:'Check Updates',exact:true}).click();
  await f.getByText('Update using the original installer.',{exact:true}).waitFor();
  assert.equal(await f.getByRole('button',{name:'Update plugin',exact:true}).count(),0);
  assert.deepEqual(errors,[]);
});
