import { validReferenceName } from './reference-name.js';
import fs from "node:fs";
import path from "node:path";
import type { WorkflowRecord } from "../shared/types.js";
import { assertPathAuthorized, atomicWriteFile, atomicWriteJson, sanitizeSlug } from "../config/paths.js";

/** Native GitHub packs support nested paths; legacy imports also admit safe CJK/spaces in a reference basename. */
export function validateSafeRelativeSkillPath(relPath: string): string {
  const fail=()=>{throw Error("SecurityError: Invalid workflow skill file path.");};
  if(typeof relPath!=="string" || !relPath || relPath.length>512) return fail();
  const normalized=relPath.replace(/\\/g,"/");
  const parts=normalized.split("/");
  if(parts.some(p=>!p || p==="." || p===".." || p.length>180 || /[. ]$/.test(p) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(p))) return fail();
  if(!parts.every(p=>/^[a-z0-9._-]+$/i.test(p)) && !(parts.length===2 && parts[0]==="references" && validReferenceName(parts[1]))) return fail();
  return normalized;
}

export function validateSkillReferenceImports(notes?: string, references?: Record<string,string>): void {
  const textOk=(s:unknown,max:number)=>typeof s==="string" && s.length<=max && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s);
  if(notes!==undefined && !textOk(notes,16384)) throw Error("工作流备注格式无效或超过 16384 字符。");
  if(references===undefined)return;
  if(!references || typeof references!=="object" || Array.isArray(references) || Object.keys(references).length>16)throw Error("工作流参考资料最多 16 项。");
  const names=new Set(["parameters.md","parameters.json","notes.md"]);
  for(const [n,v] of Object.entries(references)){
    if(!validReferenceName(n) || names.has(n.toLowerCase()) || !textOk(v,8192))throw Error("参考文件名或正文无效、重复或保留。");
    names.add(n.toLowerCase());
  }
}

export function writeWorkflowReferenceImports(skillsRootDir:string,workflowId:string,notes?:string,references?:Record<string,string>):void {
  validateSkillReferenceImports(notes,references);
  if(notes!==undefined && notes.length)writeSkillPackFile(skillsRootDir,workflowId,"references/notes.md",notes);
  for(const [n,body] of Object.entries(references??{}))writeSkillPackFile(skillsRootDir,workflowId,"references/"+n,body);
}

export function getWorkflowSkillDir(skillsRootDir: string, workflowId: string): string {
  const safeId = sanitizeSlug(workflowId, "workflow");
  return assertPathAuthorized(path.join(skillsRootDir, safeId), [skillsRootDir]);
}

export function generateDefaultSkillMarkdown(wf: WorkflowRecord): string {
  const skillName = `wf-${sanitizeSlug(wf.id, "workflow")}`;
  const paramRows = wf.params
    .map(
      (p) =>
        `| \`${p.key}\` | ${p.labelZh} | ${p.valueType} | \`${String(p.defaultValue ?? "")}\` | ${p.nodeType}#${p.nodeId} |`,
    )
    .join("\n");

  const loadRows = wf.loadArea
    .map((l) => `- \`${l.slotId}\` (${l.mediaType}): 对应节点 \`${l.nodeType}#${l.nodeId}\` 输入 \`${l.inputName}\``)
    .join("\n");

  return `---
name: ${skillName}
description: ${wf.name} 工作流专属技能说明。当使用工作流 "${wf.id}" 生成或编辑内容时自动参考本技能参数与注意事项。
---

# ${wf.name} (\`${wf.id}\`)

- **类别**: ${wf.category}
- **原始格式**: ${wf.sourceFormat.toUpperCase()}
- **节点数**: ${Object.keys(wf.apiPrompt).length}

## 简介

${wf.description}

## 可覆盖参数

| 参数 Key | 说明 | 类型 | 默认值 | 目标节点 |
| --- | --- | --- | --- | --- |
${paramRows || "| (无自动提取参数) | — | — | — | — |"}

${loadRows ? `## 媒体输入槽位 (Load Area)\n\n${loadRows}\n` : ""}
## 执行建议

- 优先调用 \`comfyui_run_workflow\` 并只传入需要修改的参数（例如 \`positive_prompt\`、\`seed\`、\`steps\`），保留已验证的工作流结构。
- 若使用 \`seed: -1\`，插件会自动生成安全随机种子。
- 图片快捷生成可使用 \`mode: "sync"\`；视频或大分辨率批量生成请使用 \`mode: "async"\` 或 \`comfyui_wait_job\`。
`;
}

export function ensureWorkflowSkillPack(skillsRootDir: string, wf: WorkflowRecord): {
  dir: string;
  skillMdPath: string;
  created: boolean;
} {
  const dir = getWorkflowSkillDir(skillsRootDir, wf.id);
  const refsDir = path.join(dir, "references");
  fs.mkdirSync(refsDir, { recursive: true });

  const skillMdPath = path.join(dir, "SKILL.md");
  let created = false;
  if (!fs.existsSync(skillMdPath)) {
    atomicWriteFile(skillMdPath, generateDefaultSkillMarkdown(wf));
    created = true;
  }

  const paramsRefPath = path.join(refsDir, "parameters.json");
  if (!fs.existsSync(paramsRefPath)) {
    atomicWriteJson(paramsRefPath, {
      workflowId: wf.id,
      workflowName: wf.name,
      params: wf.params,
      loadArea: wf.loadArea,
    });
  }

  return { dir, skillMdPath, created };
}

export function listSkillPackFiles(skillsRootDir: string, workflowId: string): string[] {
  const dir = getWorkflowSkillDir(skillsRootDir, workflowId);
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];

  const walk = (cur: string, relBase: string) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        results.push(rel);
      }
    }
  };
  walk(dir, "");
  return results.sort();
}

export function readSkillPackFile(
  skillsRootDir: string,
  workflowId: string,
  relPath = "SKILL.md",
): string {
  const dir = getWorkflowSkillDir(skillsRootDir, workflowId);
  const safeRel = validateSafeRelativeSkillPath(relPath);
  const target = assertPathAuthorized(path.join(dir, safeRel), [dir]);
  if (!fs.existsSync(target)) {
    throw new Error(`Skill file not found: ${safeRel}`);
  }
  return fs.readFileSync(target, "utf8");
}

export function writeSkillPackFile(
  skillsRootDir: string,
  workflowId: string,
  relPath: string,
  content: string,
): string {
  const dir = getWorkflowSkillDir(skillsRootDir, workflowId);
  const safeRel = validateSafeRelativeSkillPath(relPath);
  const target = assertPathAuthorized(path.join(dir, safeRel), [dir]);
  atomicWriteFile(target, content);
  return target;
}
