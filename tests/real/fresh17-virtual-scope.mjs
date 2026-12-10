import assert from "node:assert/strict";
import { scopedWidthCanvas, siblingOnlyCanvas, widthsByOutput } from "../fresh17-workflow-set-scope.fixture.mjs";

export async function assertScopedCanvasWidths({ call, read, endpoint, imageScript }) {
  const expected = { root: 64, first: 24, second: 48 };
  const history = async () => (await read("/api/history")).json();
  const queue = async () => (await read("/api/queue")).json();
  const before = Object.keys(await history()).sort();
  const priorQueue = await queue();
  const invalid = await call("validate_workflow", {
    workflowJson: siblingOnlyCanvas(), checkRemoteServer: true, expectedComfyUrl: endpoint,
  });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.issues.some(i => i.code === "INVALID_WORKFLOW" && /nearest visible scope/.test(i.message)));
  assert.deepEqual(Object.keys(await history()).sort(), before);
  assert.deepEqual(await queue(), priorQueue);
  const result = await call("import_workflow", {
    workflowJson: scopedWidthCanvas(), name: "Scoped canvas instance widths", autoValidate: true,
  });
  assert.equal(result.imported, true);
  assert.equal(result.validation.valid, true);
  const pin = {
    workflowId: result.workflow.id, expectedWorkflowUpdatedAt: result.workflow.updatedAt, expectedComfyUrl: endpoint,
  };
  const { apiPrompt } = await call("get_workflow", { ...pin, includePromptGraph: true });
  assert.deepEqual(widthsByOutput(apiPrompt), expected);
  assert.deepEqual(Object.keys(await history()).sort(), before);
  const { job } = await call("run_workflow", { ...pin, mode: "async", idempotencyKey: "fresh17-scoped-widths" });
  assert.equal((await call("wait_job", { jobId: job.id, timeoutSec: 30 })).job.status, "completed");
  const rows = await history();
  assert.deepEqual(Object.keys(rows).sort(), [...before, job.promptId].sort());
  const exact = rows[job.promptId];
  assert.equal(exact.prompt[3].agy_job_id, job.id);
  assert.deepEqual(widthsByOutput(exact.prompt[2]), expected);
  assert.deepEqual(Object.keys(exact.outputs).sort(), ["5", "7", "9"]);
  for (const [nodeId, images] of Object.entries(exact.outputs)) {
    const prefix = exact.prompt[2][nodeId].inputs.filename_prefix;
    const width = expected[prefix];
    const bytes = Buffer.from(await (await read("/api/view?" + new URLSearchParams(images.images[0]))).arrayBuffer());
    const rgb = imageScript("from PIL import Image; import io,sys; im=Image.open(io.BytesIO(sys.stdin.buffer.read())); assert im.size==(" + width +
      ",12) and im.mode=='RGB'; sys.stdout.buffer.write(im.tobytes())", bytes);
    assert.deepEqual(rgb, Buffer.alloc(width * 12 * 3));
  }
  console.log("PASS real scoped canvas: one pinned CPU job; repeated subgraphs and root produced exact black RGB PNGs (24×12, 48×12, 64×12); disallowed sibling lookup left queue/history unchanged.");
}
