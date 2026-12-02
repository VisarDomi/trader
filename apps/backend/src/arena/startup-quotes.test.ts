import { expect, test } from 'bun:test';
import { Arena } from './arena.ts';
import { ArenaDB } from './db.ts';
import type { CapitalClient } from '../capital/client.ts';
import { TICK_SOURCE } from '../engine/ticks.ts';
import type { LiveQuote } from './stream.ts';

test('quotes recorded during startup reach the runs once the arena is ready, except those in minutes the warm-up took from candles', () => {
  const db = new ArenaDB(':memory:');
  const arena = new Arena({ db, dataClient: {} as CapitalClient, forecasterUrl: '', broker: null, live: false });
  const minute = Date.UTC(2026, 11, 2, 8, 11);
  const quote = (epic: string, time: number, sequence: number): LiveQuote =>
    ({ epic, time, receivedAt: time + 8_000, bid: 1, ask: 1.1, source: TICK_SOURCE.RECORDED, sequence, journalId: 'j' });
  const a = arena as any;
  const seen: LiveQuote[] = [];
  a.onQuote = (_epic: string, q: LiveQuote) => seen.push(q);
  // The warm-up ended at the candle of 08:10 for US100 (08:10 synced through 08:11) and has no candle for GOLD.
  a.lastCandle.set('US100', minute - 60_000);
  a.startupQuotes = [quote('US100', minute - 5_000, 11), quote('GOLD', minute - 5_000, 12), quote('US100', minute + 2_000, 13)];
  a.replayStartupQuotes();
  expect(seen.map(q => q.sequence)).toEqual([12, 13]);
  expect(a.startupQuotes).toBeNull();
  expect(db.events(5)[0]!.message).toBe('3 quotes arrived during startup; 2 after the warmed-up minutes went to the runs');
  arena.stop();
  db.db.close();
});
