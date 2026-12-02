import { expect, test } from 'bun:test';
import { describeSlowPoll, PollTiming } from './poll-timing.ts';

test('a slow poll is described part by part, with its slowest candle polls and the pace waits meanwhile', () => {
  const t = new PollTiming(0);
  t.lap('markets', 4_000);
  t.epic('US100', 900);
  t.epic('GOLD', 21_000);
  t.epic('EURUSD', 1_500);
  t.epic('AAPL', 300);
  t.lap('candles', 28_000);
  t.lap('hour warm', 43_000);
  t.lap('persist', 51_000);
  expect(describeSlowPoll(51_000, t, { requests: 61, paceWaitMs: 19_400 })).toBe(
    'minute poll took 51.0 s: markets 4.0 s, candles 24.0 s, hour warm 15.0 s, persist 8.0 s; slowest candle polls GOLD 21.0 s, ' +
      "EURUSD 1.5 s, US100 0.9 s; 61 Capital requests from the process meanwhile, 19.4 s waited for the login's pace",
  );
});
