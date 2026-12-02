/**
 * Append-only quote spool, separate from arena state. Only lab-acknowledged rows can expire.
 *
 * Every committed batch is made durable before the lab can read it. On its own the journal commits with
 * synchronous=FULL, an fsync per batch on the arena's main thread. With a disk worker (useBackgroundSync) every
 * write (ticks, sessions, the acknowledgement, pruning) goes to the worker, one transaction at a time and in order,
 * and the worker fsyncs the WAL; export() serves only ticks up to the last completed fsync, so the archive never
 * holds a tick that a power loss could take from the spool and hand out again. The main thread only reads.
 *
 * Writes queue in memory until the transaction before them has committed. A failed transaction goes back to the
 * head of the queue, so no later tick commits before an earlier one: the export cursor never passes a tick that is
 * still to come.
 */
import { Database } from 'bun:sqlite';
import type { DiskWorker, DiskWrite } from './disk.ts';
import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CaptureSession, RecordedTick, TickExport } from '../engine/ticks.ts';
import { TICK_EXPORT_LIMIT } from '../engine/ticks.ts';
const FLUSH_MS = 250;
const BATCH_SIZE = 512;
const RETAIN_ACKED_MS = 10 * 60_000;
const RETAIN_CLOSED_SESSION_MS = 7 * 86_400_000;
const PRUNE_BATCH = 250_000;
const DISK_WARNING_BYTES = 2 * 1024 ** 3;
/** Ticks kept in memory while writes fail; older ones beyond it are dropped and counted in lostTicks. */
const MAX_BUFFERED_TICKS = 20_000;
// OR IGNORE: a batch retried on the main thread after its worker died may already have committed there.
const INSERT_TICK = 'INSERT OR IGNORE INTO ticks VALUES (?,?,?,?,?,?,?,?)';
const ADD_STATS = `INSERT INTO stats VALUES (?,?,?,?,?) ON CONFLICT(epic) DO UPDATE SET n=n+excluded.n,last_received_at=excluded.last_received_at,last_quote_at=excluded.last_quote_at`;
/** Staged writes in order: a batch of ticks (its statements are built when it is sent) or one statement. */
type Entry = { ticks: RecordedTick[] } | { write: DiskWrite };
export class TickJournal {
  readonly db: Database;
  readonly journalId: string;
  private session: number | null = null;
  private nextId: number;
  private pending: RecordedTick[] = [];
  /** Writes not yet sent, in order, and the transaction the worker is running. */
  private queue: Entry[] = [];
  private writing: Promise<void> | null = null;
  private sending: Entry[] = [];
  private ack: number;
  private lastSession: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastPrune = 0;
  private lastErrorAt = 0;
  private disk: DiskWorker | null = null;
  private syncing = false;
  private flushedId = 0;
  /** Highest tick id known to be on disk; the export limit while a disk worker syncs. */
  private durableId = 0;
  lastError: string | null = null;
  lostTicks = 0;
  invalidMessages = 0;
  constructor(
    readonly path: string,
    private readonly log: (message: string) => void = () => {},
  ) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.exec(`PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      PRAGMA max_page_count=1048576; PRAGMA journal_size_limit=67108864;
      PRAGMA auto_vacuum=INCREMENTAL;
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ticks(id INTEGER PRIMARY KEY,session INTEGER NOT NULL,epic TEXT NOT NULL,t INTEGER NOT NULL,received_at INTEGER NOT NULL,bid REAL NOT NULL,ask REAL NOT NULL,timestamp_fallback INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(id INTEGER PRIMARY KEY,started_at INTEGER NOT NULL,ended_at INTEGER,last_received_at INTEGER NOT NULL,reason TEXT,epics TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS stats(epic TEXT PRIMARY KEY,n INTEGER NOT NULL,first_received_at INTEGER NOT NULL,last_received_at INTEGER NOT NULL,last_quote_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS ticks_by_epic_time ON ticks(epic,t,id);
    `);
    this.db.query('INSERT OR IGNORE INTO meta VALUES (?,?)').run('journalId', crypto.randomUUID());
    this.db.query('INSERT OR IGNORE INTO meta VALUES (?,?)').run('ack', '0');
    this.journalId = (this.db.query('SELECT value FROM meta WHERE key=?').get('journalId') as { value: string }).value;
    this.ack = Number((this.db.query('SELECT value FROM meta WHERE key=?').get('ack') as { value: string }).value);
    this.lastSession = Number((this.db.query('SELECT MAX(id) n FROM sessions').get() as { n: number | null }).n ?? 0);
    this.nextId = this.highWater();
    // A crash is a coverage gap, never a fictitious continuously connected session.
    this.db.exec("UPDATE sessions SET ended_at=last_received_at,reason='process interrupted' WHERE ended_at IS NULL");
  }
  start(): void {
    this.timer ??= setInterval(() => this.flush(), FLUSH_MS);
  }
  /** Writes, fsyncs and checkpoints move to `disk`; commits stop waiting for fsync. Reverts if the worker dies. */
  useBackgroundSync(disk: DiskWorker): void {
    this.flush();
    this.durableId = this.flushedId = this.highWater();
    this.db.exec('PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=0');
    this.disk = disk;
    disk.onDead = () => this.foregroundSync();
  }
  private foregroundSync(): void {
    this.disk = null;
    this.syncing = false;
    // A transaction the worker was running comes back failed and is retried here (see flush).
    // FULL makes the next commit fsync the WAL, and with it every frame written before.
    this.db.exec('PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=1000; PRAGMA wal_checkpoint(PASSIVE)');
    this.durableId = this.flushedId;
  }
  private requestSync(): void {
    const disk = this.disk;
    if (!disk || this.syncing || this.flushedId <= this.durableId) return;
    this.syncing = true;
    const through = this.flushedId;
    void disk.sync().then(r => {
      if (this.disk !== disk) return;
      this.syncing = false;
      if (r.type === 'synced') this.durableId = Math.max(this.durableId, through);
      else if (Date.now() - this.lastErrorAt > 60_000) {
        this.lastErrorAt = Date.now();
        this.log(`tick spool fsync failed: ${r.error}; export waits at ${this.durableId}`);
      }
      this.requestSync();
    });
  }
  /** The export limit: ticks above it are committed but may not be on disk yet. */
  private durable(): number {
    return this.disk ? this.durableId : this.highWater();
  }
  connected(epics: readonly string[], now = Date.now()): void {
    this.disconnected('reconnected', now);
    this.session = ++this.lastSession;
    this.enqueue('INSERT OR IGNORE INTO sessions(id,started_at,last_received_at,epics) VALUES (?,?,?,?)', [this.session, now, now, JSON.stringify(epics)]);
    this.flush();
  }
  disconnected(reason: string, now = Date.now()): void {
    if (this.session !== null) this.enqueue('UPDATE sessions SET ended_at=?,reason=? WHERE id=?', [now, reason, this.session]);
    this.session = null;
    this.flush();
  }
  /** Stages a statement after every tick recorded so far. */
  private enqueue(sql: string, params: unknown[]): void {
    this.stage();
    this.queue.push({ write: { sql, rows: [params] } });
  }
  private stage(): void {
    if (!this.pending.length) return;
    this.queue.push({ ticks: this.pending });
    this.pending = [];
  }
  invalid(): void {
    this.invalidMessages++;
  }
  record(q: { epic: string; time: number; receivedAt: number; bid: number; ask: number; timestampFallback?: boolean }): number {
    const id = ++this.nextId;
    this.pending.push({
      id,
      session: this.session ?? 0,
      epic: q.epic,
      time: q.time,
      receivedAt: q.receivedAt,
      bid: q.bid,
      ask: q.ask,
      timestampFallback: q.timestampFallback ? 1 : 0,
    });
    if (this.pending.length >= BATCH_SIZE) this.flush();
    return id;
  }
  /** A saved run may have observed a buffered tick before a crash. Never reuse its sequence. */
  /** The sequence number of the last tick recorded (or reserved). */
  get lastId(): number {
    return this.nextId;
  }
  reserveAfter(through: number): void {
    if (!Number.isSafeInteger(through) || through <= this.nextId) return;
    const missing = through - this.nextId;
    this.nextId = through;
    this.lostTicks += missing;
    this.log(`${missing} previously observed ticks were not flushed before interruption; sequence gap retained`);
  }
  /** Sends what is staged as one transaction, unless one is still running; then the next flush sends it. */
  flush(): void {
    this.stage();
    if (this.writing || !this.queue.length) return;
    const entries = this.queue;
    this.queue = [];
    const writes = toWrites(entries);
    const through = entries.reduce((n, e) => ('ticks' in e ? Math.max(n, e.ticks.at(-1)!.id) : n), 0);
    const disk = this.disk;
    if (!disk) {
      try {
        this.db.transaction(() => {
          for (const w of writes) {
            const st = this.db.query(w.sql);
            for (const p of w.rows) st.run(...(p as never[]));
          }
        })();
        this.committed(through);
      } catch (e) {
        this.failed(entries, e instanceof Error ? e.message : String(e));
      }
      return;
    }
    this.sending = entries;
    this.writing = disk.write(writes).then(r => {
      this.writing = null;
      this.sending = [];
      if (r.type === 'written') this.committed(through);
      // The worker died with it: retry on the main thread now, before anything staged after it.
      else if (this.disk !== disk) {
        this.queue = [...entries, ...this.queue];
        this.flush();
      } else this.failed(entries, r.error ?? 'write failed');
    });
  }
  private committed(through: number): void {
    this.lastError = null;
    if (through) this.flushedId = Math.max(this.flushedId, through);
    this.requestSync();
  }
  private failed(entries: Entry[], error: string): void {
    this.lastError = error;
    this.queue = [...entries, ...this.queue];
    // Retry a bounded buffer; make any unavoidable loss visible instead of exhausting shared RAM.
    let excess = this.queue.reduce((n, e) => n + ('ticks' in e ? e.ticks.length : 0), 0) - MAX_BUFFERED_TICKS;
    for (const e of this.queue) {
      if (excess <= 0) break;
      if (!('ticks' in e)) continue;
      const drop = Math.min(excess, e.ticks.length);
      e.ticks = e.ticks.slice(drop);
      this.lostTicks += drop;
      excess -= drop;
    }
    this.queue = this.queue.filter(e => !('ticks' in e) || e.ticks.length);
    if (Date.now() - this.lastErrorAt > 60_000) {
      this.lastErrorAt = Date.now();
      this.log(`tick recording failed: ${error}; lost=${this.lostTicks}`);
    }
  }
  /** Waits until everything recorded so far is committed, or `timeoutMs` passes. */
  async drain(timeoutMs: number): Promise<void> {
    const until = Date.now() + timeoutMs;
    this.flush();
    while ((this.writing || this.queue.length) && Date.now() < until) {
      await Promise.race([this.writing ?? Bun.sleep(50), Bun.sleep(Math.max(0, until - Date.now()))]);
      this.flush();
    }
  }
  export(after: number, limit = TICK_EXPORT_LIMIT): TickExport {
    this.flush();
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('invalid tick cursor');
    const durable = this.durable();
    const ticks = this.db
      .query(
        `SELECT id,session,epic,t time,received_at receivedAt,bid,ask,timestamp_fallback timestampFallback FROM ticks WHERE id>? AND id<=? ORDER BY id LIMIT ?`,
      )
      .all(after, durable, Math.max(1, Math.min(TICK_EXPORT_LIMIT, limit))) as RecordedTick[];
    const sessions = this.db
      .query(`SELECT id,started_at startedAt,ended_at endedAt,last_received_at lastReceivedAt,reason,epics FROM sessions ORDER BY id`)
      .all() as CaptureSession[];
    return { journalId: this.journalId, highWater: durable, acknowledged: this.acknowledged(), ticks, sessions };
  }
  /** Stored ticks and those still waiting for their write, in sequence order. */
  recent(epic: string, from: number): RecordedTick[] {
    this.flush();
    const stored = this.db
      .query(
        'SELECT id,session,epic,t time,received_at receivedAt,bid,ask,timestamp_fallback timestampFallback FROM ticks WHERE epic=? AND t>=? ORDER BY id',
      )
      .all(epic, from) as RecordedTick[];
    const last = stored.at(-1)?.id ?? 0;
    const waiting = [...this.sending, ...this.queue].flatMap(e => ('ticks' in e ? e.ticks : [])).concat(this.pending).filter(q => q.epic === epic && q.time >= from && q.id > last);
    return waiting.length ? [...stored, ...waiting.sort((a, b) => a.id - b.id)] : stored;
  }
  acknowledge(journalId: string, through: number): void {
    if (journalId !== this.journalId || !Number.isSafeInteger(through) || through < this.acknowledged() || through > this.durable())
      throw new Error('invalid journal acknowledgement');
    this.ack = through;
    this.enqueue('UPDATE meta SET value=? WHERE key=?', [String(through), 'ack']);
    this.flush();
  }
  maintain(now = Date.now()): void {
    if (now - this.lastPrune < 60_000) return;
    this.lastPrune = now;
    // Queued after the acknowledgement it relies on, so the stored ack always covers what is deleted.
    this.enqueue('DELETE FROM ticks WHERE id IN (SELECT id FROM ticks WHERE id<=? AND received_at<? ORDER BY id LIMIT ?)', [
      this.ack,
      now - RETAIN_ACKED_MS,
      PRUNE_BATCH,
    ]);
    this.enqueue('DELETE FROM sessions WHERE ended_at IS NOT NULL AND ended_at<? AND id NOT IN (SELECT DISTINCT session FROM ticks)', [
      now - RETAIN_CLOSED_SESSION_MS,
    ]);
    this.enqueue('PRAGMA incremental_vacuum(1000)', []);
    this.flush();
    // With a disk worker the checkpoint is its job (DiskWorker.autoCheckpoint).
    if (!this.disk) this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  }
  /** Main-thread checkpoint, for when the disk worker's has been outstanding too long. */
  checkpoint(): void {
    this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
  }
  private highWater(): number {
    return Math.max(Number((this.db.query('SELECT MAX(id) n FROM ticks').get() as { n: number | null }).n ?? 0), this.acknowledged());
  }
  private acknowledged(): number {
    return this.ack;
  }
  status() {
    const bytes =
      this.path === ':memory:'
        ? 0
        : ['', '-wal'].reduce((n, suffix) => {
            try {
              return n + statSync(this.path + suffix).size;
            } catch {
              return n;
            }
          }, 0);
    return {
      journalId: this.journalId,
      highWater: this.highWater(),
      durable: this.durable(),
      backgroundSync: this.disk !== null,
      disk: this.disk?.status() ?? null,
      acknowledged: this.acknowledged(),
      buffered: this.pending.length + [...this.sending, ...this.queue].reduce((n, e) => n + ('ticks' in e ? e.ticks.length : 0), 0),
      writing: this.writing !== null,
      lostTicks: this.lostTicks,
      invalidMessages: this.invalidMessages,
      lastError: this.lastError,
      bytes,
      diskWarning: bytes > DISK_WARNING_BYTES,
      flushIntervalMs: FLUSH_MS,
      instruments: this.db
        .query<
          { epic: string; n: number; firstReceivedAt: number; lastReceivedAt: number; lastQuoteAt: number },
          []
        >('SELECT epic,n,first_received_at firstReceivedAt,last_received_at lastReceivedAt,last_quote_at lastQuoteAt FROM stats ORDER BY epic')
        .all(),
      session: this.session,
      retention:
        'One permanent compressed lab archive; server transfer spool retains acknowledged ticks for 10 minutes, unacknowledged ticks until archival; 4 GiB spool cap, 250 ms flush buffer.',
    };
  }
  /**
   * Commits what is left on the main thread with an fsync, which also makes the worker's commits durable. Call
   * drain() first: a transaction the worker is still running holds the write lock, and what this then cannot
   * commit is lost (logged).
   */
  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.disk) this.db.exec('PRAGMA synchronous=FULL');
    this.disk = null;
    this.writing = null;
    this.queue = [...this.sending, ...this.queue];
    this.sending = [];
    this.disconnected('graceful shutdown');
    if (this.queue.length) this.log(`tick spool closed with ${this.status().buffered} ticks it could not commit`);
    this.db.close();
  }
}
/** The statements for staged entries, in order; a batch of ticks also adds to its instruments' counts and session. */
function toWrites(entries: Entry[]): DiskWrite[] {
  const writes: DiskWrite[] = [];
  for (const e of entries) {
    if ('write' in e) {
      writes.push(e.write);
      continue;
    }
    const byEpic = new Map<string, [string, number, number, number, number]>();
    const bySession = new Map<number, number>();
    for (const q of e.ticks) {
      const s = byEpic.get(q.epic);
      if (s) {
        s[1]++;
        s[3] = q.receivedAt;
        s[4] = q.time;
      } else byEpic.set(q.epic, [q.epic, 1, q.receivedAt, q.receivedAt, q.time]);
      if (q.session) bySession.set(q.session, q.receivedAt);
    }
    writes.push(
      { sql: INSERT_TICK, rows: e.ticks.map(q => [q.id, q.session, q.epic, q.time, q.receivedAt, q.bid, q.ask, q.timestampFallback]) },
      { sql: ADD_STATS, rows: [...byEpic.values()] },
      { sql: 'UPDATE sessions SET last_received_at=? WHERE id=?', rows: [...bySession].map(([id, at]) => [at, id]) },
    );
  }
  return writes;
}
