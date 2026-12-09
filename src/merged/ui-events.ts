// In-process UI wait, not an Agent task or a Comfy HTTP poll. Install listeners
// before checking the durable revision so an event in between snapshots isn't lost.
export type StudioChangeOptions = {
  previousRevision: string;
  watchMs: number;
  readRevision: () => string | Promise<string>;
  onNativeChange: (wake: () => void) => () => void;
  watchGuarded?: (signal: AbortSignal) => Promise<unknown>;
  signal?: AbortSignal;
};
export async function waitForStudioChange(o: StudioChangeOptions): Promise<void> {
  if (!o.previousRevision || !Number.isFinite(o.watchMs) || o.watchMs<=0 || o.signal?.aborted) return;
  await new Promise<void>((resolve,reject)=>{
    const controller = new AbortController();
    let ended=false, checking=false, dirty=false, off: (()=>void)|undefined;
    const finish=(e?:unknown)=>{
      if (ended) return;
      ended=true; clearTimeout(timer); o.signal?.removeEventListener('abort',abort);
      try { off?.(); } finally { controller.abort(); }
      if (e !== undefined) reject(e); else resolve();
    };
    const abort=()=>finish();
    const timer=setTimeout(abort,Math.min(o.watchMs,20000));
    const wake=()=>{
      dirty=true;
      if(checking||ended) return;
      checking=true;
      void (async()=>{
        try { while(dirty && !ended) {
          dirty=false;
          if(await o.readRevision()!==o.previousRevision) {finish();return;}
        } } catch(e) {finish(e);} finally {checking=false;}
      })();
    };
    try {
      o.signal?.addEventListener('abort',abort,{once:true});
      if(o.signal?.aborted) {finish();return;}
      off=o.onNativeChange(wake);
      wake();
      // A stale/misconfigured source returning immediately does not create a loop.
      // A guarded source may be absent altogether (normal native-only workflow).
      if(o.watchGuarded) void o.watchGuarded(controller.signal).then(wake,()=>{});
    } catch(e) {finish(e);}
  });
}
