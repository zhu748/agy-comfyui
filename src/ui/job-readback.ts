import type { ComfyJob, UiLanguage } from "../shared/types.js";
import { t } from "./i18n.js";

/** A local job snapshot and the device probe have independent provenance.
 * Older hosts may supply only the snapshot; it cannot verify a device read. */
export function jobReadbackFeedback(
  receipt: unknown,
  job: Pick<ComfyJob, "status" | "pendingTerminalOutputs">,
  readPartial: boolean,
  lang: UiLanguage,
): string {
  const evidence = receipt && typeof receipt === "object" ? receipt as Record<string, unknown> : {};
  if (evidence.status === "not_checked") {
    if (evidence.reason === "original_device_not_selected") return t(lang, "readbackOriginalDevice");
    if (evidence.reason === "archived_terminal") return t(lang, "readbackArchived");
  }
  if (evidence.status === "unavailable") {
    if (evidence.reason === "endpoint_changed") return t(lang, "readbackDeviceChanged");
    if (evidence.reason === "device_read_failed") return t(lang, "readbackFailed");
  }
  if (evidence.status === "inconclusive") return t(lang, readPartial ? "partialOutputsPending" : "stillUnresolved");
  if (evidence.status === "observed") {
    if (evidence.source === "device_queue") {
      if (evidence.observedStatus === "queued") return t(lang, "readbackQueued");
      if (evidence.observedStatus === "running") return t(lang, "readbackRunning");
    }
    if (evidence.source === "device_history" &&
      ["completed", "failed", "canceled"].includes(String(evidence.observedStatus))) {
      if (evidence.observedStatus === "completed" && evidence.outputsPending === true && job.status !== "completed")
        return t(lang, "successOutputsPending");
      if (readPartial && evidence.observedStatus === job.status)
        return t(lang, job.pendingTerminalOutputs ? "partialOutputsPending" : "partialOutputsChecked");
      if (!readPartial) return t(lang, "reconciled");
    }
  }
  return t(lang, "readbackMissing");
}
