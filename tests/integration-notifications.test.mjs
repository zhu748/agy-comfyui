import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { PluginStore } from "../.test-dist/store/store.js";
import { JobManager } from "../.test-dist/jobs/job-manager.js";
import { ComfyClient } from "../.test-dist/comfyui/client.js";
import { ComfyWsMonitor } from "../.test-dist/comfyui/ws-monitor.js";
import { ComfySidecarDaemon } from "../.test-dist/sidecar/main.js";
import {
  createNativeBindTicket,
  acceptNativeTicket,
  configureShared,
} from "../.test-dist/scoped/service/classic-route.js";
import { mock } from "./scoped/engine/mock.mjs";
import { smokeInfo } from "./scoped/host/smoke-fixtures.mjs";
const graph = JSON.parse(
  await fs.readFile(new URL("../examples/01-local-smoke.api.json", import.meta.url)),
);
const until = async (pred) => {
  const deadline = Date.now() + 6000;
  while (!(await pred())) {
    if (Date.now() > deadline) throw Error("Test event did not arrive before timeout");
    await wait(20);
  }
};
async function setup(t, bin) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-native-delivery-")),
    dir = path.join(root, "native");
  const old = Object.fromEntries(
    ["AGY_COMFY_HOME", "AGY_COMFYUI_NO_POINTER", "NODE_OPTIONS"].map((k) => [k, process.env[k]]),
  );
  process.env.AGY_COMFY_HOME = path.join(root, "private");
  process.env.AGY_COMFYUI_NO_POINTER = "1";
  const real = await mock({ objectInfo: smokeInfo }),
    store = new PluginStore(dir);
  store.updateSettings({ autoDetect: false, comfyUrl: real.base });
  const ws = new ComfyWsMonitor({ httpUrl: real.base }),
    manager = new JobManager(store, new ComfyClient(real.base), ws);
  const logfile = path.join(root, "inert-local-recipient.jsonl");
  // A real child process, but NEVER the host agentapi. Preload only handles these terminal stub argv.
  const stub = path.join(root, "inert.cjs");
  await fs.writeFile(
    stub,
    bin === "stubborn"
      ? `if (require('node:path').basename(process.argv[1] || '') === 'send-message') { process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(logfile)}, String(process.pid)); setInterval(() => {}, 1000); }`
      : `if(['send-message','new-conversation'].includes(require('node:path').basename(process.argv[1]||''))){require('node:fs').appendFileSync(${JSON.stringify(logfile)},JSON.stringify(process.argv.slice(1))+'\\n');process.exit(${bin === "unknown" ? 7 : 0});}`,
  );
  process.env.NODE_OPTIONS = (old.NODE_OPTIONS || "") + " --require " + JSON.stringify(stub);
  const daemon = new ComfySidecarDaemon({
    dataDir: dir,
    agentApiBin: bin === "missing" ? path.join(root, "does-not-exist") : process.execPath,
    reconcileIntervalMs: 120000,
  });
  t.after(async () => {
    daemon.stop();
    ws.stop();
    await real.stop();
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  async function bind() {
    const { ticket } = await createNativeBindTicket();
    await acceptNativeTicket(ticket, "native-chat");
  }
  const set = (on) => store.updateSettings({ notifyMode: on ? "sidecar_send_message" : "none" });
  const submit = () =>
    manager.submitWorkflow({
      workflowName: "test",
      mode: "async",
      prompt: graph,
      conversationId: "native-chat",
      studioScope: "h:fake-integration-scope",
    });
  const lines = async () =>
    JSON.parse(
      "[" +
        (await fs.readFile(logfile, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).join(",") +
        "]",
    );
  return { real, store, daemon, manager, submit, bind, set, lines, logfile };
}
test("native submission snapshots local+UI consent: off→on, revoke→rebind, no-plan old records never send", async (t) => {
  const f = await setup(t);
  await f.bind();
  f.set(false);
  const off = await f.submit();
  assert.equal(off.noticePlan, undefined);
  f.set(true);
  const before = f.store.finishJob({ ...off, status: "completed" });
  assert.equal((await f.daemon.handleTerminalJob(before)).reason, "not_armed_at_submission");
  const a = await f.submit();
  assert.ok(a.noticePlan);
  f.set(false);
  f.set(true);
  const after = f.store.finishJob({ ...a, status: "completed" });
  assert.equal((await f.daemon.handleTerminalJob(after)).reason, "local_route_required");
  const b = await f.submit();
  await configureShared("off");
  await f.bind();
  const rebinding = f.store.finishJob({ ...b, status: "completed" });
  assert.equal((await f.daemon.handleTerminalJob(rebinding)).reason, "local_route_required");
  assert.deepEqual(await f.lines(), []);
});
test("authorized canceled job wakes observer from atomic store event (120s fallback), one receipt and accepted outcome across restart", async (t) => {
  const f = await setup(t);
  await f.bind();
  f.set(true);
  await f.daemon.start();
  const j = await f.submit();
  assert.ok(j.noticePlan);
  const start = performance.now();
  f.store.finishJob({ ...j, status: "canceled" }); // confirmed terminal transition from the separate writer
  await until(() => {
    f.store.syncIfModifiedExternally();
    return f.store.getJob(j.id)?.notificationDelivery?.status === "accepted";
  });
  const elapsed = performance.now() - start,
    lines = await f.lines();
  assert.equal(lines.length, 1);
  assert.match(lines[0].at(-1), /canceled/);
  assert.match(lines[0].at(-1), /[0-9a-f]{48}/);
  assert.ok(!lines[0].at(-1).includes("fake-integration-scope"));
  f.daemon.stop();
  await f.daemon.start();
  assert.equal((await f.daemon.handleTerminalJob(f.store.getJob(j.id))).dispatched, false);
  assert.equal((await f.lines()).length, 1);
  t.diagnostic(
    "Controlled cross-writer terminal-store rename → recorded child-process acceptance: " +
      elapsed.toFixed(1) +
      " ms; not Antigravity Desktop delivery latency",
  );
});
test("missing agentapi persists not_sent vs accepted; recorded attempt is not re-dispatched", async (t) => {
  const f = await setup(t, "missing");
  await f.bind();
  f.set(true);
  const j = await f.submit();
  f.daemon.store.syncIfModifiedExternally();
  const ended = f.store.finishJob({ ...j, status: "failed" });
  const r = await f.daemon.handleTerminalJob(ended);
  assert.equal(r.reason, "agentapi_missing");
  f.store.syncIfModifiedExternally();
  assert.deepEqual(Object.keys(f.store.getJob(j.id).notificationDelivery).sort(), [
    "at",
    "reason",
    "status",
  ]);
  assert.equal(f.store.getJob(j.id).notificationDelivery.status, "not_sent");
  assert.equal((await f.daemon.handleTerminalJob(ended)).reason, "already_notified");
  assert.deepEqual(await f.lines(), []);
});

test("a nonzero host exit is an ambiguous handoff, distinct from missing executable: never replay", async (t) => {
  const f = await setup(t, "unknown");
  await f.bind();
  f.set(true);
  const j = await f.submit();
  const end = f.store.finishJob({ ...j, status: "completed" });
  assert.equal((await f.daemon.handleTerminalJob(end)).reason, "agentapi_exit_or_timeout");
  f.store.syncIfModifiedExternally();
  assert.equal(f.store.getJob(j.id).notificationDelivery.status, "unknown");
  assert.equal((await f.daemon.handleTerminalJob(end)).reason, "already_notified");
  assert.equal((await f.lines()).length, 1);
});

test("stopping the native Sidecar reaps a local receiver that ignores SIGTERM", { skip: process.platform === "win32" }, async (t) => {
  const f = await setup(t, "stubborn");
  await f.bind();
  f.set(true);
  const j = await f.submit();
  const end = f.store.finishJob({ ...j, status: "completed" });
  const delivery = f.daemon.handleTerminalJob(end);
  let child;
  try {
    await until(async () => {
      child = Number(await fs.readFile(f.logfile, "utf8").catch(() => ''));
      return child > 0;
    });
    await f.daemon.stop();
    assert.throws(() => process.kill(child, 0), { code: 'ESRCH' }, "Sidecar shutdown must not leave the receiver running");
    assert.equal((await delivery).dispatched, false);
    f.store.syncIfModifiedExternally();
    const row = f.store.getJob(j.id);
    assert.equal(row.notificationDelivery.status, "unknown", "interruption cannot prove whether the receiver acted");
    assert.equal((await f.daemon.handleTerminalJob(row)).reason, "already_notified");
  } finally {
    if (child) try { process.kill(child, 'SIGKILL'); } catch {}
    await delivery;
  }
});
