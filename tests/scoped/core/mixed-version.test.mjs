// Optional comparative fixture. Extract the published 0.1.0 ZIP to AGY_PREVIOUS_BUNDLE.
// Two real production stdio executables, both only in a disposable temp OS profile.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const prev = process.env.AGY_PREVIOUS_BUNDLE,
  root = process.env.AGY_BUNDLE_DIR || fileURLToPath(new URL('../../../', import.meta.url));
test(
  'old and new production brokers refuse mixed version writes in both directions; closing old owner preserves studio access',
  { skip: prev ? false : 'AGY_PREVIOUS_BUNDLE must point at the previous published ZIP extracted locally' },
  async (t) => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'agy-mixed-version-')),
      env = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        AGY_COMFY_HOME: path.join(home, 'studios-data'),
      },
      cs = [];
    t.after(async () => {
      await Promise.allSettled(cs.map((c) => c.close()));
      await rm(home, { recursive: true, force: true });
    });
    assert.equal(JSON.parse(await readFile(path.join(prev, 'plugin.json'), 'utf8')).version, '0.1.0');
    async function launch(bundle) {
      const c = new Client({ name: 'upgrade-isolation', version: '1' });
      await c.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [path.join(bundle, 'dist', bundle===prev?'server.mjs':'mcp-server.mjs')],
          env,
          stderr: 'pipe',
        }),
      );
      cs.push(c);
      return c;
    }
    const call = (c, k, a = {}) => c.callTool({ name: 'comfyui_' + k, arguments: a });
    const old = await launch(prev),
      opened = await call(old, 'open_session');
    const key = opened.structuredContent.sessionKey;
    const next = await launch(root),
      newOnOld = await call(next, 'update_settings', { sessionKey: key, waitTimeoutMs: 17000 });
    assert.equal(newOnOld.isError, true);
    assert.match(newOnOld.content[0].text, /版本|旧/);
    assert.notEqual(
      (await call(old, 'get_settings', { sessionKey: key })).structuredContent.settings.waitTimeoutMs,
      17000,
    );
    await old.close();
    assert.equal((await call(next, 'open_session', { sessionKey: key })).structuredContent.sessionKey, key);
    const stillOld = await launch(prev);
    const oldOnNew = await call(stillOld, 'update_settings', { sessionKey: key, waitTimeoutMs: 19000 });
    assert.equal(oldOnNew.isError, true);
    assert.match(oldOnNew.content[0].text, /409|version|版本/i);
    const retained = (await call(next, 'get_settings', { sessionKey: key })).structuredContent.settings;
    assert.notEqual(retained.waitTimeoutMs, 19000);
  },
);
