import { PluginStore } from "../store/store.js";
import { configureDirectories } from "../merged/directory-policy.js";
import { listNativeNodeGrants, setNativeNodeTrust, setNativeNodeTrusts } from "../merged/node-policy.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { withOperator, digest, newTicket, validHostId, validOperatorNodeClass } from "./service/operator.js";
import { configureShared, createNativeBindTicket } from "./service/classic-route.js";
import { fresh } from "./service/common.js";
import { resolveDataDir } from "../config/paths.js";
import { applyPluginUpdate, checkPluginUpdate, COMMIT_ID } from "../config/updater.js";
const usage =
  "node dist/scoped/configure.mjs --session <会话键> [--bind-current | --new-project <宿主配置的项目ID> | --disable-notifications] [--output-dir <本地目录>] [--models-dir <本地目录>] [--workflows-dir <本地目录>] [--trust-node <审核过的本机自定义节点类> | --untrust-node <类名>] [--revoke-output-dir] [--revoke-models-dir] [--revoke-workflows-dir]；本机自定义节点：--list-device-nodes | --trust-device-node <类名>... | --untrust-device-node <类名>... [--device-url <本机端点>]；检测/更新主分支：--check-update | --update；创建本机视图恢复码：--new-view-code；默认 Studio 本机用途目录：不加 --session，使用相同的 --output-dir / --models-dir / --workflows-dir 或 --revoke-*-dir。默认 Studio 通知：不加 --session，使用 --bind-current | --new-project <项目ID> | --disable-notifications";
const updateUsage = "node dist/scoped/configure.mjs --check-update [--branch <分支>] | --update [--branch <分支>] [--expected-commit <完整提交 SHA>]";
async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === "--archive-outputs") {
    if (argv.length !== 2 || !["copy", "device"].includes(argv[1]))
      throw Error("用法：node dist/scoped/configure.mjs --archive-outputs copy|device");
    const settings = new PluginStore().updateSettings({ archiveOutputs: argv[1] === "copy" });
    console.log(JSON.stringify({ ok: true, archiveOutputs: settings.archiveOutputs }));
    return;
  }
  if (argv.length === 1 && argv[0] === "--new-view-code") {
    console.log(
      JSON.stringify({ viewCode: fresh(), hint: "可选的本机视图恢复码。妥善保管；不要公开或记录到日志。" }),
    );
    return;
  }
  if (argv[0] === "--check-update" || argv[0] === "--update") {
    let branch: string | undefined, expectedCommitSha: string | undefined;
    for (let i = 1; i < argv.length; i += 2) {
      const key = argv[i], value = argv[i + 1];
      if (!value || value.startsWith("--")) throw Error(updateUsage);
      if (key === "--branch" && branch === undefined) branch = value;
      else if (argv[0] === "--update" && key === "--expected-commit" && expectedCommitSha === undefined && COMMIT_ID.test(value))
        expectedCommitSha = value;
      else throw Error(updateUsage);
    }
    const dataDir = resolveDataDir();
    if (argv[0] === "--check-update") {
      console.log(JSON.stringify(await checkPluginUpdate({ dataDir,branch }), null, 2));
    } else {
      const result = await applyPluginUpdate({ confirm: true, dataDir,branch,expectedCommitSha });
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
    }
    return;
  }
  if (!argv.includes("--session") && argv[0] === "--list-device-nodes") {
    if (!(argv.length === 1 || (argv.length === 3 && argv[1] === "--device-url" && argv[2] && !argv[2].startsWith("--")))) {
      throw Error(usage);
    }
    console.log(JSON.stringify(await listNativeNodeGrants(argv[2])));
    return;
  }
  if (!argv.includes("--session") && /^--(?:revoke-)?(?:workflows|models|output)-dir$/.test(argv[0]??"")) {
    const entries: Partial<Record<"workflows"|"models"|"output",string|null>> = {};
    for(let i=0;i<argv.length;i++){
      const m=/^--(revoke-)?(workflows|models|output)-dir$/.exec(argv[i]); if(!m) throw Error(usage);
      const k=m[2] as keyof typeof entries;
      if(Object.hasOwn(entries,k)) throw Error("同一用途不能重复授权。");
      if(m[1]) entries[k]=null;
      else if(argv[i+1]&&!argv[i+1].startsWith("--")) entries[k]=argv[++i];
      else throw Error(usage);
    }
    configureDirectories(new PluginStore(),entries);
    console.log(JSON.stringify({ok:true,updated:Object.keys(entries)})); return;
  }
  if (
    !argv.includes("--session") &&
    ["--trust-device-node", "--untrust-device-node", "--trust-node", "--untrust-node"].includes(argv[0])
  ) {
    const modeFlag = argv[0];
    const trusted = modeFlag === "--trust-device-node" || modeFlag === "--trust-node";
    const classes: string[] = [];
    let deviceUrl: string | undefined;
    for (let i = 1; i < argv.length; i++) {
      const tok = argv[i];
      if (tok === "--device-url") {
        if (deviceUrl !== undefined || !argv[i + 1] || argv[i + 1].startsWith("--")) throw Error(usage);
        deviceUrl = argv[++i];
      } else if (tok === modeFlag) {
        if (!argv[i + 1] || argv[i + 1].startsWith("--")) throw Error(usage);
        classes.push(argv[++i]);
      } else if (tok.startsWith("--")) {
        throw Error(usage);
      } else {
        classes.push(tok);
      }
    }
    if (!classes.length) throw Error(usage);
    if (classes.length === 1) {
      await setNativeNodeTrust(classes[0], trusted, deviceUrl);
      console.log(JSON.stringify({ ok: true, trusted }));
    } else {
      const res = await setNativeNodeTrusts(classes, trusted, deviceUrl);
      console.log(JSON.stringify({ ok: true, ...res }));
    }
    return;
  }
  if (!argv.length || argv.includes("--help")) {
    console.log(usage + "\n" + updateUsage + "\n原生输出副本：--archive-outputs copy|device");
    return;
  }
  if (
    !argv.includes("--session") &&
    ["--bind-current", "--new-project", "--disable-notifications"].includes(argv[0])
  ) {
    if (argv.length === 1 && argv[0] === "--bind-current")
      console.log(JSON.stringify(await createNativeBindTicket()));
    else {
      if (argv.length === 1 && argv[0] === "--disable-notifications") await configureShared("off");
      else if (argv.length === 2 && argv[0] === "--new-project") await configureShared("project", argv[1]);
      else throw Error(usage);
      console.log(JSON.stringify({ ok: true }));
    }
    return;
  }
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    if (name in args) throw Error("重复参数");
    if (
      [
        "--bind-current",
        "--disable-notifications",
        "--revoke-output-dir",
        "--revoke-models-dir",
        "--revoke-workflows-dir",
      ].includes(name)
    ) {
      args[name] = true;
      continue;
    }
    if (
      ![
        "--session",
        "--new-project",
        "--output-dir",
        "--workflows-dir",
        "--models-dir",
        "--trust-node",
        "--untrust-node",
      ].includes(name) ||
      !argv[i + 1] ||
      argv[i + 1].startsWith("--")
    )
      throw Error(usage);
    args[name] = argv[++i];
  }
  if (
    !args["--session"] ||
    Object.keys(args).length < 2 ||
    ["--bind-current", "--new-project", "--disable-notifications"].filter((k) => args[k]).length > 1
  )
    throw Error(usage);
  const result = await withOperator(String(args["--session"]), async (o) => {
    for (const [flag, field] of [
      ["--output-dir", "outputDirectory"],
      ["--models-dir", "modelsDirectory"],
      ["--workflows-dir", "workflowsDirectory"],
    ] as const) {
      const revoke = "--revoke-" + flag.slice(2);
      if (args[flag] && args[revoke]) throw Error("同一目录不能同时授权和撤销。");
      if (args[revoke]) delete o[field];
      if (args[flag]) {
        const d = String(args[flag]);
        if (!path.isAbsolute(d) || /^(?:\\\\|\/\/)/.test(d))
          throw Error("必须是本机绝对目录，不能是网络共享");
        const rp = await fs.realpath(d);
        if (!(await fs.stat(rp)).isDirectory()) throw Error("不是目录");
        o[field] = rp;
      }
    }
    if (args["--untrust-node"] && args["--trust-node"]) throw Error("同一次调用只选择信任或撤销信任。");
    if (args["--untrust-node"])
      o.trustedClasses = (o.trustedClasses || []).filter((v) => v !== args["--untrust-node"]);
    if (args["--trust-node"]) {
      const n = String(args["--trust-node"]);
      if (!validOperatorNodeClass(n)) throw Error("节点类名无效");
      o.trustedClasses = [...new Set([...(o.trustedClasses || []), n])];
    }
    if (args["--disable-notifications"] || args["--new-project"] || args["--bind-current"]) {
      delete o.conversation;
      delete o.projectId;
      delete o.ticketHash;
      delete o.ticketExpiry;
      delete o.binding;
      delete o.workspaceDigest;
      o.bindingId = fresh();
    }
    if (args["--bind-current"]) {
      const ticket = newTicket();
      o.ticketHash = digest(ticket);
      o.ticketExpiry = Date.now() + 5 * 60 * 1000;
      return {
        ticket,
        expiresInSeconds: 300,
        hint: "仅在要绑定的当前 Antigravity 对话使用 comfyui_bind_chat。绑定后另在 Studio 设置中启用原会话通知。",
      };
    }
    if (args["--new-project"]) {
      const id = args["--new-project"];
      if (!validHostId(id)) throw Error("无效的指定项目 ID");
      o.binding = "new-session";
      o.projectId = id;
      return {
        ok: true,
        hint: "请确认宿主 sidecars[agy-comfyui/comfyui-watcher].projectId 匹配，并在 Studio 中启用新会话通知。",
      };
    }
    return { ok: true };
  });
  console.log(JSON.stringify(result));
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
