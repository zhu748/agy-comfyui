import { parseWorkflowJson } from "./seed.js";
import { strToU8, unzipSync, zipSync } from "fflate";
import path from "node:path";
import type { WorkflowRecord } from "../shared/types.js";
import type { PluginStore } from "../store/store.js";
import { buildWorkflowRecord, type AnalyzeContext } from "./analyze.js";
import {
  ensureWorkflowSkillPack,
  MAX_SKILL_FILE_BYTES,
  listSkillPackFiles,
  preflightWorkflowSkillPack,
  readSkillPackFile,
  writeSkillPackFile,
  validateSafeRelativeSkillPath,
} from "./skillpack.js";

const MAX_ZIP_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 512;
const PRESET_ROOT_FILES = new Set(["meta.json", "workflow.json", "api_prompt.json"]);
type PresetMeta = Pick<WorkflowRecord, "id" | "name" | "category" | "tags" | "description" | "notes">;

function presetText(bytes: Uint8Array, field: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: field.startsWith("skill/") }).decode(bytes);
  } catch {
    throw Error(`Preset ${field} must be valid UTF-8 text.`);
  }
}

function readPresetMeta(bytes: Uint8Array): Partial<PresetMeta> {
  if (bytes.length > 256 * 1024) throw Error("Preset metadata is too large.");
  const value = JSON.parse(presetText(bytes, "meta.json"));
  if (!value || typeof value !== "object" || Array.isArray(value) || (value.schemaVersion !== undefined && value.schemaVersion !== 1))
    throw Error("Invalid preset metadata or unsupported schema version.");
  const meta: Partial<PresetMeta> = {};
  for (const key of ["id", "name", "category", "description", "notes"] as const) {
    const text = value[key];
    if (text === undefined) continue;
    const max = key === "description" || key === "notes" ? 16_384 : 512;
    if (typeof text !== "string" || text.length > max || text.includes("\0"))
      throw Error("Invalid preset metadata field: " + key);
    meta[key] = text;
  }
  if (value.tags !== undefined) {
    if (!Array.isArray(value.tags) || value.tags.length > 128 || value.tags.some((tag: unknown) => typeof tag !== "string" || tag.length > 512 || tag.includes("\0")))
      throw Error("Invalid preset metadata field: tags");
    meta.tags = value.tags;
  }
  return meta;
}

function archivePath(name: string): string {
  const norm = name.replace(/\\/g, "/");
  const parts = norm.replace(/\/$/, "").split("/");
  if (name.length > 600 || !norm || path.isAbsolute(norm) || /^[a-z]:/i.test(norm) ||
    parts.some(part => !part || part === "." || part === ".." || /[\x00-\x1f\x7f]/.test(part)))
    throw Error(`SecurityError: Unsafe path entry "${name.slice(0, 120)}" in preset zip.`);
  return norm;
}


/** Use one portable namespace for files and their parent directories. A
 * pair such as docs/a.txt and Docs/b.txt has distinct leaf paths but merges
 * on Windows; the same pack must not have two layouts on different hosts. */
function assertPortableSkillPaths(paths: Iterable<string>): void {
  const seen = new Map<string, { path: string; file: boolean }>();
  for (const rel of new Set(["SKILL.md", "references/parameters.json", ...paths])) {
    const parts = rel.split("/");
    let prefix = "";
    for (const [i, part] of parts.entries()) {
      prefix += (i ? "/" : "") + part;
      const folded = prefix.toLowerCase(), file = i === parts.length - 1;
      const prior = seen.get(folded);
      if (prior && (prior.path !== prefix || prior.file !== file))
        throw Error("Conflicting preset skill destinations: use one exact spelling for each directory and file.");
      if (!prior) seen.set(folded, { path: prefix, file });
    }
  }
}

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
    executionWorkflow?: Record<string, any>;
    skillFiles?: ReadonlyMap<string, string>;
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
    executionWorkflow: options.executionWorkflow,
    objectInfo: ctx.objectInfo,
    verified: options.verified,
    notes: options.notes,
  });

  // Never overwrite existing workflows unless explicitly requested
  const skillFiles = options.skillFiles ?? new Map<string, string>();
  const saved = store.upsertWorkflow(draft, {
    overwrite: Boolean(options.overwrite),
    prepare: row => preflightWorkflowSkillPack(store.paths.skillsDir, row.id, skillFiles.keys()),
  });
  try {
    ensureWorkflowSkillPack(store.paths.skillsDir, saved);
    for (const [rel, text] of skillFiles)
      writeSkillPackFile(store.paths.skillsDir, saved.id, rel, text);
  } catch (cause) {
    // The graph is committed. Do not blindly roll back files or delete the ID:
    // another process may already have edited the existing pack or workflow.
    throw Error(`工作流已保存（ID: ${saved.id}），但技能包可能只写入了一部分。请核对该 ID 的原有参考和本机写入权限；备份后仅补入缺少的参考，不要直接重试导入。 ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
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

  const paths = listSkillPackFiles(store.paths.skillsDir, wf.id);
  assertPortableSkillPaths(paths);
  const rootEntries = Object.values(files);
  let total = rootEntries.reduce((sum, bytes) => sum + bytes.byteLength, 0);
  const tooLarge = () => Error("Preset zip exceeds size or entry limit.");
  if (rootEntries.length + paths.length > MAX_ZIP_ENTRIES || total > MAX_ZIP_UNCOMPRESSED_BYTES)
    throw tooLarge();
  for (const rel of paths) {
    const content = readSkillPackFile(store.paths.skillsDir, wf.id, rel);
    // Do not retain or continue reading the rest of an oversized preset.
    total += Buffer.byteLength(content, "utf8");
    if (total > MAX_ZIP_UNCOMPRESSED_BYTES) throw tooLarge();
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
  let advertised = 0;
  let count = 0;
  const entryNames = new Set<string>();
  const unpacked = unzipSync(new Uint8Array(zipBuffer), {
    filter(file) {
      advertised += file.originalSize;
      if (advertised > MAX_ZIP_UNCOMPRESSED_BYTES || ++count > MAX_ZIP_ENTRIES)
        throw Error("Preset zip exceeds size or entry limit.");
      const name = archivePath(file.name);
      const folded = name.toLowerCase();
      if (entryNames.has(folded)) throw Error("Duplicate preset archive path.");
      entryNames.add(folded);
      if (PRESET_ROOT_FILES.has(folded) && name !== folded)
        throw Error("Preset metadata and graph filenames must use their canonical names.");
      return PRESET_ROOT_FILES.has(name) || name.startsWith("skill/") && !name.endsWith("/");
    },
  });
  const totalBytes = Object.values(unpacked).reduce((sum, bytes) => sum + bytes.byteLength, 0);
  if (totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES)
    throw Error("Preset zip exceeds maximum 20 MiB uncompressed limit.");

  const meta = unpacked["meta.json"] ? readPresetMeta(unpacked["meta.json"]) : {};
  const source = unpacked["workflow.json"], execution = unpacked["api_prompt.json"];
  if (!source && !execution)
    throw Error("Invalid preset zip: missing workflow.json or api_prompt.json.");
  const rawWorkflow = parseWorkflowJson(presetText((source ?? execution)!, source ? "workflow.json" : "api_prompt.json"));
  // Keep the original canvas for round-trip editing, while importing the exact
  // effective API graph (including changes made in Studio) when the pack has it.
  const executionWorkflow = execution && parseWorkflowJson(presetText(execution, "api_prompt.json"));

  // Validate all relative destinations before publishing a workflow; Windows aliases must not
  // silently replace each other and a rejected skill entry must not leave a phantom workflow.
  const skillEntries = new Map<string, string>();
  const used=new Set<string>();
  for(const [entryPath,bytes] of Object.entries(unpacked)){
    const norm = archivePath(entryPath);
    if(!norm.startsWith("skill/") || norm.endsWith("/"))continue;
    const safeRel = validateSafeRelativeSkillPath(norm.slice(6)), folded = safeRel.toLowerCase();
    const rel = folded === "skill.md" ? "SKILL.md" :
      folded === "references/parameters.json" ? "references/parameters.json" : safeRel;
    if(used.has(folded))throw Error("Duplicate preset skill destination.");
    if (bytes.byteLength > MAX_SKILL_FILE_BYTES) throw Error("Preset skill file is larger than 1 MiB.");
    const text = presetText(bytes, norm);
    if (text.includes("\0")) throw Error("Preset skill file must be UTF-8 text.");
    used.add(folded);
    skillEntries.set(rel, text);
  }
  assertPortableSkillPaths(skillEntries.keys());
  // This index must describe the imported ID and actual graph, not a stale attachment.
  skillEntries.delete("references/parameters.json");
  return importWorkflowJson(
    store,
    rawWorkflow,
    {
      id: options.nameOverride ? undefined : meta.id,
      name: options.nameOverride || meta.name || meta.id || "Imported Preset",
      category: meta.category,
      tags: meta.tags,
      description: meta.description,
      notes: meta.notes,
      executionWorkflow,
      skillFiles: skillEntries,
      overwrite: options.overwrite,
    },
    ctx,
  );

}
