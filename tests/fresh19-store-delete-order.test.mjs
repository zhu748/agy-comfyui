import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PluginStore } from '../src/store/store.ts';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fresh19-index-delete-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  process.env.AGY_COMFYUI_NO_POINTER = '1';
  const store = new PluginStore(home);
  const raw = { '1': { class_type: 'SaveImage', inputs: {} } };
  const at = new Date().toISOString();
  const row = store.upsertWorkflow({
    id: 'exact', name: 'exact', tags: [], rawWorkflow: raw, apiPrompt: raw,
    sourceFormat: 'api', params: [], loadArea: [], createdAt: at, updatedAt: at,
  });
  const rawFile = path.join(store.paths.workflowsDir, row.id + '.json');
  return { home, store, row, rawFile, bytes: fs.readFileSync(rawFile) };
}

test('failed workflow delete index publish does not remove the recoverable raw graph', t => {
  const { home, store, row, rawFile, bytes } = fixture(t);
  const rename = fs.renameSync;
  const injected = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === store.paths.storeFile) throw Object.assign(Error('index write failed'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  assert.throws(() => store.deleteWorkflow(row.id, { expectedUpdatedAt: row.updatedAt }), /index write failed/);
  assert.equal(new PluginStore(home).getWorkflow(row.id)?.updatedAt, row.updatedAt);
  assert.deepEqual(fs.readFileSync(rawFile), bytes);
  injected.mock.restore();
  assert.equal(store.deleteWorkflow(row.id, { expectedUpdatedAt: row.updatedAt }), true);
  assert.equal(new PluginStore(home).getWorkflow(row.id), undefined);
  assert.equal(fs.existsSync(rawFile), false);
});

test('workflow delete leaves a concurrent local replacement and reserves its orphan ID', t => {
  const { home, store, row, rawFile } = fixture(t);
  const rename = fs.renameSync;
  const replacement = path.join(home, 'replacement');
  fs.writeFileSync(replacement, '{"local":"replacement"}');
  const injected = t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to === store.paths.storeFile) rename(replacement, rawFile);
  });
  assert.equal(store.deleteWorkflow(row.id), true);
  injected.mock.restore();
  assert.equal(new PluginStore(home).getWorkflow(row.id), undefined);
  assert.equal(fs.readFileSync(rawFile, 'utf8'), '{"local":"replacement"}');
  assert.throws(() => store.upsertWorkflow(row, { overwrite: true }), /未登记/);
  assert.notEqual(store.upsertWorkflow(row).id, row.id);
  assert.equal(fs.readFileSync(rawFile, 'utf8'), '{"local":"replacement"}');
});

test('failed delete never restores over a concurrent local file; keeps the recovery copy', t => {
  const { home, store, row, rawFile, bytes } = fixture(t);
  const rename = fs.renameSync;
  const replacement = path.join(home, 'replacement');
  fs.writeFileSync(replacement, '{"local":"replacement"}');
  const injected = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === store.paths.storeFile) {
      rename(replacement, rawFile);
      throw Object.assign(Error('index write failed'), { code: 'ENOSPC' });
    }
    return rename(from, to);
  });
  const observed = /保留为 (\.workflow-delete-[a-f0-9-]+\.bak)/;
  let copy;
  assert.throws(() => store.deleteWorkflow(row.id), err => {
    copy = observed.exec(err.message)?.[1];
    return !!copy;
  });
  injected.mock.restore();
  assert.equal(new PluginStore(home).getWorkflow(row.id)?.updatedAt, row.updatedAt);
  assert.equal(fs.readFileSync(rawFile, 'utf8'), '{"local":"replacement"}');
  assert.deepEqual(fs.readFileSync(path.join(store.paths.workflowsDir, copy)), bytes);
});
