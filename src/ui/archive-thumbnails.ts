import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { inlineMediaDataUrl } from "./media.js";
import { callServerJson, type createStudioApp } from "./rpc.js";

type Target = { id: string; jobId: string; identity: string };
const THUMB_LIMIT = 12;

export function useArchiveThumbnails(
  app: ReturnType<typeof createStudioApp> | null,
  visit: string,
  scope: number,
  candidates: Target[],
) {
  const targets = candidates.slice(0, THUMB_LIMIT);
  // Feed snapshots can replace row objects without changing which images
  // are visible. Only a change of page/owner/target should restart a read.
  const key = JSON.stringify([visit, scope, targets]);
  const current = useRef(key);
  current.current = key;
  const [cache, setCache] = useState(() => new Map<string, string>());
  const saved = useRef(cache);
  const lastMiss = useRef(new Map<string, number>());
  const cacheKey = (identity: string) => JSON.stringify([scope, identity]);
  useLayoutEffect(() => {
    saved.current = new Map();
    lastMiss.current.clear();
    setCache(saved.current);
  }, [scope]);
  useLayoutEffect(() => {
    if (!app || !visit || !targets.length) return;
    const controller = new AbortController();
    const active = () => current.current === key && !controller.signal.aborted;
    let offset = 0;
    const drain = async () => {
      while (active() && offset < targets.length) {
        const row = targets[offset++];
        const token = cacheKey(row.identity);
        if (saved.current.has(token) || Date.now() - (lastMiss.current.get(token) ?? 0) < 60_000) continue;
        try {
          const answer = await callServerJson<{ dataUrl?: unknown }>(
            app, "comfyui_ui_job_media", { assetId: row.id, jobId: row.jobId, mode: "asset" }, controller.signal,
          );
          if (!active()) return;
          const url = inlineMediaDataUrl(answer.dataUrl, "image");
          if (url) {
            saved.current = new Map([...Array.from(saved.current).slice(1 - THUMB_LIMIT), [token, url]]);
            setCache(saved.current);
            continue;
          }
        } catch {
          if (!active()) return;
        }
        if (lastMiss.current.size >= 100) lastMiss.current.delete(lastMiss.current.keys().next().value!);
        lastMiss.current.set(token, Date.now());
      }
    };
    // An oversized or missing image is an ordinary miss, not a barrier to
    // loading the other thumbnails on an otherwise unchanged feed.
    void drain();
    void drain();
    return () => controller.abort();
  }, [app, key]);

  return (identity: string) => visit ? cache.get(cacheKey(identity)) : undefined;
}
