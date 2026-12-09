import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PluginStore } from '../src/store/store.ts';

test('a failed atomic store publish is not visible as a new endpoint or job', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-store-rollback-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  process.env.AGY_COMFYUI_NO_POINTER = '1';
  const store = new PluginStore(home), before = store.getSettings();
  const epoch = store.getNotificationEpoch(), rename = fs.renameSync;
  const fail = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === store.paths.storeFile) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  assert.throws(() => store.updateSettings({comfyUrl:'http://127.0.0.1:8123', notifyMode:'sidecar_send_message'}), /disk full/);
  assert.deepEqual(store.getSettings(), before);
  assert.equal(store.getNotificationEpoch(), epoch);
  assert.throws(() => store.saveJob({id:'job_not_written', promptId:'not-sent', status:'queued'}), /disk full/);
  assert.equal(store.getJob('job_not_written'), undefined);
  assert.equal(new PluginStore(home).getJob('job_not_written'), undefined);
  fail.mock.restore();
  assert.equal(store.updateSettings({autoDetect:false}).autoDetect, false);
  assert.equal(store.getSettings().comfyUrl, before.comfyUrl);
});
