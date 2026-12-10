import {execFileSync} from "node:child_process";
import {realpathSync,statSync} from "node:fs";

// `git -C` changes cwd but does not override a caller's repository/index.
// Git hooks and commands with a temporary index can export these variables.
// Operate on the explicitly selected checkout; leave user config, credentials,
// proxy and transport settings alone. Linked worktrees resolve their own .git file.
const selectors = new Set([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE",
  "GIT_IMPLICIT_WORK_TREE", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_GRAFT_FILE",
  "GIT_REPLACE_REF_BASE",
]);
export function checkoutEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !selectors.has(key.toUpperCase())));
}

export function assertCheckoutRoot(root, reported) {
  if (reported) {
    // Git for Windows may expand RUNNER~1 while Node preserves it. Compare
    // the opened directories' volume + file IDs, not path spelling. BigInt
    // avoids rounding a 64-bit NTFS file index to its neighbor's value.
    const a=statSync(root,{bigint:true}), b=statSync(reported,{bigint:true});
    if (a.isDirectory() && b.isDirectory()) {
      if (a.dev!==0n && a.ino!==0n && b.dev!==0n && b.ino!==0n) {
        if (a.dev===b.dev && a.ino===b.ino) return;
      } else if (realpathSync.native(root)===realpathSync.native(reported)) {
        // Where IDs are unavailable, require an exact OS-resolved path. Do
        // not fold case: Windows also supports case-sensitive directories.
        return;
      }
    }
  }
  throw Error("Cannot confirm Git checkout root; plugin and Git worktree are different directories.");
}

// Porcelain deliberately ignores assume-unchanged and skip-worktree entries.
// This includes sparse checkouts. Do not change the operator's index to obtain
// a clean bill of health: the updater and publisher need a fully observable tree.
export const limitedIndexAdvice = "Git 索引含 assume-unchanged 或 skip-worktree 项（可能是稀疏检出），无法确认所有本地文件。请保留此目录，使用完整的普通检出更新或打包。";
export function limitedCheckoutIndex(root) {
  const output = execFileSync("git", ["-C",root,"ls-files","-v","-z"], {
    env:checkoutEnv(), encoding:"utf8", stdio:["ignore","pipe","pipe"], timeout:5000,
  });
  return output.split("\0").some(row => /^[a-zS] /.test(row));
}
