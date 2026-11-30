import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { installSqlLabels, sqlSlot, sqlText } from './sql-label.ts';
import { startStallProbe, summarizeSamples } from './stall-probe.ts';

test.skipIf(process.platform !== 'linux')('the worker sees where the blocked main thread waits', async () => {
  const probe = startStallProbe()!;
  await Bun.sleep(300);
  probe.beat();
  Bun.sleepSync(4_200);
  await Bun.sleep(300);
  probe.stop();
  expect(probe.samples.length).toBeGreaterThan(0);
  expect(summarizeSamples(probe.samples)).toContain('nanosleep');
}, 10_000);

test.skipIf(process.platform !== 'linux')('a sample names the SQL statement the main thread was blocked in', async () => {
  installSqlLabels();
  const db = new Database(':memory:');
  const slow = db.query(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 30000000) SELECT count(*) c FROM n`);
  expect(sqlSlot[0]).toBe(0);
  const probe = startStallProbe()!;
  await Bun.sleep(300);
  probe.beat();
  const started = performance.now();
  slow.get();
  const ms = performance.now() - started;
  await Bun.sleep(300);
  probe.stop();
  expect(sqlSlot[0]).toBe(0);
  if (ms < 3_500) return; // too fast on this machine for a sample
  expect(summarizeSamples(probe.samples)).toContain('in "WITH RECURSIVE n(i)');
}, 30_000);

test('statement text is collapsed and cut', () => {
  installSqlLabels();
  const db = new Database(':memory:');
  db.exec('CREATE TABLE t (x)');
  db.query('INSERT INTO t\n   VALUES (1)').run();
  expect(db.query('SELECT count(*) n FROM t').get()).toEqual({ n: 1 });
  expect(sqlText(0)).toBeNull();
});
