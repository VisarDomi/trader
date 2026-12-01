/**
 * One worker thread per SQLite database that does the disk work the arena's main thread must not wait on
 * (disk.worker.ts): WAL checkpoints, fsyncs of the WAL, reads that warm the pages a main-thread write is about
 * to touch, and, for the tick spool, its writes.
 *
 * Why: the arena is single-threaded, and on this PC other workloads (video encoding, model serving) keep the
 * disk and the page cache busy. An fsync then waits for the filesystem journal to commit their data too, and a
 * month-old page needs a disk read. Before this worker the stall probe found the main thread in fsync for up to
 * 29 s (checkpoints of arena.db, the tick spool's commits) and in pread64 for up to 19 s (equity thinning).
 *
 * For arena.db the main connection keeps the only writer, so nothing here takes SQLite's write lock: a PASSIVE
 * checkpoint copies committed pages without it, and warming is a read. The tick spool hands every write to its
 * worker (`write`), because a commit's pwrite into the WAL can itself wait on the disk: a WAL frame is a page plus a
 * 24-byte header, so it covers disk blocks only partly, and ext4 reads a block that has left the page cache before
 * writing part of it (`__wait_on_buffer`, 6.7 and 6.5 s of I/O wait on 2026-11-30 and 2026-12-01).
 */
import { existsSync } from 'node:fs';

export type DiskRequest =
  | { type: 'open'; id: number; path: string }
  | { type: 'checkpoint'; id: number }
  | { type: 'sync'; id: number }
  | { type: 'warm'; id: number; sql: string; params: unknown[][] }
  | { type: 'write'; id: number; writes: DiskWrite[] };

/** One statement and the parameter sets it runs with; a `write` runs all of them in one transaction. */
export interface DiskWrite {
  sql: string;
  rows: unknown[][];
}

type DiskCall = { [K in DiskRequest['type']]: Omit<Extract<DiskRequest, { type: K }>, 'id'> }[DiskRequest['type']];

export interface DiskReply {
  type: 'opened' | 'checkpointed' | 'synced' | 'warmed' | 'written' | 'failed';
  id: number;
  ms: number;
  /** Checkpoint: frames in the WAL, and how many of them are now in the database file. */
  frames?: number;
  done?: number;
  rows?: number;
  error?: string;
}

export interface DiskOpStats {
  count: number;
  failures: number;
  lastMs: number;
  maxMs: number;
  totalMs: number;
}

/** A disk operation this slow is logged: the main thread no longer waits on it, but the disk was that busy. */
export const SLOW_DISK_MS = 10_000;
/** A checkpoint outstanding this long means the worker is stuck; the main thread checkpoints instead. */
const STUCK_CHECKPOINT_MS = 120_000;

export class DiskWorker {
  private worker: Worker | null;
  private nextId = 0;
  private readonly waiting = new Map<number, { resolve: (r: DiskReply) => void; type: DiskRequest['type']; sentAt: number }>();
  private checkpointTimer: ReturnType<typeof setInterval> | null = null;
  private checkpointSentAt: number | null = null;
  readonly stats = new Map<string, DiskOpStats>();
  lastError: string | null = null;
  /** Frames in the WAL and frames not yet copied into the database file, at the last checkpoint. */
  walFrames = 0;
  walBehind = 0;
  foregroundCheckpoints = 0;
  /** Called once if the worker dies; the owner goes back to doing its disk work on the main thread. */
  onDead: (() => void) | null = null;

  private constructor(
    readonly path: string,
    worker: Worker,
    private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void,
  ) {
    this.worker = worker;
    worker.onmessage = (e: MessageEvent<DiskReply>) => this.settle(e.data);
    worker.onerror = e => this.die(e.message || 'worker error');
    worker.unref?.();
  }

  /** Null for an in-memory database or where workers cannot start (the owner keeps its disk work). */
  static start(path: string, log: DiskWorker['log']): DiskWorker | null {
    if (path === ':memory:' || !existsSync(path)) return null;
    try {
      const w = new DiskWorker(path, new Worker(new URL('./disk.worker.ts', import.meta.url).href), log);
      void w.call({ type: 'open', path }).then(r => {
        if (r.type === 'failed') w.die(`open failed: ${r.error}`);
      });
      return w;
    } catch (err) {
      log('warn', `disk worker for ${path} did not start: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  get alive(): boolean {
    return this.worker !== null;
  }

  private name(): string {
    return this.path.split('/').at(-1) ?? this.path;
  }

  private call(req: DiskCall): Promise<DiskReply> {
    const id = ++this.nextId;
    if (!this.worker) return Promise.resolve({ type: 'failed', id, ms: 0, error: 'disk worker stopped' });
    return new Promise(resolve => {
      this.waiting.set(id, { resolve, type: req.type, sentAt: Date.now() });
      this.worker!.postMessage({ ...req, id });
    });
  }

  private settle(r: DiskReply): void {
    const w = this.waiting.get(r.id);
    if (!w) return;
    this.waiting.delete(r.id);
    const s = this.stats.get(w.type) ?? { count: 0, failures: 0, lastMs: 0, maxMs: 0, totalMs: 0 };
    s.count++;
    s.lastMs = r.ms;
    s.maxMs = Math.max(s.maxMs, r.ms);
    s.totalMs += r.ms;
    if (r.type === 'failed') {
      s.failures++;
      this.lastError = r.error ?? 'failed';
    }
    this.stats.set(w.type, s);
    if (r.ms >= SLOW_DISK_MS) this.log('info', `disk worker: ${w.type} of ${this.name()} took ${(r.ms / 1000).toFixed(1)} s (off the main thread)`);
    w.resolve(r);
  }

  private die(reason: string): void {
    if (!this.worker) return;
    const w = this.worker;
    this.worker = null;
    w.terminate();
    this.lastError = reason;
    this.log('error', `disk worker for ${this.name()} stopped: ${reason}; its disk work is back on the main thread`);
    for (const [id, p] of this.waiting) p.resolve({ type: 'failed', id, ms: 0, error: reason });
    this.waiting.clear();
    if (this.checkpointTimer) clearInterval(this.checkpointTimer);
    this.checkpointTimer = null;
    this.onDead?.();
  }

  /** fsync of the WAL: everything committed before the call is on disk when it resolves `synced`. */
  sync(): Promise<DiskReply> {
    return this.call({ type: 'sync' });
  }

  /**
   * Runs `writes` in one transaction on the worker's connection, which commits without fsync (synchronous=NORMAL);
   * a later `sync` makes it durable. Requests run in the order they are sent.
   */
  write(writes: DiskWrite[]): Promise<DiskReply> {
    return this.call({ type: 'write', writes });
  }

  checkpoint(): Promise<DiskReply> {
    return this.call({ type: 'checkpoint' });
  }

  /**
   * Runs `sql` once per parameter set and discards the rows, so the pages it reads are in the page cache when the
   * main thread touches them. Resolves after `timeoutMs` at the latest: warming is an optimisation, never a gate.
   */
  warm(sql: string, params: unknown[][], timeoutMs: number): Promise<void> {
    if (!this.worker || !params.length) return Promise.resolve();
    return Promise.race([this.call({ type: 'warm', sql, params }).then(() => undefined), Bun.sleep(timeoutMs)]);
  }

  /**
   * Checkpoints every `everyMs` from the worker. `foreground` checkpoints on the main thread, used when a worker
   * checkpoint has been outstanding for two minutes so the WAL cannot grow without bound.
   */
  autoCheckpoint(everyMs: number, foreground: () => void): void {
    this.checkpointTimer = setInterval(() => {
      const now = Date.now();
      if (this.checkpointSentAt !== null) {
        if (now - this.checkpointSentAt > STUCK_CHECKPOINT_MS) {
          this.foregroundCheckpoints++;
          this.log('warn', `disk worker: checkpoint of ${this.name()} outstanding for ${Math.round((now - this.checkpointSentAt) / 1000)} s; checkpointing on the main thread`);
          foreground();
        }
        return;
      }
      this.checkpointSentAt = now;
      void this.checkpoint().then(r => {
        this.checkpointSentAt = null;
        if (r.type === 'checkpointed') {
          this.walFrames = r.frames ?? 0;
          this.walBehind = Math.max(0, (r.frames ?? 0) - (r.done ?? 0));
        }
      });
    }, everyMs);
    this.checkpointTimer.unref?.();
  }

  status() {
    return {
      path: this.path,
      alive: this.alive,
      lastError: this.lastError,
      walFrames: this.walFrames,
      walBehind: this.walBehind,
      foregroundCheckpoints: this.foregroundCheckpoints,
      ops: Object.fromEntries(this.stats),
    };
  }

  stop(): void {
    if (this.checkpointTimer) clearInterval(this.checkpointTimer);
    this.checkpointTimer = null;
    this.worker?.terminate();
    this.worker = null;
  }
}
