// A fair reader/writer gate per studio. Long GPU waits never hold this gate.
// Validation→submit, recovery and upload see one pinned endpoint; endpoint
// edits are exclusive. A UI closing while queued cannot change state later.
export class EndpointGate {
  private readers = 0;
  private writing = false;
  private pending: { mode: 'read' | 'write'; enter: () => void; cancel: () => void }[] = [];
  async with<T>(mode: 'read' | 'write', work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw Error('操作已取消。');
    if (this.pending.length >= 160) throw Error('本工作室操作排队已满。');
    await new Promise<void>((resolve, reject) => {
      const entry = {
        mode,
        enter: () => {
          signal?.removeEventListener('abort', entry.cancel);
          if (mode === 'write') this.writing = true;
          else this.readers++;
          resolve();
        },
        cancel: () => {
          const i = this.pending.indexOf(entry);
          if (i >= 0) {
            this.pending.splice(i, 1);
            reject(Error('操作已取消。'));
            this.pump();
          }
        },
      };
      this.pending.push(entry);
      signal?.addEventListener('abort', entry.cancel, { once: true });
      this.pump();
    });
    try {
      if (signal?.aborted) throw Error('操作已取消。');
      return await work();
    } finally {
      if (mode === 'write') this.writing = false;
      else this.readers--;
      this.pump();
    }
  }
  private pump() {
    while (this.pending.length && !this.writing) {
      const next = this.pending[0];
      if (next.mode === 'write' && this.readers) return;
      this.pending.shift();
      next.enter();
    }
  }
}
