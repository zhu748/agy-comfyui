// The sole GitHub Studio is mounted from production resources/read. The mock
// supplies only HTTP/WS (no GPU); both durable data shapes are real.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mock, preview, until } from './scoped/engine/mock.mjs';
const root=process.env.AGY_TEST_PLUGIN_ROOT||process.env.AGY_BUNDLE_DIR||fileURLToPath(new URL('../',import.meta.url));
let executable;
for(const p of [process.env.AGY_CHROMIUM,chromium.executablePath(),'/usr/bin/chromium'].filter(Boolean)){
 try{await access(p);if(process.platform==='win32'||spawnSync(p,['--version'],{timeout:4000}).status===0){executable=p;break;}}catch{}
}
test('release 单工作台真实链路：显式恢复旧档、与 GitHub 工作流同表，在原 UI 生成一次、WS 显示采样和预览、查看原输出', {timeout:60000,skip:!executable?'No Chromium':false},async t=>{
    const values = (inputs, outputs, final = false) => ({
      input: { required: inputs },
      output: outputs,
      output_node: final,
    });
    const objectInfo = {
      CheckpointLoaderSimple: values({ ckpt_name: [['fixture.safetensors']] }, ['MODEL', 'CLIP', 'VAE']),
      CLIPTextEncode: values({ clip: ['CLIP'], text: ['STRING'] }, ['CONDITIONING']),
      EmptyLatentImage: values({ width: ['INT'], height: ['INT'], batch_size: ['INT'] }, ['LATENT']),
      KSampler: values(
        {
          model: ['MODEL'],
          seed: ['INT'],
          steps: ['INT', { min: 1, max: 100 }],
          cfg: ['FLOAT'],
          sampler_name: [['euler']],
          scheduler: [['normal']],
          positive: ['CONDITIONING'],
          negative: ['CONDITIONING'],
          latent_image: ['LATENT'],
          denoise: ['FLOAT'],
        },
        ['LATENT'],
      ),
      VAEDecode: values({ samples: ['LATENT'], vae: ['VAE'] }, ['IMAGE']),
      SaveImage: values({ images: ['IMAGE'], filename_prefix: ['STRING'] }, [], true),
    };

  const cleanups=[];
  t.after(async()=>{for(const cleanup of cleanups.reverse())await cleanup();});
  const sim=await mock({objectInfo});cleanups.push(()=>sim.stop());
  const temp=await mkdtemp(join(tmpdir(),'agy-one-pane-'));cleanups.unshift(()=>rm(temp,{recursive:true,force:true,maxRetries:8,retryDelay:100}));
  const env={AGY_COMFY_HOME:join(temp,'old'),AGY_COMFYUI_DATA_DIR:join(temp,'project'),AGY_COMFYUI_NO_POINTER:'1'};
  const makeClient=async()=>{
    const trans=new StdioClientTransport({command:process.execPath,args:[join(root,'dist/mcp-server.mjs')],cwd:temp,env,stderr:'pipe'});
    const c=new Client({name:'release-Studio-real-tests',version:'1.0'},{capabilities:{}});await c.connect(trans);return c;
  };
  const un=r=>{if(r.isError)throw Error(r.content?.[0]?.text||'MCP error');return r.structuredContent||JSON.parse(r.content?.[0]?.text||'{}');};
  const seed=await makeClient();let key;
  try {
    key=un(await seed.callTool({name:'comfyui_open_session',arguments:{}})).sessionKey;
    const graph=JSON.parse(await readFile(join(root,'examples/02-local-checkpoint.api.json'),'utf8'));
    graph['1'].inputs.ckpt_name='fixture.safetensors';graph['5'].inputs.steps=28;
    un(await seed.callTool({name:'comfyui_connect',arguments:{sessionKey:key,url:sim.base}}));
    un(await seed.callTool({name:'comfyui_import_workflow',arguments:{sessionKey:key,name:'恢复的产品摄影',graph}}));
    un(await seed.callTool({name:'comfyui_import_workflow',arguments:{name:'GitHub 本地工作流',workflowJson:graph}}));
  } finally{await seed.close();}
  // Real restart, fresh MCP peer, no private key shared with this pane yet.
  const client=await makeClient();cleanups.push(()=>client.close());
  un(await client.callTool({name:'comfyui_connect',arguments:{url:sim.base,autoDetect:false}}));
  const rs=await client.listResources();
  const native='ui://agy-comfyui/studio.html';
  assert.deepEqual(rs.resources.filter(x=>x.uri.includes('studio')).map(x=>x.uri),[native]);
  const html=(await client.readResource({uri:native})).contents[0].text;
  assert.equal(html,await readFile(join(root,'dist/ui/studio.html'),'utf8'));
  const js=await readFile(new URL('./ui/pipeline-host.mjs',import.meta.url));
  const top='<!doctype html><meta charset="utf-8"><style>body,html,iframe{width:100%;height:100%;margin:0;border:0}</style><iframe sandbox="allow-scripts"></iframe><script type="module" src="/bridge"></script>';
  const server=createServer((req,res)=>{res.setHeader('content-type',req.url==='/bridge'?'text/javascript':'text/html;charset=utf-8');res.end(req.url==='/bridge'?js:req.url==='/studio'?html:top);});
  await new Promise((r,n)=>server.once('error',n).listen(0,'127.0.0.1',r));cleanups.push(()=>new Promise(r=>{server.close(r);server.closeAllConnections();}));
  const browser=await chromium.launch({headless:true,executablePath:executable});cleanups.push(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1040,height:840}});page.setDefaultTimeout(7000);
  const errors=[],caps=new Set(),calls=[],active=new Map(), observations=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.exposeFunction('initialScene',()=>({content:[{type:'text',text:'{}'}]}));
  await page.exposeFunction('abortRelay',id=>active.get(id)?.abort());
  await page.exposeFunction('proxyTool',async(id,p)=>{
    const ac=new AbortController();active.set(id,ac);caps.add(p._meta?.['agy-comfyui/view-capability']);
    calls.push([p.name,p.arguments.action||'',Boolean(p.arguments.jobId)]);
    try{
      const r=await client.callTool(p,undefined,{signal:ac.signal,timeout:40000});
      if(!r.isError && p.name==='comfyui_ui_state')observations.push({cap:p._meta?.['agy-comfyui/view-capability'],jobs:(un(r).jobs||[]).map(j=>j.id)});
      if(r.isError)errors.push(p.name+' '+(r.content?.[0]?.text||'').slice(0,350));return r;
    }finally{active.delete(id);}
  });
  try{
    await page.goto('http://127.0.0.1:'+server.address().port);
    const f=page.frameLocator('iframe');
    await f.getByRole('button',{name:/工作流管理/}).click();
    await f.getByText('GitHub 本地工作流',{exact:true}).first().waitFor();
    assert.equal(await f.getByText('恢复的产品摄影',{exact:true}).count(),0);
    const skill=f.getByRole('button',{name:'专属 Skill (SKILL.md)',exact:true});
    const skillText=f.locator(".panel-section textarea");
    await skill.click();
    await t.waitFor(async()=>assert.match(await skillText.inputValue(),/GitHub 本地工作流/));
    await skillText.fill('Round 21 real stdio Skill proof');
    await f.getByRole('button',{name:'保存 Skill',exact:true}).click();
    await f.getByText(/工作流资料已更新：SKILL.md/).waitFor();
    await skill.click();
    await skill.click();
    await t.waitFor(async()=>assert.equal(await skillText.inputValue(),'Round 21 real stdio Skill proof'));
    await skill.click();
    assert.equal(calls.filter(c=>c[0]==='comfyui_ui_workflow_action' && c[1]==='save_skill').length,1);
    t.diagnostic('Native Workflow Skill actual MCP resource browser read/save/readback verified.');
    await f.getByRole('button',{name:'设置',exact:true}).click();
    await f.getByText('恢复旧版数据（可选）',{exact:true}).click();
    await f.getByLabel('旧版会话码').fill(key);
    await f.getByRole('button',{name:'恢复此会话的记录'}).click();
    await f.getByText('已关联旧记录。').waitFor();
    await f.getByRole('button',{name:/工作流管理/}).click();
    await f.getByText('恢复的产品摄影',{exact:true}).first().click();
    await f.getByText('GitHub 本地工作流',{exact:true}).first().waitFor();
    await f.getByRole('button',{name:'一键运行',exact:true}).click();
    await until(()=>sim.posts.length===1,6500);
    const post=sim.posts[0], card=f.locator('.card').filter({hasText:'恢复的产品摄影'});
    await card.locator('.pill.queued').waitFor();
    const t0=Date.now();
    sim.event(post.id,'execution_start',{});sim.event(post.id,'executing',{node:'5'});
    sim.event(post.id,'progress',{node:'5',value:18,max:28});sim.sockets.get(post.client_id).send(preview(post.id));
    await card.getByText(/18\/28/).first().waitFor();const progressMs=Date.now()-t0;
    assert.equal(await card.getByText('64%',{exact:true}).count(),0,'a node fraction is not overall workflow progress');
    await card.locator('img').evaluate(im=>im.decode());
    assert.equal(await card.locator('img').evaluate(im=>im.naturalWidth),1);
    if(process.env.AGY_UI_CAPTURE_PATH)await page.screenshot({path:process.env.AGY_UI_CAPTURE_PATH});
    const start=Date.now();sim.finish(post.id);await card.locator('.pill.completed').waitFor();const finishMs=Date.now()-start;
    await card.getByRole('button',{name:'任务详情'}).click();
    const detail=f.getByRole('dialog',{name:'任务详情'});
    await detail.getByRole('button',{name:'查看 result.png',exact:true}).click();
    await f.locator('.modal-card img').evaluate(im=>im.decode());
    await f.locator('.modal-card').getByRole('button',{name:'关闭预览',exact:true}).click();
    await f.getByRole('button',{name:'关闭任务详情'}).click();
    await f.getByRole('button',{name:/生成资产/}).click();
    const open=f.locator('.asset-grid img, img.asset-thumb, .gallery img, .asset-card img, .card img').first();
    await open.waitFor();await open.click();
    await f.locator('.modal-card img').evaluate(im=>im.decode());
    assert.equal(await f.locator('.modal-card img').evaluate(im=>im.naturalWidth),1);
    assert.equal(sim.posts.length,1);assert.equal(caps.size,1);assert.match([...caps][0],/^[a-f0-9]{32}$/);
    assert.ok(calls.some(c=>c[0]==='comfyui_get_preview'));
    assert.ok(calls.some(c=>c[0]==='comfyui_ui_job_media'&&c[2]),'linked lightbox reads an exact whole-asset reply');
    assert.equal(calls.some(c=>c[0]==='comfyui_get_media'),false,'linked lightbox never stitches old archive ranges');
    // A fresh anonymous pane must NOT see the prior pane's native pending job.
    // Exporting the bearer is an explicit Settings action; never print its value.
    await f.locator('.modal-card').getByRole('button',{name:'关闭预览',exact:true}).click();
    await f.getByRole('button',{name:'设置',exact:true}).click();
    await f.getByText('无宿主会话标识的视图恢复码',{exact:true}).click();
    assert.equal(await f.getByLabel('我的视图恢复码',{exact:true}).count(),0);
    await f.getByRole('button',{name:'显示我的视图恢复码'}).click();
    const recovery=await f.getByLabel('我的视图恢复码',{exact:true}).inputValue();
    assert.match(recovery,/^AGY-VIEW-1:[0-9a-f]{32}$/);
    un(await client.callTool({name:'comfyui_connect',arguments:{url:sim.base,autoDetect:false}}));
    const paneMeta={ 'agy-comfyui/view-capability':recovery.split(':')[1] };
    const submission=await client.callTool({name:'comfyui_run_workflow',arguments:{workflowId:'GitHub 本地工作流',mode:'async',idempotencyKey:'ui-recovery-fixture'},_meta:paneMeta});
    const pending=un(submission).job;
    assert.ok(pending.id);
    await page.reload();
    await until(()=>observations.some(o=>typeof o.cap==='string' && o.cap!==paneMeta['agy-comfyui/view-capability']),6500);
    assert.ok(observations.filter(o=>o.cap!==paneMeta['agy-comfyui/view-capability']).every(o=>!o.jobs.includes(pending.id)),'unrelated fresh pane must not list the job');
    await f.getByRole('button',{name:'设置',exact:true}).click();
    await f.getByText('无宿主会话标识的视图恢复码',{exact:true}).click();
    assert.equal(await f.getByText(pending.id,{exact:true}).count(),0);
    await f.getByRole('button',{name:'使用已保存的视图恢复码'}).click();
    await f.getByLabel('输入已保存的视图恢复码').fill(recovery);
    await f.getByRole('button',{name:'确认恢复此视图'}).click();
    await f.getByText(pending.id,{exact:true}).waitFor(); // in retained native queue
    assert.equal(sim.posts.length,2,'restoring a pane cannot regenerate a job');
    assert.equal(await f.getByText('恢复的产品摄影',{exact:true}).count(),0,'new frame needs its own old-data authorization');

    const { tools } = await client.listTools();
    const run = tools.find(tool => tool.name === 'comfyui_run_workflow');
    const cardUri = run._meta.ui.resourceUri;
    assert.equal(cardUri, 'ui://agy-comfyui/inline-card.html');
    const cardHtml = (await client.readResource({ uri: cardUri })).contents[0].text;
    const reader = await makeClient();
    cleanups.push(() => reader.close());
    const inline = await browser.newPage();
    inline.setDefaultTimeout(7000);
    inline.on('pageerror', e => errors.push(e.message));
    await inline.route('**/studio', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: cardHtml }));
    await inline.exposeFunction('initialScene', () => ({content:submission.content}));
    await inline.exposeFunction('abortRelay', () => {});
    await inline.exposeFunction('proxyTool', async (_id, { name, arguments: args }) => {
      assert.equal(name, 'comfyui_watch_job');
      assert.equal(args.jobId, pending.id);
      // Some Antigravity hosts don't forward the chat or iframe owner metadata.
      return reader.callTool({ name, arguments: args }, undefined, { timeout: 20000 });
    });
    await inline.goto('http://127.0.0.1:' + server.address().port);
    const inlineCard = inline.frameLocator('iframe');
    await inlineCard.locator('.pill.queued').waitFor();
    const nativePost = sim.posts[1];
    await until(() => sim.sockets.get(nativePost.client_id)?.readyState === 1, 5000);
    sim.event(nativePost.id, 'execution_start', {});
    sim.event(nativePost.id, 'executing', { node: '5' });
    sim.event(nativePost.id, 'progress', { node: '5', value: 7, max: 28 });
    await t.waitFor(async () => assert.equal(await inlineCard.getByRole('progressbar').getAttribute('aria-valuenow'), '25'));
    sim.event(nativePost.id, 'progress', { node: '5', value: 21, max: 28 });
    await t.waitFor(async () => assert.equal(await inlineCard.getByRole('progressbar').getAttribute('aria-valuenow'), '75'));
    await inlineCard.getByText(/21\/28 步/).waitFor();
    assert.equal(await inlineCard.locator('.pill.completed').count(), 0);
    assert.equal(await inlineCard.getByRole('button', { name: '取消任务' }).count(), 0);
    sim.finish(nativePost.id);
    await inlineCard.locator('.pill.completed').waitFor();
    assert.equal(await inlineCard.getByRole('progressbar').getAttribute('aria-valuenow'), '100');
    assert.equal(sim.posts.length, 2, 'inline watch never submits a new generation');

    const sweep=await client.callTool({name:'comfyui_run_workflow',
      arguments:{workflowId:'GitHub 本地工作流',mode:'async',paramOverrides:[71,72,73,74].map(seed=>({seed}))},_meta:paneMeta});
    const {jobIds}=un(sweep);
    assert.equal(jobIds.length,4);
    const wait = client.callTool({name:'comfyui_wait_job',arguments:{jobIds,timeoutSec:30},_meta:paneMeta});
    void wait.catch(()=>{});
    assert.equal(tools.find(tool=>tool.name==='comfyui_wait_job')._meta?.ui?.resourceUri,undefined);
    const batchPage=await browser.newPage();
    batchPage.setDefaultTimeout(7000);
    batchPage.on('pageerror',e=>errors.push(e.message));
    await batchPage.route('**/studio',route=>route.fulfill({contentType:'text/html; charset=utf-8',body:cardHtml}));
    await batchPage.exposeFunction('initialScene',()=>({content:sweep.content}));
    await batchPage.exposeFunction('abortRelay',()=>{});
    let denyNextRead=false;
    let batchReads=0;
    await batchPage.exposeFunction('proxyTool',async(_id,{name,arguments:args})=>{
      assert.equal(name,'comfyui_ui_batch_progress');
      assert.deepEqual(args.jobIds,jobIds);
      assert.match(args.progressView,/^\d{13}\.[a-f0-9]{64}$/);
      assert.equal(args.waitMs,undefined);
      batchReads++;
      if(denyNextRead){
        denyNextRead=false;
        throw Error('[permission_denied] the host temporarily refused a card callback');
      }
      return reader.callTool({name,arguments:args},undefined,{timeout:20000});
    });
    await batchPage.goto('http://127.0.0.1:'+server.address().port);
    const group=batchPage.frameLocator('iframe');
    const waitForBatch=check=>t.waitFor(check,{timeout:6000});
    await waitForBatch(async()=>assert.equal(await group.locator('.pill.queued').count(),4));
    const posts=sim.posts.slice(2);
    const tick=(index,value)=>sim.event(posts[index].id,'progress',{node:'5',value,max:28});
    const bar=index=>group.getByRole('progressbar',{name:`任务 ${index} 进度`});
    tick(0,7);
    await waitForBatch(async()=>assert.equal(await bar(1).getAttribute('aria-valuenow'),'25'));
    tick(0,21);
    await waitForBatch(async()=>assert.equal(await bar(1).getAttribute('aria-valuenow'),'75'));
    await group.getByText('75%', {exact:true}).waitFor();
    denyNextRead=true;
    await group.getByRole('status').filter({hasText:'正在重连'}).waitFor();
    assert.equal(await bar(1).getAttribute('aria-valuenow'),'75');
    sim.finish(posts[0].id,{outputs:{}});
    await waitForBatch(async()=>assert.equal(await group.locator('.pill.completed').count(),1));
    assert.equal(await group.getByText(/正在重连/).count(),0);

    const cardFrame=batchPage.frames().find(frame=>frame.url().endsWith('/studio'));
    assert.ok(cardFrame);
    const setHidden=hidden=>cardFrame.evaluate(hidden=>{
      Object.defineProperty(document,'hidden',{configurable:true,value:hidden});
      document.dispatchEvent(new Event('visibilitychange'));
    },hidden);
    await setHidden(true);
    const beforeHidden=batchReads;
    tick(1,14);
    await until(async()=>un(await client.callTool({name:'comfyui_watch_job',
      arguments:{jobId:jobIds[1],waitMs:0},_meta:paneMeta})).job.progress.step===14);
    assert.equal(batchReads,beforeHidden);
    await setHidden(false);
    await waitForBatch(async()=>assert.equal(await bar(2).getAttribute('aria-valuenow'),'50'));
    await group.getByText('50%', {exact:true}).waitFor();
    // Reopening a detached card replays the original submission result and catches up.
    await batchPage.reload();
    await waitForBatch(async()=>assert.equal(await bar(2).getAttribute('aria-valuenow'),'50'));
    assert.equal(await group.locator('.pill.completed').count(),1);
    for(const post of posts.slice(1))sim.finish(post.id,{outputs:{}});
    await waitForBatch(async()=>assert.equal(await group.locator('.pill.completed').count(),4));
    const waited=un(await wait);
    assert.equal(waited.allCompleted,true);
    assert.deepEqual(waited.jobs.map(job=>job.id),jobIds);
    assert.equal(await group.locator('.inline-card').count(),1);
    assert.equal(sim.posts.length,6);

    assert.deepEqual(errors,[]);
    t.diagnostic('真实 Chromium '+browser.version()+' + 发布 stdio + 旧档 + Mock ComfyUI WS：采样到 DOM '+progressMs+' ms，完成到 DOM '+finishMs+' ms；非 Antigravity/Windows GPU 实机。');
  }catch(e){t.diagnostic('App errors: '+JSON.stringify(errors)+'; recent calls: '+JSON.stringify(calls.slice(-12)));throw e;}
});
