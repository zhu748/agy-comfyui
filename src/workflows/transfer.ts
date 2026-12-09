import { parseWorkflowJson } from "./seed.js";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import path from "node:path";
import type { WorkflowRecord } from "../shared/types.js";
import type { PluginStore } from "../store/store.js";
import { buildWorkflowRecord, type AnalyzeContext } from "./analyze.js";
import {
  ensureWorkflowSkillPack,
  listSkillPackFiles,
  readSkillPackFile,
  writeSkillPackFile,
  validateSafeRelativeSkillPath,
} from "./skillpack.js";

const MAX_ZIP_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;

export function importWorkflowJson(
  store: PluginStore,
  rawWorkflow: Record<string, any>,
  options: {
    id?: string;
    name: string;
    category?: string;
    tags?: string[];
    description?: string;
    overwrite?: boolean;
    notes?: string;
    verified?: boolean;
  },
  ctx: AnalyzeContext = {},
): WorkflowRecord {
  const draft = buildWorkflowRecord({
    id: options.id,
    name: options.name,
    category: options.category,
    tags: options.tags,
    description: options.description,
    rawWorkflow,
    objectInfo: ctx.objectInfo,
    verified: options.verified,
    notes: options.notes,
  });

  // Never overwrite existing workflows unless explicitly requested
  const saved = store.upsertWorkflow(draft, {
    overwrite: Boolean(options.overwrite),
  });
  ensureWorkflowSkillPack(store.paths.skillsDir, saved);
  return saved;
}

export function exportWorkflowPresetZip(
  store: PluginStore,
  workflowId: string,
): {
  filename: string;
  buffer: Buffer;
} {
  const wf = store.getWorkflow(workflowId);
  if (!wf) {
    throw new Error(`Workflow "${workflowId}" not found.`);
  }
  ensureWorkflowSkillPack(store.paths.skillsDir, wf);

  const files: Record<string, Uint8Array> = {
    "meta.json": strToU8(
      JSON.stringify(
        {
          schemaVersion: 1,
          id: wf.id,
          name: wf.name,
          category: wf.category,
          tags: wf.tags,
          description: wf.description,
          sourceFormat: wf.sourceFormat,
          notes: wf.notes,
        },
        null,
        2,
      ),
    ),
    "workflow.json": strToU8(JSON.stringify(wf.rawWorkflow, null, 2)),
    "api_prompt.json": strToU8(JSON.stringify(wf.apiPrompt, null, 2)),
  };

  for (const rel of listSkillPackFiles(store.paths.skillsDir, wf.id)) {
    const content = readSkillPackFile(store.paths.skillsDir, wf.id, rel);
    files[`skill/${rel}`] = strToU8(content);
  }

  const zipped = zipSync(files, { level: 6 });
  return {
    filename: `${wf.id}-preset.zip`,
    buffer: Buffer.from(zipped),
  };
}

export function importWorkflowPresetZip(
  store: PluginStore,
  zipBuffer: Buffer,
  options: { nameOverride?: string; overwrite?: boolean } = {},
  ctx: AnalyzeContext = {},
): WorkflowRecord {
  if (zipBuffer.length > MAX_ZIP_UNCOMPRESSED_BYTES)
    throw new Error("Preset ZIP too large");
  let advertised = 0,
    count = 0;
  const unpacked = unzipSync(new Uint8Array(zipBuffer), {
    filter(file) {
      advertised += file.originalSize;
      if (advertised > MAX_ZIP_UNCOMPRESSED_BYTES || ++count > 512)
        throw new Error("Preset zip exceeds size or entry limit.");
      return true;
    },
  });
  let totalBytes = 0;

  for (const [entryPath, bytes] of Object.entries(unpacked)) {
    const norm = entryPath.replace(/\\/g, "/");
    if (
      path.isAbsolute(norm) ||
      norm.startsWith("../") ||
      norm.includes("/../") ||
      norm.includes("\0")
    ) {
      throw new Error(
        `SecurityError: Unsafe path entry "${entryPath}" in preset zip.`,
      );
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error("Preset zip exceeds maximum 20 MiB uncompressed limit.");
    }
  }

  let meta: {
    id?: string;
    name?: string;
    category?: string;
    tags?: string[];
    description?: string;
    notes?: string;
  } = {};
  if (unpacked["meta.json"]) {
    meta = JSON.parse(strFromU8(unpacked["meta.json"]));
  }

  const rawBytes = unpacked["workflow.json"] || unpacked["api_prompt.json"];
  if (!rawBytes) {
    throw new Error(
      "Invalid preset zip: missing workflow.json or api_prompt.json.",
    );
  }
  const rawWorkflow = parseWorkflowJson(strFromU8(rawBytes));

  // Validate all relative destinations before publishing a workflow; Windows aliases must not
  // silently replace each other and a rejected skill entry must not leave a phantom workflow.
  const skillEntries=new Map<string,Uint8Array>();
  const used=new Set<string>();
  for(const [entryPath,bytes] of Object.entries(unpacked)){
    const norm=entryPath.replace(/\\/g,"/");
    if(!norm.startsWith("skill/") || norm.endsWith("/"))continue;
    const rel=validateSafeRelativeSkillPath(norm.slice(6)), folded=rel.toLowerCase();
    if(used.has(folded))throw Error("Duplicate preset skill destination.");
    used.add(folded);skillEntries.set(rel,bytes);
  }
  for(const name of used){
    const parts=name.split("/");
    for(let i=1;i<parts.length;i++)if(used.has(parts.slice(0,i).join("/")))throw Error("Conflicting preset skill destinations.");
    if(name==="references" || name.startsWith("skill.md/") || name.startsWith("references/parameters.json/"))throw Error("Conflicting default skill destination.");
  }

  const saved = importWorkflowJson(
    store,
    rawWorkflow,
    {
      id: options.nameOverride ? undefined : meta.id,
      name: options.nameOverride || meta.name || meta.id || "Imported Preset",
      category: meta.category,
      tags: meta.tags,
      description: meta.description,
      notes: meta.notes,
      overwrite: options.overwrite,
    },
    ctx,
  );

  for (const [rel,bytes] of skillEntries)
    writeSkillPackFile(store.paths.skillsDir,saved.id,rel,strFromU8(bytes));

  return saved;
}
