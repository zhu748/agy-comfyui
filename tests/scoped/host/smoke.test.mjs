/** Exercising the standalone release diagnostic against simulated ComfyUI, not Windows/GPU. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { smokeInfo as info, smokePNG as png } from "./smoke-fixtures.mjs";
import { mock } from "../engine/mock.mjs";
const exec = promisify(execFile),
  root = fileURLToPath(new URL("../../../", import.meta.url)),
  tool = path.join(process.env.AGY_BUNDLE_DIR || root, "scripts/windows/smoke.mjs");
async function fixture(t) {
  const base = await mkdtemp(path.join(tmpdir(), "agy-winsmoke-test-")),
    old = path.join(base, "existing"),
    tmp = path.join(base, "temp");
  await mkdir(old);
  await mkdir(tmp);
  await writeFile(path.join(old, "sentinel"), "keep");
  t.after(async () => {
    try {
      assert.deepEqual(await readdir(old), ["sentinel"]);
      assert.equal(await readFile(path.join(old, "sentinel"), "utf8"), "keep");
      assert.deepEqual(await readdir(tmp), []);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
  return (...args) =>
    exec(process.execPath, [tool, ...args], {
      env: { ...process.env, AGY_COMFY_HOME: old, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
      cwd: base,
      timeout: 18000,
      windowsHide: true,
    });
}
test("smoke command read-only inventories real stdio + mock ComfyUI, never submits/installs/opens sidecar", async (t) => {
  const run = await fixture(t),
    m = await mock({ objectInfo: info });
  t.after(() => m.stop());
  const out = await run("--url", m.base);
  assert.match(out.stdout, /PASS 本机 ComfyUI HTTP \+ WebSocket/);
  assert.match(out.stdout, /checkpoints 含 1/);
  assert.match(out.stdout, /只读模式/);
  assert.ok(m.wsCount);
  assert.equal(m.requests.filter((s) => s.startsWith("POST")).length, 0);
  assert.ok(!out.stdout.includes("fixture.safetensors"));
});
test("smoke --generate submits exactly one fixed card, returns owned file and checks its complete PNG", async (t) => {
  const run = await fixture(t);
  const m = await mock({
    objectInfo: info,
    onSubmit(state, id, d) {
      const prefix = d.prompt["2"].inputs.filename_prefix;
      assert.match(prefix, /^agy-studio\/smoke-[0-9a-f-]+$/);
      const filename = prefix.slice("agy-studio/".length) + "_00001_.png";
      state.media.set(filename, png(128, 96));
      setTimeout(() => {
        state.event(id, "execution_start");
        state.event(id, "executing", { node: "1" });
      }, 20);
      setTimeout(() => {
        state.finish(id, {
          outputs: { 2: { images: [{ filename, subfolder: "agy-studio", type: "output" }] } },
        });
      }, 75);
    },
  });
  t.after(() => m.stop());
  const out = await run("--url", m.base, "--generate");
  assert.match(out.stdout, /PASS 收到任务成功终态/);
  assert.match(out.stdout, /PASS 已校验完整 PNG 色卡，尺寸 128×96/);
  assert.match(out.stdout, /不测试采样步数/);
  assert.equal(m.posts.length, 1);
  assert.deepEqual(
    Object.values(m.posts[0].prompt)
      .map((n) => n.class_type)
      .sort(),
    ["EmptyImage", "SaveImage"],
  );
  assert.ok(!m.requests.some((x) => x.startsWith("POST /upload") || x.startsWith("DELETE")));
});
test("smoke refuses a 128x96 PNG containing the wrong color and does not submit again", async (t) => {
  const run = await fixture(t);
  const m = await mock({
    objectInfo: info,
    onSubmit(state, id, d) {
      const filename = d.prompt["2"].inputs.filename_prefix.split("/").at(-1) + "_00001_.png";
      state.media.set(filename, png(128, 96, [40, 41, 45]));
      setTimeout(() => state.finish(id, {
        outputs: { 2: { images: [{ filename, subfolder: "agy-studio", type: "output" }] } },
      }), 60);
    },
  });
  t.after(() => m.stop());
  await assert.rejects(run("--url", m.base, "--generate"),
    e => e.code === 1 && /不是此次预期的完整 128×96 RGB 色卡/.test(e.stderr) && /不会自动重试/.test(e.stdout));
  assert.equal(m.posts.length, 1);
});
test("non-local or unavailable service fails explicitly; a denied prompt is not retried", async (t) => {
  const run = await fixture(t);
  await assert.rejects(
    run("--url", "http://192.0.2.1"),
    (e) => e.code === 1 && /FAIL/.test(e.stderr) && !e.stdout.includes("握手"),
  );
  const m = await mock({ objectInfo: info, badPrompt: true });
  const url = m.base;
  try {
    await assert.rejects(
      run("--url", url, "--generate"),
      (e) => e.code === 1 && /FAIL/.test(e.stderr) && /不会自动重试/.test(e.stdout),
    );
    assert.equal(m.requests.filter((x) => x === "POST /prompt").length, 1);
  } finally {
    await m.stop();
  }
  await assert.rejects(run("--url", url), (e) => e.code === 1 && /FAIL comfyui_connect/.test(e.stderr));
});
