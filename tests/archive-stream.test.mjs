import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { ComfyClient, ComfyResponseTooLargeError } from "../.test-dist/comfyui/client.js";
import { JobManager } from "../.test-dist/jobs/job-manager.js";
import { getNativeMedia } from "../.test-dist/merged/receipts.js";
import { PluginStore } from "../.test-dist/store/store.js";

process.env.AGY_COMFYUI_NO_POINTER = "1";
const id = "job_archive";
const promptId = "archive-prompt";
const ref = filename => ({ filename, subfolder: "", type: "output" });
const history = names => ({
  [promptId]: {
    status: { status_str: "success", completed: true },
    outputs: { saver: { videos: names.map(ref) } },
  },
});

async function useArchive(t, names, respond, limits) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === `/history/${promptId}`) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(history(names)));
    } else if (url.pathname === "/view") {
      res.setHeader("Content-Type", "video/mp4");
      respond(url.searchParams.get("filename"), req, res);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-stream-test-"));
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    fs.rmSync(home, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const store = new PluginStore(home), client = new ComfyClient(url), ws = new EventEmitter();
  store.updateSettings({ comfyUrl: url });
  store.saveJob({
    id, promptId, clientId: "native", comfyUrl: url, studioScope: "scope",
    createdAt: new Date().toISOString(), status: "running", mode: "async",
    workflowName: "Archive", outputs: [],
    progress: { percent: null, isDeterminate: false, label: "running" },
  });
  const jobs = new JobManager(store, client, ws, limits);
  const root = store.paths.outputsDir, jobDir = path.join(root, id);
  return { root, jobDir, store, jobs, client, ws, url };
}

async function until(predicate) {
  const ends = Date.now() + 3000;
  while (Date.now() < ends) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail("archive test timed out");
}

function staging(root) {
  return fs.readdirSync(root).filter(x => x.startsWith(".archive-"));
}

test("archive streams a real response and publishes only the complete file directly under the job directory", async (t) => {
  const first = Buffer.alloc(512 * 1024, 7), last = Buffer.alloc(512 * 1024, 9);
  let finish;
  const f = await useArchive(t, ["render.mp4"], (_name, _req, res) => {
    res.writeHead(200, { "Content-Length": first.length + last.length });
    res.write(first);
    finish = () => res.end(last);
  });
  f.client.viewMedia = () => assert.fail("native archive must not use the buffered API");
  const done = f.jobs.reconcileSingleJob(id);
  await until(() => {
    const current = staging(f.root)[0];
    if (!current || !finish) return false;
    const part = path.join(f.root, current, "pending", "0.part");
    return fs.existsSync(part) && fs.statSync(part).size > 0;
  });
  assert.equal(fs.existsSync(f.jobDir), false);
  assert.deepEqual(f.store.listAssets(), []);
  finish();
  await done;
  const job = f.store.getJob(id), [asset] = f.store.listAssets();
  assert.equal(job.status, "completed");
  assert.equal(asset.localPath, path.join(f.jobDir, "render.mp4"));
  assert.equal(asset.sizeBytes, first.length + last.length);
  assert.deepEqual(fs.readFileSync(asset.localPath), Buffer.concat([first, last]));
  assert.deepEqual(staging(f.root), []);
  const head = await getNativeMedia(f.store, id, "scope", { outputId: asset.id, limit: 1 });
  assert.match(head.mediaRevision, /^[a-f0-9]{64}$/);
  const bytes = await getNativeMedia(f.store, id, "scope", {
    outputId: asset.id, offset: first.length - 1, limit: 2, mediaRevision: head.mediaRevision,
  });
  assert.deepEqual(Buffer.from(bytes.data, "base64"), Buffer.from([7, 9]));
});

test("truncated, declared-large, and chunked-large files leave remote-only refs, never stale or partial local paths", async (t) => {
  const names = ["truncated.mp4", "declared.mp4", "chunked.mp4", "good.mp4"];
  const f = await useArchive(t, names, (name, _req, res) => {
    if (name === names[0]) {
      res.writeHead(200, { "Content-Length": 40 });
      res.write(Buffer.alloc(8), () => res.destroy());
    } else if (name === names[1]) {
      res.writeHead(200, { "Content-Length": 80 });
      res.flushHeaders();
      // No body: the declared limit should reject without waiting.
    } else if (name === names[2]) {
      res.write(Buffer.alloc(40));
      res.end(Buffer.alloc(40));
    } else {
      res.end("finished");
    }
  }, { fileBytes: 64 });
  fs.mkdirSync(f.jobDir);
  const old = path.join(f.jobDir, "01_truncated.mp4");
  fs.writeFileSync(old, "legacy bytes");
  await f.jobs.reconcileSingleJob(id);
  assert.equal(f.store.getJob(id).status, "completed");
  const outputs = f.store.getJob(id).outputs;
  assert.deepEqual(outputs.map(x => !!x.localPath), [false, false, false, true]);
  assert.deepEqual(outputs.map(x => x.filename), names);
  assert.deepEqual(fs.readdirSync(f.jobDir).sort(), ["01_truncated.mp4", "04_good.mp4"]);
  assert.equal(fs.readFileSync(old, "utf8"), "legacy bytes");
  assert.equal(fs.readFileSync(outputs[3].localPath, "utf8"), "finished");
  assert.deepEqual(staging(f.root), []);
});

test("concurrent files cannot exceed the aggregate archive budget", async (t) => {
  const f = await useArchive(t, ["a.mp4", "b.mp4", "c.mp4"], (_name, _req, res) => {
    res.end(Buffer.alloc(40, 1));
  }, { fileBytes: 64, jobBytes: 64 });
  await f.jobs.reconcileSingleJob(id);
  const outputs = f.store.getJob(id).outputs;
  assert.equal(outputs.length, 3);
  assert.equal(outputs.filter(x => x.localPath).length, 1);
  assert.equal(outputs.reduce((sum, x) => sum + (x.sizeBytes ?? 0), 0), 40);
  assert.equal(fs.readdirSync(f.jobDir).length, 1);
  assert.deepEqual(staging(f.root), []);
});

test("a redirected job directory is not used for archival", async (t) => {
  const f = await useArchive(t, ["render.mp4"], (_name, _req, res) => res.end("finished"));
  const otherJob = path.join(f.root, "other-job");
  fs.mkdirSync(otherJob);
  fs.writeFileSync(path.join(otherJob, "original.mp4"), "other job bytes");
  fs.symlinkSync(otherJob, f.jobDir, process.platform === "win32" ? "junction" : "dir");
  await f.jobs.reconcileSingleJob(id);
  assert.equal(f.store.getJob(id).status, "completed");
  assert.equal(f.store.getJob(id).outputs[0].localPath, undefined);
  assert.deepEqual(fs.readdirSync(otherJob), ["original.mp4"]);
  assert.deepEqual(staging(f.root), []);
});

test("competing stores publish one completed archive and release all staging folders", async (t) => {
  const f = await useArchive(t, ["render.mp4"], (_name, _req, res) => res.end("finished"));
  const store2 = new PluginStore(f.store.paths.dataDir);
  const manager2 = new JobManager(store2, new ComfyClient(f.url), new EventEmitter());
  await Promise.all([f.jobs.reconcileSingleJob(id), manager2.reconcileSingleJob(id)]);
  f.store.syncIfModifiedExternally();
  assert.equal(f.store.getJob(id).status, "completed");
  assert.deepEqual(fs.readdirSync(f.jobDir), ["render.mp4"]);
  assert.equal(f.store.listAssets().length, 1);
  assert.deepEqual(staging(f.root), []);
});

test("a competing remote-only writer cannot finish before the current archive owner", async (t) => {
  let finish;
  const f = await useArchive(t, ["render.mp4"], (_name, _req, res) => {
    res.write("the completed ");
    finish = () => res.end("output");
  });
  const takingTime = f.jobs.reconcileSingleJob(id);
  await until(() => finish && staging(f.root).length === 1);
  const store2 = new PluginStore(f.store.paths.dataDir);
  const competitor = new ComfyClient(f.url);
  let duplicateDownloads = 0;
  competitor.streamMedia = async () => {
    duplicateDownloads++;
    throw Error("simulated fast failure on this process");
  };
  const manager2 = new JobManager(store2, competitor, new EventEmitter());
  await manager2.reconcileSingleJob(id);
  assert.equal(duplicateDownloads, 0);
  assert.equal(store2.getJob(id).status, "running");
  assert.deepEqual(store2.listAssets(), []);
  finish();
  await takingTime;
  // A post-release attempt must re-read terminal status and not fetch again.
  await manager2.reconcileSingleJob(id);
  assert.equal(duplicateDownloads, 0);
  assert.equal(fs.readFileSync(store2.getJob(id).outputs[0].localPath, "utf8"), "the completed output");
  assert.deepEqual(staging(f.root), []);
});

for (const race of ["cancel", "endpoint switch"]) {
  test(`${race} during a stalled transfer aborts it and drops previously staged files`, async (t) => {
    const f = await useArchive(t, ["quick.mp4", "held.mp4"], (name, _req, res) => {
      if (name === "quick.mp4") res.end("first output");
      else res.write("incomplete output");
    });
    const run = f.jobs.reconcileSingleJob(id);
    await until(() => {
      const current = staging(f.root)[0];
      if (!current) return false;
      const ready = path.join(f.root, current, "ready", "01_quick.mp4");
      const partial = path.join(f.root, current, "pending", "1.part");
      return fs.existsSync(ready) && fs.existsSync(partial) && fs.statSync(partial).size > 0;
    });
    if (race === "cancel") f.ws.emit("execution_interrupted", { promptId });
    else {
      f.client.setEndpoint("http://127.0.0.1:1");
      f.client.setEndpoint(f.url);
    }
    await run;
    assert.equal(f.store.getJob(id).status, race === "cancel" ? "canceled" : "running");
    assert.deepEqual(f.store.listAssets(), []);
    assert.equal(fs.existsSync(f.jobDir), false);
    assert.deepEqual(staging(f.root), []);
  });
}

test("buffered preview, when tightened, refuses large bodies with an exact size only if known", async (t) => {
  const f = await useArchive(t, [], (name, _req, res) => {
    if (name === "known.mp4") {
      res.writeHead(200, { "Content-Length": 100 });
      res.flushHeaders();
    } else {
      res.write(Buffer.alloc(32));
      res.end(Buffer.alloc(32));
    }
  });
  await assert.rejects(f.client.viewMedia(ref("known.mp4"), 40), e =>
    e instanceof ComfyResponseTooLargeError && e.sizeBytes === 100);
  await assert.rejects(f.client.viewMedia(ref("unknown.mp4"), 40), e =>
    e instanceof ComfyResponseTooLargeError && e.sizeBytes === undefined);
});
