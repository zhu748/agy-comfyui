import {realpathSync} from "node:fs";
import {relative} from "node:path";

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
  if (!reported || relative(realpathSync(root), realpathSync(reported)) !== "")
    throw Error("Cannot confirm Git checkout root; plugin and Git worktree are different directories.");
}
