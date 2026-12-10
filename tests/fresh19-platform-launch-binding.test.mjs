import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { validatePluginDirectory } from '../scripts/validate-plugin.mjs';
import { verifyRuntime } from '../scripts/windows/verify-runtime.mjs';
import { run, repo, fixture, receipt, manager, published, write, jsonResult } from './managed-update-fixture.mjs';

async function setup(t) {
  const f = await fixture(t), bundle = path.join(f.root, 'bundle');
  for (const rel of published) await write(bundle, rel, await fs.readFile(path.join(repo, rel)));
  const original = JSON.parse(await fs.readFile(path.join(bundle, 'mcp_config.json')));
  const configure = async change => {
    const config = structuredClone(original);
    change(config.mcpServers.comfyui);
    await write(bundle, 'mcp_config.json', JSON.stringify(config));
  };
  return {...f, bundle, configure, manage:(...args) => run(process.execPath, [path.join(bundle, manager), ...args], f.opts)};
}
test('release checks reject disabled, filtered and overridden native launch bindings without starting a tool', async t => {
  const {bundle, configure, manage, env, plugin, root} = await setup(t);
  env.AGY_CLI = path.join(root, 'missing-official-cli');
  assert.equal(validatePluginDirectory(bundle).valid, true);
  for (const [change, message] of [
    [s => s.disabled = true, /must not be disabled/],
    [s => s.disabledTools = ['comfyui_wait_job'], /disabledTools/],
    [s => s.enabledTools = ['comfyui_get_job'], /enabledTools/],
    [s => s.env.AGY_COMFYUI_PREFLIGHT = '1', /extra launch or data overrides/],
    [s => s.env.AGY_COMFYUI_DATA_DIR = 'not-the-host-data', /extra launch or data overrides/],
  ]) {
    await configure(change);
    assert.match(validatePluginDirectory(bundle).errors.join('\n'), message);
    await assert.rejects(verifyRuntime(bundle, '0.0.1'), message);
    await assert.rejects(manage('validate'), e => e.code === 1 && message.test(e.stderr));
    await assert.rejects(fs.access(plugin), {code:'ENOENT'});
    assert.deepEqual(await fs.readdir(env.TMPDIR), []);
  }
});

test('official component discovery is distinct from whether an intact installed MCP configuration permits tool use', {
  skip: !process.env.AGY_TEST_CLI && 'requires the official AGY executable', timeout: 60000,
}, async t => {
  const {bundle, env, opts, plugin, manage} = await setup(t);
  const cli = env.AGY_CLI = process.env.AGY_TEST_CLI;
  const list = () => jsonResult(run(cli, ['plugin','list','--json'], opts));
  await manage('install');
  assert.equal((await jsonResult(manage('inspect'))).hostRegistration, 'recognized');
  // Build a genuinely separate package and matching receipt from the normal
  // staged install. This simulates a byte-intact older release whose MCP was
  // disabled in its manifest, not a user-modified installation.
  const historical = path.join(path.dirname(bundle), 'older-candidate');
  await fs.cp(plugin, historical, {recursive:true});
  await manage('uninstall');
  const rel = 'mcp_config.json', config = JSON.parse(await fs.readFile(path.join(historical, rel)));
  config.mcpServers.comfyui.disabled = true;
  const bytes = Buffer.from(JSON.stringify(config));
  await write(historical, rel, bytes);
  const saved = JSON.parse(await fs.readFile(path.join(historical, receipt)));
  saved.files[rel] = createHash('sha256').update(bytes).digest('hex');
  await write(historical, receipt, JSON.stringify(saved));
  assert.deepEqual((await jsonResult(run(cli, ['plugin','validate',historical,'--strict','--json'], opts))).findings, []);
  await run(cli, ['plugin','install',historical], opts);
  const [registration] = await list();
  assert.equal(registration.enabled,true);
  assert.deepEqual(registration.mcpServers,['comfyui']);
  const readback = await jsonResult(manage('inspect'));
  assert.equal(readback.integrity,'verified');
  assert.equal(readback.pluginEnabled,true);
  assert.equal(readback.hostRegistration,'unconfirmed');
  await manage('uninstall');
  assert.deepEqual(await list(), []);
});
