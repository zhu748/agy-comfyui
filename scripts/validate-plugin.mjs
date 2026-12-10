import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { comfyMcpBindingErrors, comfyHookBindingErrors, comfySidecarBindingErrors, comfySidecarManifest, comfySidecarRuntime } from "./windows/verify-runtime.mjs";
import { isMainModule } from "./windows/entrypoint.mjs";

const ALLOWED_PLUGIN_KEYS = new Set([
  "$schema",
  "name",
  "displayName",
  "description",
  "version",
  "disabled",
  "logo",
  "suggestedPrompts",
  "skills",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "extensions",
]);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

export function validatePluginDirectory(targetDir) {
  const errors = [];
  const warnings = [];
  const absDir = path.resolve(targetDir);
  const readObject = rel => {
    try {
      const value = JSON.parse(fs.readFileSync(path.join(absDir, rel), "utf8"));
      if (!isObject(value)) throw Error("expected a JSON object");
      return value;
    } catch (error) {
      errors.push(`Invalid ${rel}: ${error.code === "ENOENT" ? "file not found" : error.message}`);
    }
  };

  // 1. plugin.json validation
  const pluginJsonPath = path.join(absDir, "plugin.json");
  if (!fs.existsSync(pluginJsonPath)) {
    errors.push("Missing plugin.json at plugin root.");
    return { valid: false, errors, warnings };
  }

  const manifest = readObject("plugin.json");
  if (!manifest) return { valid: false, errors, warnings };

  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_PLUGIN_KEYS.has(key)) {
      errors.push(`plugin.json contains disallowed key "${key}" (additionalProperties: false).`);
    }
  }

  if (!manifest.name || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(manifest.name)) {
    errors.push(`Invalid plugin.json "name": "${manifest.name}"`);
  }
  if (!manifest.displayName || typeof manifest.displayName !== "string") {
    errors.push("Missing plugin.json displayName.");
  } else {
    if (/^antigravity/i.test(manifest.displayName)) {
      errors.push(`displayName must not start with "Antigravity": "${manifest.displayName}"`);
    }
    if (/(plugin|mcp)$/i.test(manifest.displayName)) {
      errors.push(`displayName must not end with "Plugin" or "MCP": "${manifest.displayName}"`);
    }
  }
  if (!manifest.description || typeof manifest.description !== "string") {
    errors.push("Missing plugin.json description.");
  } else if (manifest.description.length < 120 || manifest.description.length > 160) {
    errors.push(`plugin.json description length must be 120-160 chars (got ${manifest.description.length}).`);
  }
  if (!manifest.version || typeof manifest.version !== "string") {
    errors.push("Missing plugin.json version.");
  }
  if (manifest.logo !== undefined && typeof manifest.logo !== "string") {
    errors.push("plugin.json logo must be a string.");
  } else if (manifest.logo) {
    const logoFile = path.resolve(absDir, manifest.logo);
    if (!fs.existsSync(logoFile)) {
      errors.push(`Missing logo file referenced by plugin.json: ${manifest.logo}`);
    }
  }
  if (Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length > 3) {
    errors.push("suggestedPrompts allows at most 3 prompts.");
  }

  // 2. mcp_config.json validation
  const mcpPath = path.join(absDir, "mcp_config.json");
  if (!fs.existsSync(mcpPath)) {
    errors.push("Missing mcp_config.json.");
  } else {
    const mcp = readObject("mcp_config.json");
    if (mcp) errors.push(...comfyMcpBindingErrors(mcp));
    const servers = mcp?.mcpServers;
    if (mcp && (!isObject(servers) || !Object.keys(servers).length)) {
      errors.push("mcp_config.json has no entries under mcpServers.");
    }
    for (const [srvName, srv] of Object.entries(isObject(servers) ? servers : {})) {
      if (!isObject(srv)) {
        errors.push(`mcpServers.${srvName} must be an object.`);
        continue;
      }
      if (srv.env !== undefined && !isObject(srv.env)) {
        errors.push(`mcpServers.${srvName}.env must be an object.`);
      } else if (srv.env && ("PLUGIN_ROOT" in srv.env || "PLUGIN_DATA" in srv.env)) {
        errors.push(`mcpServers.${srvName}.env must not contain reserved keys PLUGIN_ROOT or PLUGIN_DATA.`);
      }
      if (srv.args !== undefined && (!Array.isArray(srv.args) || srv.args.some(arg => typeof arg !== "string"))) {
        errors.push(`mcpServers.${srvName}.args must be an array of strings.`);
        continue;
      }
      for (const arg of srv.args || []) {
        if (typeof arg === "string" && arg.includes("${PLUGIN_ROOT}/")) {
          const resolved = path.join(absDir, arg.replace("${PLUGIN_ROOT}/", ""));
          if (!fs.existsSync(resolved)) {
            errors.push(`mcpServers.${srvName} references missing built artifact: ${arg}`);
          }
        }
      }
    }
  }

  // 3. hooks.json validation (must be at plugin root)
  if (fs.existsSync(path.join(absDir, "hooks", "hooks.json"))) {
    errors.push("hooks.json must live at <plugin-root>/hooks.json, not hooks/hooks.json.");
  }
  const hooksPath = path.join(absDir, "hooks.json");
  if (!fs.existsSync(hooksPath)) {
    errors.push("Missing hooks.json.");
  } else {
    const hooks = readObject("hooks.json");
    if (hooks) errors.push(...comfyHookBindingErrors(hooks));
  }
  for (const rel of ["dist/hook.mjs", "dist/scoped/hook.mjs"]) {
    if (!fs.statSync(path.join(absDir, rel), { throwIfNoEntry: false })?.isFile())
      errors.push(`Missing file ${rel} referenced by hooks.json.`);
  }

  // 4. Sidecar validation
  const sidecarsDir = path.join(absDir, "sidecars");
  if (fs.existsSync(sidecarsDir)) {
    for (const entry of fs.readdirSync(sidecarsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rel = `sidecars/${entry.name}/sidecar.json`;
      if (rel !== comfySidecarManifest) errors.push("Unexpected Sidecar folder: sidecars/" + entry.name);
    }
    const definition = readObject(comfySidecarManifest);
    if (definition) errors.push(...comfySidecarBindingErrors(definition));
    if (!fs.lstatSync(path.join(absDir, comfySidecarRuntime), { throwIfNoEntry: false })?.isFile())
      errors.push("Missing ordinary Sidecar runtime file: " + comfySidecarRuntime);
  }

  // 5. Skills validation
  for (const rel of ["rules/AGENTS.md", "skills/comfyui-studio/SKILL.md"]) {
    const file = path.join(absDir, rel);
    if (!fs.existsSync(file) || !fs.lstatSync(file).isFile() || !fs.readFileSync(file, "utf8").trim())
      errors.push("Missing or empty ComfyUI guidance file " + rel + ".");
  }
  const skillsDir = path.join(absDir, "skills");
  if (fs.existsSync(skillsDir)) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const mdPath = path.join(skillsDir, entry.name, "SKILL.md");
      if (!fs.existsSync(mdPath)) {
        errors.push(`Skill directory skills/${entry.name} missing SKILL.md.`);
        continue;
      }
      const text = fs.readFileSync(mdPath, "utf8");
      const fm = /^---\s*\n([\s\S]*?)\n---/.exec(text);
      if (!fm) {
        errors.push(`skills/${entry.name}/SKILL.md missing YAML frontmatter.`);
      } else {
        const nameMatch = /^name:\s*(.+)$/m.exec(fm[1]);
        const descMatch = /^description:\s*(.+)$/m.exec(fm[1]);
        if (!nameMatch || nameMatch[1].trim() !== entry.name) {
          errors.push(
            `SKILL.md frontmatter name "${nameMatch?.[1]?.trim()}" must equal folder name "${entry.name}".`,
          );
        }
        if (!descMatch || !descMatch[1].trim()) {
          errors.push(`skills/${entry.name}/SKILL.md missing description in frontmatter.`);
        }
      }
    }
  }

  // 6. Rules size check (max 24 KB per Antigravity rule cap)
  const rulesDir = path.join(absDir, "rules");
  if (fs.existsSync(rulesDir)) {
    let totalRuleBytes = 0;
    for (const file of fs.readdirSync(rulesDir)) {
      totalRuleBytes += fs.statSync(path.join(rulesDir, file)).size;
    }
    if (totalRuleBytes > 24 * 1024) {
      errors.push(`Combined rules/ files exceed 24 KB limit (${totalRuleBytes} bytes).`);
    }
  }

  // 7. MCP Apps single-file HTML size + CSP hygiene
  for (const htmlName of ["ui/studio.html", "ui/inline-card.html"]) {
    const htmlPath = path.join(absDir, "dist", htmlName);
    if (!fs.existsSync(htmlPath)) {
      errors.push(`Missing built UI HTML bundle: dist/${htmlName}`);
    } else {
      const html = fs.readFileSync(htmlPath, "utf8");
      if (Buffer.byteLength(html, "utf8") > 10 * 1024 * 1024) {
        errors.push(`UI HTML dist/${htmlName} exceeds 10 MiB cap.`);
      }
      if (/localStorage\b|sessionStorage\b/.test(html)) {
        warnings.push(`UI HTML dist/${htmlName} references Web Storage (note: forbidden in sandboxed MCP Apps).`);
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

if (isMainModule(import.meta)) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const target = process.argv[2] ? path.resolve(process.argv[2]) : rootDir;
  const result = validatePluginDirectory(target);

  for (const w of result.warnings) {
    console.warn(`WARN: ${w}`);
  }
  for (const e of result.errors) {
    console.error(`ERROR: ${e}`);
  }
  if (!result.valid) process.exit(1);

  // Never report a strict-validator rejection as "CLI missing".
  const agy = process.env.AGY_CLI || "agy";
  const cli = spawnSync(agy, ["plugin", "validate", "--strict", target], {stdio:"inherit",windowsHide:true});
  if(cli.error?.code === "ENOENT" && process.env.AGY_REQUIRE_CLI !== "1") {
    console.warn("Official agy not found; only local structural checks were run. Set AGY_REQUIRE_CLI=1 in release CI.");
  } else if(cli.error || cli.status !== 0) {
    console.error("Official agy strict validation failed", cli.error?.message||cli.status);process.exit(1);
  }
  console.log(`Validation passed cleanly for ${target}`);
}
