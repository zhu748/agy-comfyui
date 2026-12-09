import { z } from "zod";
import { JOB_TEXT_VIEW_KINDS, JOB_TEXT_VIEW_REVISION } from "../shared/job-text-view.js";
import { isTextOutputNodeId, TEXT_OUTPUT_LIMITS } from "../shared/text-output.js";

const revisionSchema=z.string().regex(JOB_TEXT_VIEW_REVISION);

/** Kept out of device and Sidecar bundles: only the MCP protocol advertises a Zod schema. */
export const jobTextViewSchema=z.strictObject({
  kind:z.enum(JOB_TEXT_VIEW_KINDS).optional(),
  nodeId:z.string().max(240).refine(isTextOutputNodeId).optional().describe("Exact node ID from this job's local text catalogue."),
  offset:z.number().int().min(0).max(TEXT_OUTPUT_LIMITS.maxUnits).optional().describe("A zero-based catalogue row index, or a UTF-16 offset within the retained text."),
  limit:z.number().int().min(1).max(TEXT_OUTPUT_LIMITS.chunkUnits).optional().describe("Maximum catalogue items (20) or text UTF-16 units (2–2048)."),
  revision:revisionSchema.optional().describe("Reuse the catalogue revision for list pages, or the selected node's revision for text chunks."),
  expectedRevision:revisionSchema.optional().describe("Compatibility synonym for revision; if both are provided they must match."),
});
