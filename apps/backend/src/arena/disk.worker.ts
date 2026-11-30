/**
 * Does the arena's slow disk work beside its main thread (disk.ts): WAL checkpoints, fsyncs of the tick spool's
 * WAL, and reads that bring cold pages into the page cache before the main thread writes them. An fsync or a
 * cold read waits on the disk for as long as other workloads on the PC keep it busy (17 s seen on 2026-11-29);
 * here that wait holds up no quote, request or timer.
 */
import { Database } from 'bun:sqlite';
import { closeSync, fsyncSync, openSync } from 'node:fs';
import type { DiskReply, DiskRequest } from './disk.ts';

declare const self: Worker;
let db: Database | null = null;
let path = '';

self.onmessage = (e: MessageEvent<DiskRequest>) => {
  const m = e.data;
  const started = performance.now();
  const reply = (r: Omit<DiskReply, 'ms'>) => self.postMessage({ ...r, ms: performance.now() - started } as DiskReply);
  try {
    if (m.type === 'open') {
      path = m.path;
      db = new Database(path, { readwrite: true, create: false });
      db.exec('PRAGMA busy_timeout = 5000');
      reply({ type: 'opened', id: m.id });
    } else if (m.type === 'checkpoint') {
      const r = db!.query<{ busy: number; log: number; checkpointed: number }, []>('PRAGMA wal_checkpoint(PASSIVE)').get();
      reply({ type: 'checkpointed', id: m.id, frames: r?.log ?? 0, done: r?.checkpointed ?? 0 });
    } else if (m.type === 'sync') {
      // fsync flushes the file, whichever descriptor asks; SQLite takes no lock on the WAL file itself.
      const fd = openSync(`${path}-wal`, 'r');
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      reply({ type: 'synced', id: m.id });
    } else if (m.type === 'warm') {
      const st = db!.query(m.sql);
      let rows = 0;
      for (const p of m.params) rows += st.all(...(p as never[])).length;
      reply({ type: 'warmed', id: m.id, rows });
    }
  } catch (err) {
    reply({ type: 'failed', id: m.id, error: err instanceof Error ? err.message : String(err) });
  }
};
