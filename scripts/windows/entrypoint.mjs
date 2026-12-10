// Node canonicalizes its ESM module URL when launched through a directory
// symlink/junction; argv[1] may still use the caller's original spelling.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function isMainModule(meta) {
  if (typeof meta.main === 'boolean') return meta.main;
  // import.meta.main was not available in the minimum supported Node 22.15.
  if (!process.argv[1] || !meta.url.startsWith('file:')) return false;
  try { return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(meta.url)); }
  catch { return false; }
}
