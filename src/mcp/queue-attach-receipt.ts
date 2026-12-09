import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

type QueueAttachEvidence = {
  endpoint: string;
  serial: number;
  connection: AbortSignal;
  scope: string;
  promptId: string;
};

export const queueAttachPromptId = /^[A-Za-z0-9_-]{8,128}$/;
const pattern = /^qar1\.([0-9a-f]{64})$/;

/** A receipt binds an already-authorized row selection; it is not a Studio credential. */
export function queueAttachReceipts() {
  const secret = randomBytes(32);
  const lifetimes = new WeakMap<AbortSignal, string>();
  function sign(target: QueueAttachEvidence) {
    let lifetime = lifetimes.get(target.connection);
    if (!lifetime) {
      lifetime = randomBytes(16).toString("hex");
      lifetimes.set(target.connection, lifetime);
    }
    return createHmac("sha256", secret).update(JSON.stringify([
      "agy-queue-attach-v1", lifetime, target.endpoint, target.serial, target.scope, target.promptId,
    ])).digest("hex");
  }
  return {
    issue(target: QueueAttachEvidence) {
      return target.connection.aborted ? undefined : `qar1.${sign(target)}`;
    },
    verify(target: QueueAttachEvidence, receipt: string) {
      const parsed = pattern.exec(receipt);
      return !!parsed && !target.connection.aborted &&
        timingSafeEqual(Buffer.from(parsed[1], "hex"), Buffer.from(sign(target), "hex"));
    },
  };
}
