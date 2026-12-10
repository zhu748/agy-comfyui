/**
 * Local lifecycle for the official agy CLI. No registry/config edits, npm,
 * migration, service, scheduler, credentials, downloads or network calls.
 * Hash checks protect against accidents, not another process with this user's privileges.
 */
import { constants } from "node:fs";
import { access, stat as fileStat, lstat, mkdir, mkdtemp, readFile, readdir, cp, rm, writeFile, rmdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join, dirname, resolve, relative, isAbsolute, delimiter, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { comfyMcpBindingErrors, comfyHookBindingErrors, comfySidecarBindingErrors, comfySidecarManifest, comfySidecarRuntime, verifyRuntime } from "./verify-runtime.mjs";
import { parseReleaseChecksums, releasePathRegistry } from "./release-paths.mjs";

const id = "agy-comfyui";
const source = fileURLToPath(new URL("../../", import.meta.url));
const target = resolve(homedir(), ".gemini", "config", "plugins", id);
const receiptName = "agy-comfyui.install-receipt.json";
const rulePath = "rules/AGENTS.md";
const skillPath = "skills/comfyui-studio/SKILL.md";
const legacyMarker = "agy-comfyui:official-cli-installer:v1";
const priorMarker = "agy-comfyui:official-cli-installer:v2";
const marker = "agy-comfyui:official-cli-installer:v3";
const included = [
  "plugin.json",
  "release-commits.json",
  "mcp_config.json",
  "hooks.json",
  "assets",
  "skills",
  "rules",
  "dist",
  "examples",
  "LICENSE",
  "LICENSE.md",
  "THIRD_PARTY_NOTICES.md",
  "THIRD_PARTY_LICENSES.txt",
  "NOTICE",
  "NOTICES.md",
  "licenses",
  "README.md",
  "CHANGELOG.md",
  "ARCHITECTURE.md",
  "Install.ps1",
  "Uninstall.ps1",
  "scripts/windows",
  "scripts/install.cmd",
  "scripts/install.ps1",
  "scripts/uninstall.ps1",
  "docs/host",
  "docs/reviews",
  "docs/SCOPED-LICENSE.txt",
  "docs/PRIOR-INVENTORY.json",
  "docs/MCP-INVENTORY.json",
  "docs/INTEGRATED-TOOLS.md",
  "docs/MERGED-UI.md",
];
const required = [
  "plugin.json",
  "mcp_config.json",
  "hooks.json",
  "dist/mcp-server.mjs",
  "dist/ui/studio.html",
  "dist/ui/inline-card.html",
  "dist/hook.mjs",
  "dist/scoped/configure.mjs",
  "dist/scoped/hook.mjs",
  comfySidecarRuntime,
  comfySidecarManifest,
  "skills",
  "Install.ps1",
  "Uninstall.ps1",
];
const sidecarPath = comfySidecarManifest;
const sha = (b) => createHash("sha256").update(b).digest("hex");
const listsOnly = (value, expected) =>
  Array.isArray(value) && value.length === 1 && value[0] === expected;
const fail = (s) => {
  throw Error(s);
};
const diagnostic = (s, limit) => s
  .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ")
  .trim().slice(0, limit);
const canon = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
let cli;
// Prefer the explicitly selected executable; otherwise look for the native
// name on PATH. Never ask a shell to resolve aliases or search the working directory.
async function nativeCli() {
  if (cli) return cli;
  const explicit = process.env.AGY_CLI?.trim();
  if (explicit) {
    if (!isAbsolute(explicit) || (process.platform === "win32" && extname(explicit).toLowerCase() !== ".exe"))
      fail("AGY_CLI must be the absolute path to the native Antigravity CLI executable.");
    try {
      if ((await fileStat(explicit)).isFile()) {
        if (process.platform !== "win32") await access(explicit, constants.X_OK);
        cli = explicit;
        return cli;
      }
    } catch (e) {
      if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(e.code)) throw e;
    }
    fail("AGY_CLI does not refer to an executable file. Correct it or unset it to use PATH.");
  }
  const leaf = process.platform === "win32" ? "agy.exe" : "agy";
  for (let dir of (process.env.PATH || "").split(delimiter)) {
    dir = dir.replace(/^"(.*)"$/, "$1");
    if (!dir || !isAbsolute(dir)) continue;
    const p = join(dir, leaf);
    try {
      // Follow legitimate CLI symlinks, but do not let a stale PATH entry or a
      // non-executable file shadow a working CLI in a later PATH directory.
      const s = await fileStat(p);
      if (s.isFile()) {
        if (process.platform !== "win32") await access(p, constants.X_OK);
        cli = p;
        return p;
      }
    } catch (e) {
      if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(e.code)) throw e;
    }
  }
  fail(
    "Official Antigravity CLI " +
      leaf +
      " was not found on PATH. Install the CLI first; shell aliases, cmd scripts and a GUI launcher are not supported.",
  );
}
async function agy(args) {
  const exe = await nativeCli();
  const r = spawnSync(exe, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
    timeout: 120000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) {
    if (r.stderr) console.error(diagnostic(r.stderr, 1200));
    // agy --strict --json writes the actionable findings to stdout even
    // though its exit code is nonzero (stderr can be just "1 warning").
    if (args[0] === "plugin" && args[1] === "validate") {
      try {
        const findings = JSON.parse(r.stdout)?.findings;
        if (Array.isArray(findings)) for (const row of findings.slice(0, 5)) {
          if (typeof row?.message !== "string") continue;
          const file = typeof row.file === "string" ? diagnostic(row.file, 120) + ": " : "";
          console.error(file + diagnostic(row.message, 320));
        }
      } catch { /* preserve the process failure when no structured report exists */ }
    }
    fail(
      "agy " +
        args.slice(0, 2).join(" ") +
        " failed (" +
        (r.error?.code ?? r.status) +
        "). No additional profile cleanup was attempted.",
    );
  }
  return r.stdout;
}
async function stat(p) {
  try {
    return await lstat(p);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}
async function refuseLinks(p) {
  for (let item = resolve(p); ; item = dirname(item)) {
    const s = await stat(item);
    if (s?.isSymbolicLink()) fail("Refusing symbolic link or junction in path: " + item);
    if (dirname(item) === item) break;
  }
}
async function walk(root, skipReceipt = false) {
  const files = Object.create(null), register = releasePathRegistry();
  async function scan(loc, rel) {
    const s = await lstat(loc);
    if (s.isSymbolicLink()) fail("Refusing symbolic link or junction: " + loc);
    if (rel) register(rel, s.isDirectory() ? "directory" : "file");
    if (s.isDirectory()) {
      if (rel) files[rel + "/"] = "directory";
      for (const name of (await readdir(loc)).sort()) {
        const r = rel ? rel + "/" + name : name;
        if (skipReceipt && r === receiptName) continue;
        await scan(join(loc, name), r);
      }
    } else if (s.isFile()) files[rel] = sha(await readFile(loc));
    else fail("Unsupported file type: " + loc);
  }
  await scan(root, "");
  return files;
}
function diff(a, b) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (k) => !Object.hasOwn(a, k) || !Object.hasOwn(b, k) || a[k] !== b[k],
  );
}
async function missingGuidance(dir, files) {
  for (const rel of [rulePath, skillPath]) {
    if (!Object.hasOwn(files, rel) || !(await readFile(join(dir, rel), "utf8")).trim())
      return rel;
  }
}
async function mcpBindingErrors(dir) {
  try { return comfyMcpBindingErrors(JSON.parse(await readFile(join(dir, "mcp_config.json"), "utf8"))); }
  catch { return ["Cannot read valid mcp_config.json."]; }
}
async function hookBindingErrors(dir) {
  try {
    return comfyHookBindingErrors(JSON.parse(await readFile(join(dir, "hooks.json"), "utf8")));
  } catch {
    return ["Cannot read valid hooks.json."];
  }
}
async function sidecarBindingErrors(dir) {
  try {
    return comfySidecarBindingErrors(JSON.parse(await readFile(join(dir, sidecarPath), "utf8")));
  } catch {
    return ["Cannot read valid " + sidecarPath + "."];
  }
}
async function manifest(dir) {
  const m = JSON.parse(await readFile(join(dir, "plugin.json"), "utf8"));
  if (
    m?.name !== id ||
    typeof m.version !== "string" ||
    !/^\d+\.\d+\.\d+(?:[-+][a-z0-9.+-]+)?$/i.test(m.version)
  )
    fail("Unexpected plugin manifest identity.");
  return m;
}
async function listing() {
  let arr;
  try {
    arr = JSON.parse(await agy(["plugin", "list", "--json"]));
  } catch (e) {
    fail("Unable to inspect installed plugins safely: " + e.message);
  }
  if (!Array.isArray(arr)) fail("Unexpected official list format; refusing to modify the profile.");
  return arr.filter((x) => typeof x?.name === "string" && x.name.toLowerCase() === id);
}
async function readInstalled() {
  await refuseLinks(target);
  const matches = await listing(),
    dst = await stat(target);
  if (!matches.length && !dst) return null;
  if (
    !dst?.isDirectory() ||
    matches.length !== 1 ||
    typeof matches[0].path !== "string" || !isAbsolute(matches[0].path) ||
    canon(matches[0].path) !== canon(target)
  )
    fail(
      "Unrecognized/ambiguous installation or existing folder; expected one standard managed path: " +
        target,
    );
  const receipt = join(target, receiptName),
    s = await stat(receipt);
  if (!s?.isFile() || s.isSymbolicLink() || s.size > 16 * 1024 * 1024)
    fail("No valid owner receipt; a manually installed plugin will not be changed.");
  const saved = JSON.parse(await readFile(receipt, "utf8"));
  if (
    ![marker, priorMarker, legacyMarker].includes(saved.marker) ||
    saved.id !== id ||
    !saved.files ||
    Array.isArray(saved.files) ||
    typeof saved.files !== "object"
  )
    fail("Not a recognized managed agy-comfyui installation.");
  const got = await walk(target, true),
    changed = diff(saved.files, got);
  if (changed.length)
    fail(
      "Refusing to change installation: files/directories changed or were added. Back up and reconcile first: " +
        changed.slice(0, 4).join(", "),
    );
  const installed = await manifest(target),
    sidecarDefinition = Object.hasOwn(
      got,
      saved.marker === marker ? sidecarPath : "sidecars/studio/sidecar.json",
    );
  if (
    saved.version !== installed.version ||
    (typeof matches[0].version === "string" && matches[0].version !== installed.version)
  )
    fail("Installed manifest, receipt or CLI version mismatch; refusing changes.");
  if (
    [marker, priorMarker].includes(saved.marker) &&
    (saved.sidecarDefinition !== sidecarDefinition || typeof saved.sidecarDefinition !== "boolean")
  )
    fail("Installed Sidecar definition does not match its receipt.");
  const registration = matches[0];
  // File integrity and host discovery are independent. The CLI may accept a
  // structurally valid plugin with no rule, or count a differently named rule.
  const hostRegistration = registration.name === id && registration.version === installed.version &&
    listsOnly(registration.mcpServers, "comfyui") &&
    listsOnly(registration.hooks, "comfyui-events") &&
    listsOnly(registration.rules, "AGENTS.md") &&
    listsOnly(registration.skills, "comfyui-studio") &&
    !(await missingGuidance(target, got)) &&
    !(await mcpBindingErrors(target)).length &&
    !(await hookBindingErrors(target)).length &&
    (saved.marker !== marker || !sidecarDefinition || !(await sidecarBindingErrors(target)).length);
  return {
    version: installed.version,
    sidecarDefinition,
    marker: saved.marker,
    hostRegistration,
    pluginEnabled: typeof registration.enabled === "boolean" ? registration.enabled : "unknown",
  };
}
async function inspect() {
  const current = await readInstalled();
  console.log(
    JSON.stringify(
      current
        ? {
            installed: true,
            version: current.version,
            sidecarDefinition: current.sidecarDefinition,
            integrity: "verified",
            hostRegistration: current.hostRegistration ? "recognized" : "unconfirmed",
            pluginEnabled: current.pluginEnabled,
            hostEnabled: "not-read",
            canRequireEnabledForUninstall: true,
          }
        : { installed: false },
      null,
      2,
    ),
  );
}
async function uninstall(checkOnly, requireEnabled) {
  const current = await readInstalled();
  if (!current) fail("This managed plugin is not installed.");
  if (requireEnabled && current.pluginEnabled !== true)
    fail("Plugin is disabled or its enablement is unknown; refusing update uninstall. Nothing changed.");
  const pkg = await manifest(source);
  // v2 marker also prevents the already-shipped v1 uninstaller from deleting this version.
  if (current.version !== pkg.version || current.marker !== marker)
    fail(
      "The installed release is " +
        current.version +
        ". Use its matching original Uninstall.ps1, not this " +
        pkg.version +
        " bundle.",
    );
  if (checkOnly) {
    console.log("OK: unmodified managed installation " + current.version + ". No changes made.");
    return;
  }
  await agy(["plugin", "uninstall", id]);
  if ((await listing()).length || (await stat(target)))
    fail("Official uninstall did not remove this plugin completely. No additional files were removed.");
  console.log(
    "Uninstalled " +
      id +
      " " +
      current.version +
      ". Your external data, host Sidecar preference and ComfyUI were not modified by this script.",
  );
}
async function checkReleasedFiles(inputs, actual) {
  const sums = join(source, "SHA256SUMS.txt"),
    s = await stat(sums);
  if (!s) {
    // A runtime ZIP always contains its checksum list. Only a genuine source checkout
    // built by the operator may omit that generated release file.
    const sourceTree =
      (await stat(join(source, "src", "mcp", "server.ts")))?.isFile() &&
      (await stat(join(source, "package.json")))?.isFile() &&
      (await stat(join(source, "scripts", "build.mjs")))?.isFile();
    if (!sourceTree) fail("Missing release SHA256SUMS.txt. Extract a complete verified install ZIP.");
    return;
  }
  if (!s.isFile() || s.isSymbolicLink() || s.size > 16 * 1024 * 1024)
    fail("Invalid release SHA256SUMS.txt");
  const expected = parseReleaseChecksums(await readFile(sums, "utf8"));
  const selected = Object.create(null);
  for (const [k, v] of expected) {
    if (inputs.some((p) => k === p || k.startsWith(p + "/"))) selected[k] = v;
  }
  const regular = Object.fromEntries(Object.entries(actual).filter(([k]) => !k.endsWith("/"))),
    delta = diff(selected, regular);
  if (delta.length)
    fail(
      "Release checksum mismatch: " +
        delta.slice(0, 4).join(", ") +
        ". Extract a clean copy; nothing installed.",
    );
}
async function install({ sidecar, checkOnly, validateOnly }) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 15)) fail("Node.js 22.15 or newer is required.");
  if (!validateOnly) {
    await refuseLinks(target);
    if ((await listing()).length || (await stat(target)))
      fail(
        "Existing plugin or folder detected. Nothing overwritten. To prevalidate the release independently use Install.ps1 -ValidateBundle; perform a controlled uninstall/install to upgrade.",
      );
  }
  if (canon(source) === canon(target)) fail("Use the extracted release, not the installed directory.");
  // A clean integrated build contains one Studio plus its inline card. A stale prior
  // checkout with a second unregistered application is not the integrated release.
  for (const obsolete of ["dist/scoped/panel.html", "dist/scoped/server.mjs", "dist/scoped/sidecar.mjs"]) {
    if (await stat(join(source, obsolete)))
      fail("Stale separate runtime found: " + obsolete + ". Use a fresh complete archive.");
  }
  for (const req of required) {
    const s = await stat(join(source, req));
    if (req === "skills" ? !s?.isDirectory() : !s?.isFile())
      fail("Missing release file " + req + ". Extract the complete release or build sources first.");
  }
  const meta = await manifest(source),
    stage = await mkdtemp(join(tmpdir(), id + "-stage-"));
  try {
    const inputs = [...included, ...(sidecar ? ["sidecars"] : [])];
    for (const rel of inputs) {
      if (isAbsolute(rel) || relative(source, resolve(source, rel)).startsWith(".."))
        fail("Invalid bundle path.");
      const p = join(source, rel),
        dest = join(stage, rel);
      if (!(await stat(p))) continue;
      // Several allowed entries are nested (e.g. scripts/windows). Checking
      // only the leaf with walk() would miss a redirected ancestor.
      await refuseLinks(p);
      await walk(p);
      await mkdir(dirname(dest), { recursive: true });
      await cp(p, dest, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
    }
    const files = await walk(stage); // Also validate a manually rebuilt source without sums.
    await checkReleasedFiles(inputs, files);
    const missing = await missingGuidance(stage, files);
    if (missing)
      fail("Missing or empty ComfyUI guidance file " + missing + ". Nothing installed.");
    const mcpErrors = await mcpBindingErrors(stage);
    if (mcpErrors.length) fail(mcpErrors.join(" ") + " Nothing installed.");
    const hookErrors = await hookBindingErrors(stage);
    if (hookErrors.length) fail(hookErrors.join(" ") + " Nothing installed.");
    if (sidecar) {
      const sidecarErrors = await sidecarBindingErrors(stage);
      if (sidecarErrors.length) fail(sidecarErrors.join(" ") + " Nothing installed.");
    }
    const report = JSON.parse(await agy(["plugin", "validate", stage, "--strict", "--json"]));
    if (
      report?.name !== id ||
      !Array.isArray(report?.findings) ||
      report.findings.length !== 0 ||
      report.components?.mcpServers !== 1 ||
      report.components?.hooks !== 1 ||
      report.components?.rules !== 1 ||
      report.components?.skills !== 1 ||
      report.components?.sidecars !== (sidecar ? 1 : 0)
    )
      fail("Official strict validation did not confirm one ComfyUI MCP server, hook group, rule and skill, and the requested Sidecar count. Nothing installed.");
    await verifyRuntime(stage, meta.version);
    if (checkOnly || validateOnly) {
      console.log(
        "OK: " +
          meta.version +
          " official validation passed. No plugin installed. Optional Sidecar definition: " +
          (sidecar ? "included" : "not included"),
      );
      return;
    }
    if (diff(files, await walk(stage)).length) fail("Staged release changed during validation; nothing installed.");
    await writeFile(
      join(stage, receiptName),
      JSON.stringify({ marker, id, version: meta.version, sidecarDefinition: sidecar, files }, null, 2) +
        "\n",
      { flag: "wx", mode: 0o600 },
    );
    await refuseLinks(target);
    if ((await listing()).length || (await stat(target)))
      fail("Target appeared during validation. Nothing installed.");
    await agy(["plugin", "install", stage]);
    const got = await readInstalled();
    if (
      !got ||
      got.version !== meta.version ||
      got.marker !== marker ||
      got.sidecarDefinition !== sidecar ||
      diff(files, await walk(target, true)).length
    )
      fail("Installed inventory differs. Nothing automatically deleted: inspect " + target);
    if (!got.hostRegistration)
      fail("Files are installed, but the official registration or local ComfyUI hook/rule/skill bindings could not be confirmed. Nothing automatically deleted: inspect " + target);
    console.log(
      "Installed " +
        id +
        " " +
        meta.version +
        ". Sidecar definition: " +
        (sidecar ? "included by request; host enablement is separate" : "not installed") +
        ". No OS service, scheduled task or model installed.",
    );
    if (got.pluginEnabled !== true)
      console.warn("The official CLI did not report this plugin enabled. Verify it in your host profile; no enablement setting was changed.");
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
  }
}
// Coordinate v2 installer/uninstaller invocations. Never force-release another process's lock.
// A concurrently running native CLI or an older installer is outside this lock; close those before upgrade.
async function exclusive(cb) {
  const lock = join(tmpdir(), id + "-manage-" + sha(canon(target)).slice(0, 24) + ".lock");
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (e) {
    if (e.code === "EEXIST")
      fail(
        "Another management operation is active, or its temporary lock remains. Do not change the profile; see Windows upgrade guide: " +
          lock,
      );
    throw e;
  }
  try {
    return await cb();
  } finally {
    await rmdir(lock);
  }
}
try {
  const [action, ...args] = process.argv.slice(2);
  const allowed = {
    install: ["--with-sidecar", "--check-only"],
    validate: ["--with-sidecar"],
    inspect: [],
    "cli-path": [],
    uninstall: ["--check-only", "--require-enabled"],
  };
  if (
    !Object.hasOwn(allowed, action) ||
    new Set(args).size !== args.length ||
    args.some((x) => !allowed[action].includes(x))
  )
    fail(
      "Usage: manage.mjs inspect | cli-path | validate [--with-sidecar] | install [--with-sidecar] [--check-only] | uninstall [--check-only] [--require-enabled]",
    );
  const checkOnly = args.includes("--check-only"),
    sidecar = args.includes("--with-sidecar");
  if (action === "cli-path") console.log(JSON.stringify({ path: await nativeCli() }));
  else if (action === "inspect") await inspect();
  else if (action === "validate") await install({ sidecar, validateOnly: true });
  else {
    const operation = () => (action === "install" ? install({ sidecar, checkOnly }) : uninstall(checkOnly, args.includes("--require-enabled")));
    if (checkOnly) await operation();
    else await exclusive(operation);
  }
} catch (e) {
  console.error("agy-comfyui: " + e.message);
  process.exitCode = 1;
}
