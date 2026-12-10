import test from "node:test";
import assert from "node:assert/strict";
import {
  classifySubmission,
  jobSubmissionState,
  recordedRejection,
  refusedBeforeSubmission,
  workflowIntentIdentity,
} from "../src/ui/submission-recovery.js";

test("a workflow's original retry identity is stable for the same request, but not edited parameters, batch options, version or endpoint", () => {
  const version = "2026-05-30T00:00:00.000Z";
  const endpoint = "http://localhost:8188";
  const request = {
    action: "run", workflowId: "workflow", idempotencyKey: "key",
    params: { seed: "18446744073709551614", steps: 22 },
    batchCount: 2, startPaused: true,
  };
  const original = workflowIntentIdentity(request, version, endpoint);
  assert.equal(workflowIntentIdentity({ ...request, params: { steps: 22, seed: request.params.seed } }, version, endpoint), original);
  for (const altered of [
    { ...request, params: { ...request.params, seed: "18446744073709551615" } },
    { ...request, batchCount: 3 },
    { ...request, startPaused: false },
    { ...request, outputNodes: ["2"] },
  ]) assert.notEqual(workflowIntentIdentity(altered, version, endpoint), original);
  assert.notEqual(workflowIntentIdentity(request, "2026-06-01T00:00:00.000Z", endpoint), original);
  assert.notEqual(workflowIntentIdentity(request, version, "http://localhost:8189"), original);
});

test("plan refusal releases the form only when there is no reservation or attempted upload", () => {
  const refused = { code: "WORKFLOW_PLAN_CHANGED", submitted: false };
  assert.equal(refusedBeforeSubmission(refused), true);
  assert.equal(refusedBeforeSubmission({ ...refused, code: "INVALID_LOAD_AREA" }), true);
  for (const evidence of [
    { reservationRetained: true }, { mediaUploadAttempted: true }, { pendingConfirmation: true },
    { jobIds: ["job_existing"] }, { submitted: true }, { submitted: undefined },
  ]) assert.equal(refusedBeforeSubmission({ ...refused, ...evidence }), false);
});

test("a proven structured retry rejection carries the exact job; incomplete or ambiguous replies cannot resolve it", () => {
  const rejected = { job: { id: "rejected", submissionStatus: "rejected", error: { message: "invalid model" } } };
  assert.equal(recordedRejection(rejected), rejected);
  assert.equal(jobSubmissionState(rejected), "rejected");
  for (const reply of [
    null, "transport failure", { jobIds: ["reservation"] }, { ...rejected, found: false },
    { ...rejected, ambiguous: true }, { job: { submissionStatus: "rejected" } },
    { job: { id: "accepted", submissionStatus: "accepted" } },
  ]) assert.equal(recordedRejection(reply), undefined);
  const unconfirmed = { job: { id: "unknown", submissionStatus: "unconfirmed" } };
  assert.deepEqual(classifySubmission(unconfirmed), { state: "recorded", jobId: "unknown" });
  assert.equal(jobSubmissionState(unconfirmed), "unconfirmed");
  assert.equal(jobSubmissionState({ job: { id: "legacy", status: "unresolved" } }), "unconfirmed");
  assert.equal(jobSubmissionState({ job: { id: "first-accepted" }, pendingConfirmation: true }), "unconfirmed");
});
