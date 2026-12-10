import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = process.env.AGY_TEST_PLUGIN_ROOT || process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../', import.meta.url));
let executable;
for (const path of [process.env.AGY_CHROMIUM, chromium.executablePath(), '/usr/bin/chromium'].filter(Boolean)) {
  try { await access(path); executable = path; break; } catch {}
}
const workflow = id => ({ id, name: 'Workflow ' + id, category: 'image', sourceFormat: 'api',
  tags: [], loadArea: [], skillFiles: [], nodeCount: 1, params: [] });
const graph = '{"1":{"class_type":"PreviewImage","inputs":{}}}';

test('Studio drops local JSON and ZIP imports after an A→B→A editor visit, but accepts a fresh selection', {
  skip: !executable && 'No Chromium', timeout: 30000,
}, async t => {
  const html = await readFile(join(root, 'dist/ui/studio.html'));
  const bridge = await readFile(new URL('./ui/pipeline-host.mjs', import.meta.url));
  const server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/bridge' ? 'text/javascript' : 'text/html; charset=utf-8');
    res.end(req.url === '/bridge' ? bridge : req.url === '/studio' ? html
      : '<!doctype html><iframe sandbox="allow-scripts" style="width:98%;height:95vh"></iframe><script type="module" src="/bridge"></script>');
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const browser = await chromium.launch({ executablePath: executable, headless: true, timeout: 12000 });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  page.setDefaultTimeout(7000);
  const errors = [], writes = [], workflows = [workflow('A'), workflow('B')];
  page.on('pageerror', error => errors.push(error.message));
  await page.exposeFunction('initialScene', () => ({ structuredContent: { initialTab: 'workflows' } }));
  await page.exposeFunction('abortRelay', () => {});
  await page.exposeFunction('proxyTool', (_id, { name, arguments: args }) => {
    if (name === 'comfyui_ui_state') return { structuredContent: { ws: { connected: true }, jobs: [], assets: [], logs: [], workflows } };
    if (name === 'comfyui_ui_workflow_action' && ['import_json', 'import_zip'].includes(args.action)) {
      writes.push(args);
      const imported = workflow('Imported');
      workflows.push(imported);
      return { structuredContent: { ok: true, workflow: imported } };
    }
    throw Error('Unexpected operation ' + name);
  });
  await page.goto('http://127.0.0.1:' + server.address().port, { waitUntil: 'domcontentloaded', timeout: 8000 });
  const f = page.frameLocator('iframe');
  const file = f.locator('input[type="file"][accept=".json,.zip"]');
  await file.waitFor({ state: 'attached' });
  await f.locator('body').evaluate(() => {
    for (const method of ['text', 'arrayBuffer']) {
      const native = File.prototype[method];
      File.prototype[method] = async function () {
        if (!this.name.startsWith('held.')) return native.call(this);
        await new Promise(resolve => {
          document.addEventListener('test-release-import', resolve, { once: true });
          document.body.dataset.readingFile = this.name;
        });
        return native.call(this);
      };
    }
  });
  // A 12 MiB ZIP cannot fit a 16 MiB stdio frame after base64 + JSON.
  // A much smaller valid JSON file can also grow past the frame via escaping.
  const checkLocalLimit = async (kind) => {
    await file.evaluate((input, ext) => {
      const dt = new DataTransfer();
      const f = ext === 'zip' ? new File(['fixture'], 'limit.zip')
        : new File(['\n'.repeat(8 * 1024 * 1024) + '{}'], 'limit.json');
      if (ext === 'zip') {
        Object.defineProperty(f, 'size', {value: 12 * 1024 * 1024});
        f.arrayBuffer = async () => { document.body.dataset.oversizeRead = 'yes'; return new ArrayBuffer(4); };
      }
      dt.items.add(f);input.files=dt.files;input.dispatchEvent(new Event('change',{bubbles:true}));
    }, kind);
    await f.getByText(/workflow is too large for a Studio request|工作流超出 Studio 请求大小/).first().waitFor();
    await file.and(f.locator('input:enabled')).waitFor({state:'attached'});
    assert.deepEqual(writes,[]);
    assert.notEqual(await f.locator('body').getAttribute('data-oversize-read'),'yes');
  };
  await checkLocalLimit('zip');
  await checkLocalLimit('json');
  const choose = async id => {
    const name = new RegExp('^Workflow ' + id + '\\b');
    await f.getByRole('button', { name }).click();
    await f.getByRole('button', { name, pressed: true }).waitFor();
  };
  for (const ext of ['json', 'zip']) {
    await choose('A');
    const name = 'held.' + ext;
    await file.setInputFiles({ name, mimeType: ext === 'json' ? 'application/json' : 'application/zip', buffer: Buffer.from(graph) });
    await f.locator(`body[data-reading-file="${name}"]`).waitFor();
    await choose('B');
    await choose('A');
    await f.locator('body').evaluate(() => document.dispatchEvent(new Event('test-release-import')));
    await file.and(f.locator('input:enabled')).waitFor({ state: 'attached' });
  }
  assert.deepEqual(writes, [], 'neither retired file read may become an import');
  await file.setInputFiles({ name: 'fresh.json', mimeType: 'application/json', buffer: Buffer.from(graph) });
  await f.getByRole('button', { name: /^Workflow Imported\b/, pressed: true }).waitFor();
  assert.deepEqual(writes, [{ action: 'import_json', name: 'fresh', jsonText: graph, overwrite: false }]);
  assert.deepEqual(errors, []);
});
