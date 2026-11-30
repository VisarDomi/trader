import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiskWorker } from './disk.ts';
import { TickJournal } from './tick-journal.ts';

const T = Date.UTC(2026, 10, 30);

function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'trader-disk-'));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('the worker checkpoints, syncs and warms a database the main connection keeps writing', () =>
  withDir(async dir => {
    const path = join(dir, 'a.db');
    const db = new Database(path);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE x(k INTEGER PRIMARY KEY, v TEXT)');
    const insert = db.query('INSERT INTO x VALUES (?, ?)');
    db.transaction(() => {
      for (let i = 0; i < 2000; i++) insert.run(i, 'v'.repeat(200));
    })();
    const logs: string[] = [];
    const disk = DiskWorker.start(path, (_l, m) => logs.push(m))!;
    expect(disk).not.toBeNull();
    const c = await disk.checkpoint();
    expect(c.type).toBe('checkpointed');
    expect(c.frames).toBeGreaterThan(0);
    expect(c.done).toBe(c.frames);
    // The main connection writes on while the worker holds its own connection.
    insert.run(5000, 'after');
    expect((await disk.sync()).type).toBe('synced');
    await disk.warm('SELECT v FROM x WHERE k = ?', [[1], [5000]], 5_000);
    expect(disk.stats.get('warm')?.count).toBe(1);
    expect(disk.status().ops.checkpoint?.failures).toBe(0);
    const bad = await disk.checkpoint().then(() => disk.warm('SELECT nope FROM x', [[]], 5_000));
    expect(bad).toBeUndefined();
    expect(disk.stats.get('warm')?.failures).toBe(1);
    disk.stop();
    db.close();
    expect(logs).toEqual([]);
  }));

test('the tick spool exports only ticks the disk worker has synced', () =>
  withDir(async dir => {
    const j = new TickJournal(join(dir, 'ticks.db'));
    j.connected(['US500'], T);
    j.record({ epic: 'US500', time: T, receivedAt: T, bid: 100, ask: 101 });
    j.flush();
    const disk = DiskWorker.start(j.path, () => {})!;
    j.useBackgroundSync(disk);
    expect(j.export(0).ticks.map(t => t.id)).toEqual([1]);
    expect(j.db.query<{ synchronous: number }, []>('PRAGMA synchronous').get()!.synchronous).toBe(1);
    j.record({ epic: 'US500', time: T + 1, receivedAt: T + 1, bid: 100, ask: 101 });
    j.flush();
    // Committed, not yet fsynced: the lab must not archive it.
    expect(j.export(0).ticks.map(t => t.id)).toEqual([1]);
    expect(() => j.acknowledge(j.journalId, 2)).toThrow();
    for (let i = 0; i < 100 && j.status().durable < 2; i++) await Bun.sleep(10);
    expect(j.export(0)).toMatchObject({ highWater: 2 });
    expect(j.export(0).ticks.map(t => t.id)).toEqual([1, 2]);
    j.acknowledge(j.journalId, 2);
    disk.stop();
    j.close();
  }));

test('a dead disk worker hands the tick spool back to fsync on every commit', () =>
  withDir(async dir => {
    const j = new TickJournal(join(dir, 'ticks.db'));
    j.connected(['US500'], T);
    const disk = DiskWorker.start(j.path, () => {})!;
    j.useBackgroundSync(disk);
    j.record({ epic: 'US500', time: T, receivedAt: T, bid: 100, ask: 101 });
    j.flush();
    (disk as unknown as { die: (r: string) => void }).die('test');
    expect(j.status().backgroundSync).toBe(false);
    expect(j.db.query<{ synchronous: number }, []>('PRAGMA synchronous').get()!.synchronous).toBe(2);
    expect(j.export(0).ticks.map(t => t.id)).toEqual([1]);
    j.close();
  }));
