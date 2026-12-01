/**
 * Arena service entry point (runs on the PC as the pc-server-trader-arena user unit).
 *
 * Env:
 *   CAPITAL_API_KEY / CAPITAL_IDENTIFIER / CAPITAL_PASSWORD   demo login
 *   ARENA_TOKEN          bearer token for mutating API calls (required)
 *   ARENA_PORT           default 4120 (bound to 127.0.0.1)
 *   ARENA_DB             default <app>/data/arena.db; the runtime .env points it at <runtime>/trader-arena/data
 *   FORECASTER_URL       default http://127.0.0.1:4130 (the GPU forecaster on this PC)
 *   BROKER_ACCOUNT_PREFIX  demo accounts whose name starts with this are used by the broker
 *                        mirror, default "Arena"; "off" disables the mirror
 */
import { useRiskFree } from '../engine/metrics.ts';
import { dirname, resolve } from 'node:path';
import { CapitalClient, credentialsFromEnv, RequestPacer } from '../capital/client.ts';
import { loadRoster } from '../engine/roster.ts';
import { startApi } from './api.ts';
import { Arena } from './arena.ts';
import { BrokerMirror, DEFAULT_ACCOUNT_PREFIX } from './broker.ts';
import { ArenaDB } from './db.ts';
import { RealRemoteClient } from './real-remote.ts';
import { TickJournal } from './tick-journal.ts';
import { DiskWorker } from './disk.ts';
import { installSqlLabels } from './sql-label.ts';

const BROKER_OFF = 'off';
/**
 * ~6 requests/s of the login's 10 (Capital: 10/s per user; opening orders at most 1 per 0.1 s), shared by
 * candle polling and the broker's sessions. Orders take the next free slot (REQUEST_PRIORITY). The lab
 * (≤3.3/s, mostly at night) and position-opener use the rest.
 */
const ARENA_REQUEST_INTERVAL_MS = 170;

const token = process.env.ARENA_TOKEN;
if (!token) throw new Error('ARENA_TOKEN is required');
const port = Number(process.env.ARENA_PORT ?? 4120);
const dbPath = resolve(process.env.ARENA_DB ?? resolve(import.meta.dir, '..', '..', 'data', 'arena.db'));
const forecasterUrl = process.env.FORECASTER_URL ?? 'http://127.0.0.1:4130';
const brokerPrefix = process.env.BROKER_ACCOUNT_PREFIX ?? DEFAULT_ACCOUNT_PREFIX;

// Before any database opens: stall reports name the statement the main thread was blocked in.
installSqlLabels();
const db = new ArenaDB(dbPath);
const creds = credentialsFromEnv();
const pacer = new RequestPacer(ARENA_REQUEST_INTERVAL_MS);
const dataClient = new CapitalClient(creds, pacer);

const realServiceUrl = process.env.REAL_SERVICE_URL?.trim();
const realToken = process.env.REAL_TOKEN?.trim();
const realRemote = realServiceUrl && realToken ? new RealRemoteClient({ baseUrl: realServiceUrl, token: realToken }) : undefined;

const broker =
  brokerPrefix === BROKER_OFF || brokerPrefix.trim() === ''
    ? null
    : new BrokerMirror(new CapitalClient(creds, pacer), db, {
        prefix: brokerPrefix,
        accountTiers: loadRoster().accounts,
        // One session per demo account (9 checked concurrently on 2026-11-10): no switching, no cross-account waits.
        sessionFor: () => new CapitalClient(creds, pacer),
        realRemote,
      });

const tickJournal = new TickJournal(resolve(dirname(dbPath),'ticks.db'), message => db.event('error','ticks',message));
tickJournal.start();
// Checkpoints, WAL fsyncs and cold reads run on worker threads, so a busy disk never stops the main thread.
const diskLog = (source: string) => (level: 'info' | 'warn' | 'error', message: string) => db.event(level, source, message);
const arenaDisk = DiskWorker.start(dbPath, diskLog('arena'));
if (arenaDisk) {
  db.useBackgroundCheckpoints();
  arenaDisk.onDead = () => db.useForegroundCheckpoints();
  arenaDisk.autoCheckpoint(10_000, () => db.checkpoint());
}
const ticksDisk = DiskWorker.start(tickJournal.path, diskLog('ticks'));
if (ticksDisk) {
  tickJournal.useBackgroundSync(ticksDisk);
  ticksDisk.autoCheckpoint(60_000, () => tickJournal.checkpoint());
}
const arena = new Arena({ db, dataClient, forecasterUrl, broker, tickJournal, disk: arenaDisk });
// Every Sharpe and Sortino the arena computes from here on measures returns above 3-month T-bills.
useRiskFree((from, to) => arena.rates.cash(from, to));
const api = startApi(arena, port, token);
console.log(`arena api on http://127.0.0.1:${api.port} (db ${dbPath})`);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: saving state`);
  db.event('info', 'arena', `shutting down (${signal})`);
  arena.stop();
  // arena.db commits without fsync (synchronous=NORMAL): checkpointing syncs them before the process ends.
  db.checkpoint();
  // The tick spool's last writes are on its disk worker; close() then fsyncs them on this thread.
  await tickJournal.drain(10_000);
  tickJournal.close();
  ticksDisk?.stop();
  arenaDisk?.stop();
  realRemote?.stop();
  broker?.stop();
  api.stop();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await arena.start();
console.log(`arena live: ${arena.tracked.size} demo runs`);

if (broker) {
  // After the arena: the mirror needs the live runs, and replayed history is never mirrored.
  broker.setCandidateSource(() => arena.mirrorCandidates(), id => arena.mirrorCandidateFor(id));
  realRemote?.start();
  await broker.start();
}
