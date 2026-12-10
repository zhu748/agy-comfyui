import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ComfyClient } from '../src/comfyui/client.ts';
import { ComfyWsMonitor } from '../src/comfyui/ws-monitor.ts';
import { JobManager } from '../src/jobs/job-manager.ts';
import { PluginStore } from '../src/store/store.ts';
import { mock, until } from './scoped/engine/mock.mjs';

process.env.AGY_COMFYUI_NO_POINTER = '1';

const promptId = 'existing-prompt', jobId = 'existing-job', clientId = 'native-job-control';
const graph = Object.fromEntries(['1','2','3','4'].map(id => [id, { class_type:'Fixture', inputs:{} }]));
function reserve(store, endpoint, overrides = {}) {
  store.reserveNewJob({
    id:jobId, promptId, clientId, comfyUrl:endpoint, workflowName:'runtime fixture', mode:'async',
    status:'queued', outputs:[], progress:{percent:null,isDeterminate:false,label:'queued',totalNodes:4},
    promptGraph:graph, createdAt:new Date().toISOString(), ...overrides,
  });
}
async function storeAt(t) {
  const home = await mkdtemp(join(tmpdir(), 'agy-fresh25-jobs-'));
  t.after(() => rm(home,{recursive:true,force:true}));
  return new PluginStore(home);
}

test('stock-style progressive snapshots omit pending nodes without redefining the native graph size', {timeout:5000}, async t => {
  const store = await storeAt(t);
  const device = await mock();
  const ws = new ComfyWsMonitor({httpUrl:device.base, clientId});
  reserve(store,device.base,{progress:{percent:null,isDeterminate:false,label:'queued',
    totalNodes:1,cachedNodeCount:3,executedNodeCount:4}}); // Old binaries counted expanded IDs.
  const manager = new JobManager(store,new ComfyClient(device.base),ws);
  t.after(async () => { ws.stop(); await device.stop(); });
  await ws.ready();
  const socket = await until(() => device.sockets.get(clientId));
  const send = (type,data={}) => socket.send(JSON.stringify({type,data:{prompt_id:promptId,...data}}));
  const state = (node_id,value,state) => ({node_id,value,max:1,state,prompt_id:promptId});
  const first = once(manager,'job_updated').then(() => until(() => store.getJob(jobId).progress.nodeStates));
  send('progress_state',{nodes:{2:state('2',0,'running')}});
  await first;
  assert.equal(store.getJob(jobId).status,'running','an active frame can be the first after reconnect');
  const recovered = store.getJob(jobId).progress;
  assert.equal(recovered.totalNodes,4);
  assert.equal(recovered.executedNodeCount,0,'do not trust historical aggregates, even within the graph cap');
  send('execution_cached',{nodes:['1','1','unrelated']});
  await until(() => store.getJob(jobId).progress.cachedNodeCount===1);
  send('progress_state',{nodes:{2:state('2',0.5,'running')}});
  await until(() => store.getJob(jobId).progress.nodeStates['2'].value===0.5);
  const running = store.getJob(jobId).progress;
  assert.equal(running.totalNodes,4);
  assert.equal(running.executedNodeCount,1,'partial progress must not erase cached progress');
  assert.equal(running.cachedNodeCount,1,'duplicate or dynamically expanded IDs are not additional graph nodes');
  send('progress_state',{nodes:{1:state('1',1,'finished'),2:state('2',1,'finished'),3:state('3',0,'running'),
    '3:dynamic':state('3:dynamic',1,'finished')}});
  await until(() => store.getJob(jobId).progress.nodeStates['3:dynamic']);
  const later = store.getJob(jobId).progress;
  assert.equal(later.totalNodes,4);
  assert.equal(later.executedNodeCount,2,'cached repetition and dynamic child are not additional graph nodes');
  send('progress_state',{nodes:{4:state('4',0,'running')}});
  await until(() => store.getJob(jobId).progress.nodeStates['4']);
  assert.equal(store.getJob(jobId).progress.executedNodeCount,2,'a narrower frame cannot erase earlier completed evidence');
});

for (const action of ['pending','running']) {
  test('a withdrawn single-task '+action+' cancel closes route negotiation before sending a mutation',
    {timeout:6000}, async t => {
      const reached = Promise.withResolvers(), closed = Promise.withResolvers();
      const requests = [];
      const server = createServer((req,res) => {
        requests.push(req.method+' '+req.url);
        if (req.url === '/queue' && req.method === 'GET') {
          const row = [1,promptId,graph,{client_id:clientId,agy_job_id:jobId}];
          res.setHeader('content-type','application/json');
          res.end(JSON.stringify({queue_pending:action==='pending'?[row]:[],queue_running:action==='running'?[row]:[]}));
        } else if (req.url === '/system_stats') {
          res.once('close',closed.resolve);
          reached.resolve();
        } else res.writeHead(404).end();
      });
      await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
      t.after(() => new Promise(resolve => {server.close(resolve);server.closeAllConnections();}));
      const store = await storeAt(t), endpoint = 'http://127.0.0.1:'+server.address().port;
      reserve(store,endpoint,{status:action==='pending'?'queued':'running'});
      const manager = new JobManager(store,new ComfyClient(endpoint),new EventEmitter());
      const caller = new AbortController();
      const result = manager.cancelJobWithReceipt(jobId,false,caller.signal);
      await reached.promise;
      caller.abort(new Error('caller withdrew during route negotiation'));
      const timer = AbortSignal.timeout(1000);
      await Promise.race([closed.promise,new Promise((_,reject)=>
        timer.addEventListener('abort',()=>reject(Error('ComfyUI route probe was not withdrawn')), {once:true}))]);
      const {receipt,job} = await result;
      assert.equal(receipt.requestStatus,'not_sent');
      assert.equal(receipt.verificationStatus,'not_checked');
      assert.equal(receipt.reason,'request_aborted');
      assert.equal(job.status,action==='pending'?'queued':'running');
      assert.deepEqual(requests,['GET /queue','GET /system_stats']);
    });
}

test('withdrawal after a single-task POST retains its acknowledgment and exact readback', {timeout:5000}, async t => {
  const posted = Promise.withResolvers(), release = Promise.withResolvers();
  let pending = true;
  const requests = [];
  const server = createServer(async (req,res) => {
    const route = req.method + ' ' + req.url;
    requests.push(route);
    if (route === 'POST /queue') {
      for await (const _ of req) {/* drain the posted body */}
      pending = false;
      posted.resolve();
      await release.promise;
      res.end();
      return;
    }
    res.setHeader('content-type','application/json');
    if (route === 'GET /system_stats') res.end('{"system":{},"devices":[]}');
    else if (route === 'GET /queue')
      res.end(JSON.stringify({queue_running:[],queue_pending:pending?[[1,promptId]]:[]}));
    else if (route === 'GET /history/'+promptId) res.end('{}');
    else res.writeHead(404).end('{}');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => {release.resolve();server.close(resolve);server.closeAllConnections();}));
  const endpoint = 'http://127.0.0.1:'+server.address().port;
  const store = await storeAt(t);
  reserve(store,endpoint);
  const manager = new JobManager(store,new ComfyClient(endpoint),new EventEmitter());
  const caller = new AbortController();
  const result = manager.cancelJobWithReceipt(jobId,false,caller.signal);
  await posted.promise;
  caller.abort();
  release.resolve();
  const {receipt,job} = await result;
  assert.equal(receipt.requestStatus,'acknowledged');
  assert.equal(receipt.verificationStatus,'confirmed');
  assert.equal(job.status,'canceled');
  assert.deepEqual(requests,['GET /queue','GET /system_stats','POST /queue','GET /queue','GET /history/'+promptId]);
});
