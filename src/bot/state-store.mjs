import fs from 'node:fs';
import path from 'node:path';

// Debounced, serialized, atomic state persistence. save() is O(1) for the caller: the heavy
// JSON.stringify + disk write happen once per debounce window no matter how many events marked
// the state dirty, and the write itself is async so it never blocks the event loop.
// flushSync() is for shutdown paths (process 'exit'), where a final synchronous write is required.
export function createStateStore(filePath, getState, { delayMs = 150, maxWaitMs = 1000, fsApi = fs, onError = console.error } = {}) {
  // Unique tmp name per write: a shared one let flushSync()/an overlapping async write rename (or
  // truncate) the file out from under each other → ENOENT on rename.
  let tmpSeq = 0;
  const nextTmp = () => `${filePath}.${process.pid}.${++tmpSeq}.tmp`;
  const ensureDir = () => fsApi.mkdirSync?.(path.dirname(filePath), { recursive: true });
  let timer = null, dirtySince = 0, writing = null, dirty = false, writes = 0;
  // Snapshots are numbered when serialized: an older one must never replace a newer one on disk. inFlight counts
  // async writes not yet on disk, which flushSync() has to cover because the caller may exit right after it.
  let issued = 0, committed = 0, inFlight = 0;

  const serialize = () => JSON.stringify(getState(), null, 2);

  async function writeNow() {
    if (!dirty) return;
    dirty = false; dirtySince = 0;
    const body = serialize();
    const seq = ++issued;
    const tmp = nextTmp();
    inFlight++;
    try {
      ensureDir();
      await fsApi.promises.writeFile(tmp, body, { mode: 0o600 });
      // Check and rename without yielding, so no flushSync() can slip in between them.
      if (seq < committed) { fsApi.unlinkSync(tmp); return; }
      fsApi.renameSync(tmp, filePath);
      committed = seq;
      writes++;
    } catch (err) {
      dirty = true; onError('state write failed:', err.message);
      fsApi.promises.unlink(tmp).catch(() => {});
    } finally {
      inFlight--;
    }
  }

  function pump() {
    timer = null;
    if (writing) { writing.then(() => { if (dirty && !timer && !writing) schedule(); }); return; }
    writing = writeNow().finally(() => { writing = null; if (dirty && !timer) schedule(); });
  }

  function schedule() {
    const wait = Math.max(0, Math.min(delayMs, dirtySince + maxWaitMs - Date.now()));
    timer = setTimeout(pump, wait);
    timer.unref?.();
  }

  return {
    save() {
      if (!dirty) dirtySince = Date.now();
      dirty = true;
      if (!timer && !writing) schedule();
      else if (timer && Date.now() - dirtySince >= maxWaitMs) { clearTimeout(timer); schedule(); }
    },
    // Resolves when everything marked dirty so far is on disk.
    async flush() {
      if (timer) { clearTimeout(timer); timer = null; }
      while (writing || dirty) { if (writing) await writing; else await writeNow(); }
    },
    flushSync() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!dirty && !inFlight) return;
      dirty = false;
      const seq = ++issued;
      const tmp = nextTmp();
      ensureDir();
      fsApi.writeFileSync(tmp, serialize(), { mode: 0o600 });
      fsApi.renameSync(tmp, filePath);
      committed = seq;
      writes++;
    },
    get pending() { return dirty || Boolean(writing); },
    get writes() { return writes; },
  };
}
