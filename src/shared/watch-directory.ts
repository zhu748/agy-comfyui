import fs from "node:fs";
import { logger } from "./logger.js";

/** Supplement in-process events with peer writes. An unavailable OS watcher
 * must leave the existing event and deadline paths usable. */
export function watchDirectory(scope: string, dir: string, onChange: (file: string | null) => void) {
  let watcher: fs.FSWatcher | undefined;
  const close = () => watcher?.close();
  const unavailable = (error: unknown) => {
    logger.warn(scope, "Directory watcher unavailable: " + String(error));
    close();
  };
  try {
    watcher = fs.watch(dir, { persistent: false }, (_event, file) => onChange(file));
    watcher.on("error", unavailable);
  } catch (error) {
    unavailable(error);
  }
  return close;
}
