// Local deterministic protocol double, not a ComfyUI/GPU or Antigravity host.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4f4ABAASBAcB32QMdAAAAAElFTkSuQmCC',
  'base64',
);
export const graph = {
  4: { class_type: 'KSampler', inputs: { steps: 4, seed: 1 } },
  7: { class_type: 'SaveImage', inputs: { filename_prefix: 'Agy', images: ['4', 0] } },
};
export const descriptor = (filename = 'result.png') => ({
  filename,
  subfolder: 'studio',
  type: 'output',
});
export const snooze = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(f, timeout = 3000) {
  const start = Date.now();
  for (;;) {
    const value = await f();
    if (value) return value;
    if (Date.now() - start > timeout) throw Error('Timed out waiting for test condition');
    await snooze(10);
  }
}
export function preview(pid, b = PNG) {
  const metadata = Buffer.from(JSON.stringify({ prompt_id: pid, node_id: '4', image_type: 'image/png' }));
  const hdr = Buffer.alloc(8);
  hdr.writeUInt32BE(4);
  hdr.writeUInt32BE(metadata.length, 4);
  return Buffer.concat([hdr, metadata, b]);
}
export async function mock(opts = {}) {
  const state = {
    posts: [],
    wirePrompts: [],
    requests: [],
    sockets: new Map(),
    history: new Map(),
    queue: new Map(),
    cancelRoutes: [],
    flags: [],
    uploads: [],
    frames: [],
    media: new Map(),
    wsCount: 0,
  };
  function send(res, x, code = 200) {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(x));
  }
  const srv = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1'),
        route = url.pathname;
      state.requests.push(req.method + ' ' + route);
      if (route === '/system_stats') {
        if (opts.failStats) return req.socket.destroy();
        if (opts.onStats) await opts.onStats();
        return send(res, {
          system: { os: 'mock', comfyui_version: 'fixture', argv: ['--secret=do-not-expose'] },
          devices: [{ name: 'mock CPU' }],
        });
      }
      if (route === '/object_info' || route.startsWith('/object_info/')) {
        if (opts.onObjectInfo) await opts.onObjectInfo(route, req, res);
        if (res.writableEnded) return;
        const catalog = opts.objectInfo ?? {
          KSampler: { api_node: false },
          SaveImage: {},
          PartnerNode: { api_node: true },
        };
        if (route === '/object_info') return send(res, catalog);
        const k = decodeURIComponent(route.slice('/object_info/'.length));
        return send(res, Object.hasOwn(catalog, k) ? { [k]: catalog[k] } : {});
      }
      if (route === '/models') return send(res, ['checkpoints']);
      if (route.startsWith('/models/')) {
        if (opts.onModels) await opts.onModels(route, req, res);
        if (res.writableEnded) return;
        if (route === '/models/checkpoints') return send(res, opts.checkpoints ?? ['fixture.safetensors']);
      }
      let bytes = Buffer.alloc(0);
      if (req.method === 'POST') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        bytes = Buffer.concat(chunks);
      }
      if (opts.userData && route === '/api/v2/userdata') {
        return send(res, [...opts.userData.keys()].map(path => ({type:'file', path})));
      }
      if (opts.userData && route.startsWith('/api/userdata/')) {
        const file = decodeURIComponent(route.slice('/api/userdata/'.length));
        if (req.method === 'POST') {
          if (url.searchParams.get('overwrite') === 'false' && opts.userData.has(file))
            return send(res, {error:'File already exists'}, 409);
          opts.userData.set(file, JSON.parse(bytes));
          return send(res, file);
        }
        return opts.userData.has(file) ? send(res, opts.userData.get(file)) : send(res, {}, 404);
      }
      if (route === '/prompt' && req.method === 'POST') {
        state.wirePrompts.push(bytes.toString("utf8"));
        const d = JSON.parse(bytes);
        if (opts.badPrompt)
          return send(res, opts.badPrompt === true
            ? { error: { message: 'Invalid inputs' }, node_errors: { 4: {} } }
            : opts.badPrompt, 400);
        const id = opts.legacyIds ? randomUUID() : d.prompt_id;
        state.posts.push({ ...d, id });
        state.queue.set(id, { state: 'queued', d });
        if (opts.onSubmit) await opts.onSubmit(state, id, d, req, res);
        if (!res.destroyed && !res.writableEnded)
          send(res, { prompt_id: id, number: state.posts.length, node_errors: {} });
        return;
      }
      if (route === '/queue' && req.method === 'GET') {
        const q = { queue_running: [], queue_pending: [] };
        for (const [pid, { state: k, d }] of state.queue) {
          q[k === 'running' ? 'queue_running' : 'queue_pending'].push([
            1,
            pid,
            d.prompt,
            { ...d.extra_data, client_id: d.client_id },
            [],
          ]);
        }
        if (opts.onQueueSnapshot) await opts.onQueueSnapshot(q, req, res);
        if (res.writableEnded) return;
        return send(res, q);
      }
      if (route === '/queue' && req.method === 'POST') {
        const b = JSON.parse(bytes);
        state.cancelRoutes.push({ route, body: b });
        for (const pid of b.delete ?? [])
          if (state.queue.get(pid)?.state === 'queued') state.queue.delete(pid);
        if (opts.onCancelReply) await opts.onCancelReply(route, req, res);
        if (res.writableEnded) return;
        // ComfyUI's legacy /queue mutation acknowledges with an empty HTTP 200.
        res.writeHead(200);
        return res.end();
      }
      if (route.startsWith('/api/jobs/') && route.endsWith('/cancel')) {
        if (opts.noTargetCancel) return send(res, { error: 'unsupported' }, 404);
        const id = route.split('/')[3];
        state.cancelRoutes.push({ route, id });
        if (opts.declineTargetCancel) return send(res, { cancelled: false });
        const slot = state.queue.get(id);
        if (slot?.state === 'queued') state.queue.delete(id);
        if (slot?.state === 'running') state.event(id, 'execution_interrupted', {});
        if (opts.onCancelReply) await opts.onCancelReply(route, req, res);
        if (res.writableEnded) return;
        return send(res, { cancelled: !!slot });
      }
      if (route.startsWith('/history/')) {
        const pid = decodeURIComponent(route.slice(9));
        if (opts.onHistory) await opts.onHistory(pid, req, res);
        if (opts.holdHistoryMs) await snooze(opts.holdHistoryMs);
        if (res.destroyed || res.writableEnded) return;
        const h = state.history.get(pid);
        return send(res, h ? { [pid]: h } : {});
      }
      if (route === '/view') {
        if (opts.onView && await opts.onView(req,res,url)) return;
        if (opts.redirect) {
          res.writeHead(302, { location: opts.redirect });
          res.end();
          return;
        }
        const name = url.searchParams.get('filename');
        const buf = state.media.get(name) ?? PNG;
        const range = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
        if (range && !opts.noRange) {
          const start = +range[1],
            end = Math.min(+range[2], buf.length - 1);
          if (start > end) {
            res.writeHead(416);
            res.end();
            return;
          }
          res.writeHead(206, {
            'content-range': `bytes ${start}-${end}/${buf.length}`,
            'content-length': end - start + 1,
          });
          res.end(buf.subarray(start, end + 1));
          return;
        }
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': buf.length });
        res.end(buf);
        return;
      }
      if (route === '/upload/image') {
        const text = bytes.toString('latin1');
        state.uploads.push(text);
        const sub = /name="subfolder"\r\n\r\n([^\r]+)/.exec(text)?.[1];
        const name = /filename="([^"]+)"/.exec(text)?.[1];
        if (opts.onUpload) await opts.onUpload(name, req, res);
        if (res.writableEnded) return;
        return send(res, { type: 'input', name: opts.uploadName ?? name, subfolder: sub });
      }
      return send(res, { error: 'unsupported' }, 404);
    } catch (e) {
      if (!res.headersSent) send(res, { error: 'mock error' }, 500);
      else res.destroy();
    }
  });
  const wss = new WebSocketServer({ server: srv, path: '/ws', verifyClient: () => !opts.blockWs });
  wss.on('connection', (ws, req) => {
    const sid = new URL(req.url, 'http://127.0.0.1').searchParams.get('clientId');
    state.wsCount++;
    state.sockets.set(sid, ws);
    ws.send(
      JSON.stringify({
        type: 'status',
        data: { status: { exec_info: { queue_remaining: state.queue.size } }, sid },
      }),
    );
    ws.on('message', (data) => {
      state.flags.push(JSON.parse(data.toString()));
    });
    ws.on('close', () => {
      if (state.sockets.get(sid) === ws) state.sockets.delete(sid);
    });
  });
  Object.assign(state, {
    event(id, type, data = {}) {
      const row = state.posts.find((x) => x.id === id);
      if (type === 'execution_start' && state.queue.has(id)) state.queue.get(id).state = 'running';
      const x = state.sockets.get(row?.client_id);
      if (x?.readyState === 1) x.send(JSON.stringify({ type, data: { prompt_id: id, ...data } }));
    },
    finish(id, { notify = true, outputs = { 7: { images: [descriptor()] } }, status = 'success' } = {}) {
      const row = state.posts.find((x) => x.id === id);
      state.queue.delete(id);
      state.history.set(id, {
        status: { completed: status === 'success', status_str: status, messages: [] },
        outputs,
        prompt: [1, id, row.prompt, { ...row.extra_data, client_id: row.client_id }, []],
      });
      if (notify) {
        state.event(id, status === 'success' ? 'execution_success' : 'execution_error', {});
        state.event(id, 'executing', { node: null });
      }
    },
    async stop() {
      for (const ws of wss.clients) ws.terminate();
      await new Promise((r) => wss.close(r));
      await new Promise((r) => {
        srv.close(r);
        srv.closeAllConnections();
      });
    },
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  state.base = 'http://127.0.0.1:' + srv.address().port;
  state.port = srv.address().port;
  return state;
}
